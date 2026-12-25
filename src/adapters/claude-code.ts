/**
 * @file src/adapters/claude-code.ts
 * Claude Code adapter (opt-in), over the shared capture flow
 * (src/adapters/capture-adapter.ts): the installed `claude` executable runs
 * with isolated user/config directories, one explicit MCP server, dummy auth,
 * and the loopback intercept as its Anthropic base URL. Its first tools-bearing
 * request is the converted tool surface.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Adapter, RenderedSurface, TargetSpec, ToolRename, ToolRenameMap } from '../types.js';
import {
  type CaptureSetup,
  captureAdapter,
  REFUSED_REPLY,
  SERVER_KEY,
  shadowedTool,
} from './capture-adapter.js';
import { envReference, referencedHeaders, TARGET_URL_VARIABLE } from './capture-environment.js';
import {
  bodyTools,
  type CapturedTools,
  capturedSurface,
  readPrefixedTools,
} from './captured-tools.js';
import { installedExecutable } from './client-source.js';

/** Read the `mcp__<server>__<tool>` entries out of a captured request body. */
function readClaudeCodeBody(body: unknown, serverKey: string): CapturedTools {
  return readPrefixedTools(bodyTools(body), {
    prefix: `mcp__${serverKey}__`,
    schemaKey: 'input_schema',
  });
}

/** Extract exact `mcp__<server>__<tool>` entries from a Claude Code model request; unparseable ones are left out. */
export function surfaceFromClaudeCodeBody(
  body: unknown,
  serverKey = SERVER_KEY,
): RenderedSurface | null {
  return capturedSurface(readClaudeCodeBody(body, serverKey));
}

/** The prefix Claude Code puts on each of the configured server's tool names. */
const TOOL_PREFIX = `mcp__${SERVER_KEY}__`;
/** The longest prefixed tool name Claude Code sends, in UTF-16 code units. */
const MAX_TOOL_NAME_LENGTH = 128;
const SPECIAL_PREFIX = 'claude.ai ';

function isNameCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    code === 0x2d
  );
}

/**
 * Claude Code's tool-name rule (2.1.325): each UTF-16 code unit outside
 * `[a-zA-Z0-9_-]` becomes `_`; a name beginning `claude.ai ` also has its
 * underscore runs collapsed to one and trimmed from both ends. One pass,
 * deciding each unit from the output so far.
 */
function claudeCodeToolName(name: string): string {
  const special = name.startsWith(SPECIAL_PREFIX);
  let rendered = '';
  for (let index = 0; index < name.length; index += 1) {
    const unit = isNameCode(name.charCodeAt(index)) ? (name[index] as string) : '_';
    if (special && unit === '_' && (rendered === '' || rendered.endsWith('_'))) continue;
    rendered += unit;
  }
  return special && rendered.endsWith('_') ? rendered.slice(0, -1) : rendered;
}

/**
 * Claude Code's rename of the configured server's tools, keyed on the server
 * key `target`. Names are sanitized (`claudeCodeToolName`); a name whose
 * prefixed form passes 128 code units is dropped; of names that render alike,
 * the first in `tools/list` order is kept and the rest are dropped. A repeated
 * name is one tool. Pure.
 */
export function claudeCodeToolRenames(groundTruthNames: readonly string[]): ToolRenameMap {
  const renames = new Map<string, ToolRename>();
  const seen = new Set<string>();
  /** Rendered name → the advertised name that took it. */
  const taken = new Map<string, string>();
  for (const raw of groundTruthNames) {
    if (seen.has(raw)) continue;
    seen.add(raw);
    const rendered = claudeCodeToolName(raw);
    const length = TOOL_PREFIX.length + rendered.length;
    if (length > MAX_TOOL_NAME_LENGTH) {
      renames.set(raw, {
        kind: 'dropped',
        reason: `its rendered name ${JSON.stringify(TOOL_PREFIX + rendered)} is ${length} characters, and Claude Code sends none longer than ${MAX_TOOL_NAME_LENGTH}`,
      });
      continue;
    }
    const holder = taken.get(rendered);
    if (holder !== undefined) {
      renames.set(raw, shadowedTool({ client: 'Claude Code', holder, keeps: 'first', rendered }));
      continue;
    }
    taken.set(rendered, raw);
    if (rendered !== raw) renames.set(raw, { change: 'sanitized', kind: 'renamed', rendered });
  }
  return renames;
}

