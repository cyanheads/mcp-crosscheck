/**
 * @file src/adapters/codex.ts
 * Codex CLI adapter (opt-in), over the shared capture flow
 * (src/adapters/capture-adapter.ts): `codex exec` runs under a throwaway
 * CODEX_HOME whose model provider is the loopback intercept, and its first
 * Responses API request carries its converted `tools` array, Codex's exact
 * rendered view of the MCP server.
 *
 * Codex ships no native introspection (`codex mcp` has list/get/add/remove
 * only), so the intercept is the read path; a future `codex mcp tools --json`
 * upstream would replace it.
 */
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isRecord } from '../schema.js';
import type { Adapter, RenderedSurface, ToolRename, ToolRenameMap } from '../types.js';
import { type CaptureSetup, captureAdapter, SERVER_KEY } from './capture-adapter.js';
import {
  bodyTools,
  type CapturedTools,
  capturedSurface,
  readDeclaration,
  readPrefixedTools,
} from './captured-tools.js';
import { npxPackage } from './client-source.js';

/** JSON string escaping is valid TOML basic-string content for these values. */
function tomlString(value: string): string {
  return JSON.stringify(value);
}

function targetLines(target: CaptureSetup['target'], headers: CaptureSetup['headers']): string[] {
  if (target.kind === 'stdio') {
    // The launcher command line: the target's environment lives in its spec file, not here.
    return [
      `command = ${tomlString(target.command)}`,
      `args = [${target.args.map(tomlString).join(', ')}]`,
    ];
  }
  const entries = headers.map(
    ({ name, variable }) => `${tomlString(name)} = ${tomlString(variable)}`,
  );
  return [
    `url = ${tomlString(target.url)}`,
    ...(entries.length === 0 ? [] : [`env_http_headers = { ${entries.join(', ')} }`]),
  ];
}

/**
 * The target is `required`, so Codex holds its first model request until the
 * server has listed its tools, and exits when it cannot; otherwise that request
 * goes out within about a second, with whatever has arrived. Codex's own limit
 * on that wait, 30 s by default, follows the run's. Its clock starts after the
 * intercept's, so of two equal limits the intercept's ends the run.
 */
function buildConfigToml({ headers, origin, target, timeoutMs }: CaptureSetup): string {
  const lines = [
    'model = "crosscheck-stub"',
    'model_provider = "crosscheck"',
    '',
    '[model_providers.crosscheck]',
    'name = "mcp-crosscheck local intercept"',
    `base_url = "${origin}/v1"`,
    'wire_api = "responses"',
    '',
    `[mcp_servers.${SERVER_KEY}]`,
    ...targetLines(target, headers),
    'required = true',
    `startup_timeout_sec = ${timeoutMs / 1000}`,
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Codex's account of a required server that failed, to the end of the line it
 * logs before it exits (0.147.0 and 0.180.0 word it alike).
 */
function requiredServerFailure(stderr: string): string | null {
  return /required MCP servers failed to initialize: .*/.exec(stderr)?.[0] ?? null;
}

/**
 * Read Codex's MCP entries out of a captured request body: tools under a
 * namespace wrapper (`{type: "namespace", name: "mcp__<server>", tools: [...]}`,
 * current as of codex-cli 0.147.0), and the older flat `mcp__<server>__<tool>`
 * function-name form. An entry selected by those names that does not parse is
 * listed, never skipped.
 */
function readCodexBody(body: unknown): CapturedTools {
  const entries = bodyTools(body);
  const captured: CapturedTools = { tools: [], unreadable: [] };
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.name !== 'string') continue;
    if (entry.type !== 'namespace' || !entry.name.startsWith('mcp__')) continue;
    const namespace = JSON.stringify(entry.name);
    if (!Array.isArray(entry.tools)) {
      captured.unreadable.push(`${namespace} (its tools are not a list)`);
      continue;
    }
    for (const [index, declaration] of entry.tools.entries()) {
      const tool = readDeclaration(declaration, 'parameters');
      if (tool !== null) {
        captured.tools.push(tool);
      } else {
        captured.unreadable.push(
          isRecord(declaration) && typeof declaration.name === 'string'
            ? `${namespace} tool ${JSON.stringify(declaration.name)}`
            : `${namespace} entry ${index}`,
        );
      }
    }
  }
  const functions = entries.filter((entry) => isRecord(entry) && entry.type !== 'namespace');
  const flat = readPrefixedTools(functions, {
    prefix: `mcp__${SERVER_KEY}__`,
    schemaKey: 'parameters',
  });
  return {
    tools: [...captured.tools, ...flat.tools],
    unreadable: [...captured.unreadable, ...flat.unreadable],
  };
}

/**
 * Extract Codex's rendered MCP tools from a captured request body: the
 * namespace wrapper and the older flat `mcp__<server>__<tool>` form. Entries
 * that do not parse are left out. Null when no MCP tool parsed.
 */
export function surfaceFromCodexBody(body: unknown): RenderedSurface | null {
  return capturedSurface(readCodexBody(body));
}