/** What Claude Code replaces in a configured value: `${NAME}` when `NAME` is set, `${NAME:-default}` always. */
const EXPANSION_PATTERN = /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-|\})/;

/**
 * An HTTP target whose header value Claude Code would rewrite is refused: 2.1.358
 * expands headers twice, so such text changes even when it arrives through a
 * reference. A URL is expanded once, and a reference carries it unchanged.
 */
function supportsTarget(target: TargetSpec): string | true {
  if (target.kind === 'stdio') return true;
  const rewritten = Object.entries(target.headers ?? {}).find(([, value]) =>
    EXPANSION_PATTERN.test(value),
  );
  return rewritten === undefined
    ? true
    : `the value of header ${JSON.stringify(rewritten[0])} contains ${envReference('NAME')} text, which Claude Code replaces before it sends the header`;
}

function buildMcpConfig({ headers, target }: CaptureSetup): string {
  const entry =
    target.kind === 'stdio'
      ? // The launcher command line: the target's environment lives in its spec file, not here.
        { args: target.args, command: target.command, type: 'stdio' }
      : {
          headers: referencedHeaders(headers),
          type: 'http',
          url: envReference(TARGET_URL_VARIABLE),
        };
  return `${JSON.stringify({ mcpServers: { [SERVER_KEY]: entry } }, null, 2)}\n`;
}

/**
 * The feature flags that decide what Claude Code does with a schema the
 * Messages API refuses: a root `anyOf`/`oneOf`/`allOf` is flattened into
 * properties, and a tool whose schema is invalid is left out. It fetches the
 * values from Anthropic at startup, which the fence refuses, and stores the last
 * ones in its configuration. These are what installs held on 2026-12-25. With
 * them, 2.1.283 to 2.1.358 send the bytes they send on an open network. Without
 * them they leave root-union tools out and send invalid ones.
 * `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is no substitute: it also turns the
 * stored values off, and the built-in ones of 2.1.325 and older differ.
 */
const FEATURE_FLAGS = {
  tengu_mcp_drop_invalid_tool_schemas: ['*'],
  tengu_mcp_normalize_root_combinators: ['*'],
};

/** Claude Code — installed-client loopback capture of converted input schemas. Opt-in. */
export const claudeCodeAdapter: Adapter = captureAdapter({
  launch: async (setup) => {
    const { home, origin, target, timeoutMs } = setup;
    const configDir = join(home, '.claude');
    const configPath = join(configDir, 'mcp.json');
    await mkdir(configDir);
    await writeFile(configPath, buildMcpConfig(setup));
    await writeFile(
      join(configDir, '.claude.json'),
      JSON.stringify({ cachedGrowthBookFeatures: FEATURE_FLAGS }),
    );
    return {
      args: ['--bare', '--strict-mcp-config', '--mcp-config', configPath, '--print', 'ping'],
      env: {
        ANTHROPIC_API_KEY: 'sk-ant-api03-mcp-crosscheck-dummy',
        ANTHROPIC_BASE_URL: origin,
        CLAUDE_CONFIG_DIR: configDir,
        // Its limit on a server's start and first tools/list, 30 s by default; past it the server is left out.
        MCP_TIMEOUT: String(Math.ceil(timeoutMs)),
        ...(target.kind === 'http' ? { [TARGET_URL_VARIABLE]: target.url } : {}),
      },
    };
  },
  name: 'claude-code',
  read: (body) => readClaudeCodeBody(body, SERVER_KEY),
  reply: ({ method, url }) =>
    method === 'HEAD' && url === '/api/hello' ? { status: 200 } : REFUSED_REPLY,
  source: installedExecutable(
    'claude',
    "claude is not on PATH; on Windows an npm global install provides only claude.cmd, which cannot launch without a shell, so use the native installer's claude.exe",
  ),
  supports: supportsTarget,
  toolRenames: claudeCodeToolRenames,
});