/** The model-visible namespace Codex gives the one configured server. */
const NAMESPACE = `mcp__${SERVER_KEY}`;
/** Codex's bound on `namespace + "__" + name`, in bytes; every name it measures here is ASCII. */
const MAX_TOOL_NAME_LENGTH = 128;
const DELIMITER_LENGTH = '__'.length;
const HASH_LENGTH = 12;

/** One advertised tool on its way through Codex's rename. */
interface CodexCandidate {
  hashed: boolean;
  /** Codex's raw tool identity for a stdio tool: server, namespace, connector, callable name, name. */
  identity: string;
  /** `identity` as UTF-8, which Codex sorts by byte. */
  identityBytes: Buffer;
  name: string;
  raw: string;
}

function isAsciiWordCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f
  );
}

/** `sanitize_responses_api_tool_name`: each Unicode scalar outside `[A-Za-z0-9_]` becomes `_`. */
function sanitizeCodexName(name: string): string {
  let sanitized = '';
  // `for…of` walks Unicode scalars, as Rust's `chars()` does; an astral one is two units, one `_`.
  for (const character of name) {
    sanitized +=
      character.length === 1 && isAsciiWordCode(character.charCodeAt(0)) ? character : '_';
  }
  return sanitized === '' ? '_' : sanitized;
}

function hashSuffix(input: string): string {
  return `_${createHash('sha1').update(input, 'utf8').digest('hex').slice(0, HASH_LENGTH)}`;
}

/**
 * `fit_callable_parts_with_hash`: cut the name to leave room for a hash
 * suffix. Codex shortens the namespace instead only when the namespace alone
 * leaves no room for the suffix, which never holds for `mcp__target`.
 */
function fitWithHash(name: string, hashInput: string): string {
  const suffix = hashSuffix(hashInput);
  const maxToolLength = MAX_TOOL_NAME_LENGTH - (NAMESPACE.length + DELIMITER_LENGTH);
  return `${name.slice(0, maxToolLength - suffix.length)}${suffix}`;
}

/**
 * Codex's rename of the configured server's tools, a port of
 * `normalize_tools_for_model_with_prefix` (codex-rs/codex-mcp/src/tools.rs,
 * rust-v0.169.0) for the one stdio or HTTP server keyed `target`. Each name is
 * sanitized; every member of a group of names that sanitize alike gets
 * `_<12 hex of sha1(raw identity)>`; then, in byte order of raw identity, a
 * name that does not fit 128 bytes beside the namespace, or that an earlier
 * tool already took, is cut and hashed instead, with an attempt counter in the
 * hash input until it is unique. A repeated name is one tool. Pure.
 */
export function codexToolRenames(groundTruthNames: readonly string[]): ToolRenameMap {
  const candidates = new Map<string, CodexCandidate>();
  for (const raw of groundTruthNames) {
    if (candidates.has(raw)) continue;
    const identity = `${SERVER_KEY}\0${SERVER_KEY}\0\0${raw}\0${raw}`;
    candidates.set(raw, {
      hashed: false,
      identity,
      identityBytes: Buffer.from(identity, 'utf8'),
      name: sanitizeCodexName(raw),
      raw,
    });
  }

  const groupSizes = new Map<string, number>();
  for (const candidate of candidates.values()) {
    groupSizes.set(candidate.name, (groupSizes.get(candidate.name) ?? 0) + 1);
  }
  for (const candidate of candidates.values()) {
    if ((groupSizes.get(candidate.name) ?? 0) > 1) {
      candidate.name += hashSuffix(candidate.identity);
      candidate.hashed = true;
    }
  }

  const used = new Set<string>();
  const renames = new Map<string, ToolRename>();
  const ordered = [...candidates.values()].sort((left, right) =>
    Buffer.compare(left.identityBytes, right.identityBytes),
  );
  for (const candidate of ordered) {
    let rendered = candidate.name;
    const fits = NAMESPACE.length + rendered.length + DELIMITER_LENGTH <= MAX_TOOL_NAME_LENGTH;
    if (!fits || used.has(rendered)) {
      for (let attempt = 0; ; attempt += 1) {
        rendered = fitWithHash(
          candidate.name,
          attempt === 0 ? candidate.identity : `${candidate.identity}\0${attempt}`,
        );
        if (!used.has(rendered)) break;
      }
      candidate.hashed = true;
    }
    used.add(rendered);
    if (rendered !== candidate.raw) {
      renames.set(candidate.raw, {
        change: candidate.hashed ? 'hashed' : 'sanitized',
        kind: 'renamed',
        rendered,
      });
    }
  }
  return renames;
}

/** Codex's state directory. It writes there even to print its version. */
function stateDirectory(home: string): Record<string, string> {
  return { CODEX_HOME: home };
}

/** Codex CLI — provider-intercept capture of the converted tool surface. Opt-in. */
export const codexAdapter: Adapter = captureAdapter({
  handshakeFailure: requiredServerFailure,
  launch: async (setup) => {
    await writeFile(join(setup.home, 'config.toml'), buildConfigToml(setup));
    return { args: ['exec', '--skip-git-repo-check', 'ping'], env: stateDirectory(setup.home) };
  },
  name: 'codex',
  read: readCodexBody,
  reply: () => ({ body: '{}', status: 200 }),
  source: npxPackage('@openai/codex', { primeEnv: stateDirectory }),
  toolRenames: codexToolRenames,
});
