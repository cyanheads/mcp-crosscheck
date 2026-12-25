/**
 * @file src/adapters/copilot.ts
 * GitHub Copilot CLI adapter (opt-in), over the shared capture flow
 * (src/adapters/capture-adapter.ts): `copilot -p` runs with the loopback
 * intercept as its bring-your-own-key provider, which needs no GitHub sign-in.
 * Its first Chat Completions request waits for the server and carries its tools.
 */
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type {
  Adapter,
  RenderedSurface,
  ToolRename,
  ToolRenameChange,
  ToolRenameMap,
} from '../types.js';
import { type CaptureSetup, captureAdapter, SERVER_KEY } from './capture-adapter.js';
import { DOLLAR_VARIABLE, envReference, referencedHeaders } from './capture-environment.js';
import { type CapturedTools, capturedSurface, readChatCompletionsTools } from './captured-tools.js';
import { npxPackage } from './client-source.js';

/** What Copilot puts before each of the configured server's tool names. */
const TOOL_PREFIX = `${SERVER_KEY}-`;

function readCopilotBody(body: unknown): CapturedTools {
  return readChatCompletionsTools(body, TOOL_PREFIX);
}

/** Extract Copilot's rendered MCP tools from a captured request body. Null when no MCP tool parsed. */
export function surfaceFromCopilotBody(body: unknown): RenderedSurface | null {
  return capturedSurface(readCopilotBody(body));
}

/** Copilot's bound on `target-<tool>`; every name it measures is ASCII by then. */
const MAX_TOOL_NAME_LENGTH = 64;
/** The full stops that end a label: ASCII, ideographic, fullwidth, and halfwidth ideographic. */
const LABEL_SEPARATOR = /[.\u3002\uFF0E\uFF61]/;
const PUNYCODE_DIGITS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** RFC 3492's bias for the next code point, from the delta just written. */
function punycodeBias(delta: number, handled: number, first: boolean): number {
  let rest = Math.floor(delta / (first ? 700 : 2));
  rest += Math.floor(rest / handled);
  let bias = 0;
  for (; rest > 455; bias += 36) rest = Math.floor(rest / 35);
  return bias + Math.floor((36 * rest) / (rest + 38));
}

/** One delta as RFC 3492 writes it, a variable-length integer whose digit ranges follow the bias. */
function punycodeInteger(delta: number, bias: number): string {
  let digits = '';
  let rest = delta;
  for (let position = 36; ; position += 36) {
    const threshold = Math.min(Math.max(position - bias, 1), 26);
    if (rest < threshold) return digits + PUNYCODE_DIGITS[rest];
    const range = 36 - threshold;
    digits += PUNYCODE_DIGITS[threshold + ((rest - threshold) % range)];
    rest = Math.floor((rest - threshold) / range);
  }
}

/**
 * RFC 3492 Punycode of one label as it stands: no case folding or Unicode
 * normalization, which `url.domainToASCII` would add and Copilot does not. It
 * stops once the text is longer than any part of it Copilot keeps, so a long
 * name costs time linear in its length.
 */
function punycode(label: string): string {
  const codes = Array.from(label, (character) => character.codePointAt(0) as number);
  let encoded = label.replace(/\P{ASCII}/gu, '');
  const basicCount = encoded.length;
  if (basicCount > 0) encoded += '-';
  let bias = 72;
  let delta = 0;
  let handled = basicCount;
  let code = 128;
  while (handled < codes.length && encoded.length <= MAX_TOOL_NAME_LENGTH) {
    let next = Number.POSITIVE_INFINITY;
    for (const candidate of codes) if (candidate >= code && candidate < next) next = candidate;
    delta += (next - code) * (handled + 1);
    for (const candidate of codes) {
      if (candidate < next) delta += 1;
      if (candidate !== next) continue;
      encoded += punycodeInteger(delta, bias);
      bias = punycodeBias(delta, handled + 1, handled === basicCount);
      delta = 0;
      handled += 1;
    }
    delta += 1;
    code = next + 1;
  }
  return encoded;
}

/**
 * Copilot's tool name before any shortening: `@` becomes `-`, each
 * dot-separated label with a non-ASCII character becomes its Punycode behind
 * `xn--`, then each character outside `[A-Za-z0-9_-]`, the dots included,
 * becomes `-`.
 */
function copilotToolName(name: string): string {
  return name
    .replaceAll('@', '-')
    .split(LABEL_SEPARATOR)
    .map((label) => (/\P{ASCII}/u.test(label) ? `xn--${punycode(label)}` : label))
    .join('-')
    .replace(/[^\w-]/g, '-');
}

/**
 * Copilot's rename of the configured server's tools. The rewriting and the cut
 * are those of app.js in `@github/copilot` 1.0.63, the last release published
 * as plain JavaScript. 1.0.129 has them in a native module: captures of it show
 * the same names, and settled the order and the clashes.
 *
 * Tools are taken in UTF-8 byte order of their advertised names, a repeated
 * name in listed order. A name that passes 64 characters behind `target-` is
 * cut there, and while the result is taken, cut further for a number counting
 * from 2. A name that fits is not checked: it replaces the tool that holds it,
 * which Copilot then never sends. Pure.
 */
export function copilotToolRenames(groundTruthNames: readonly string[]): ToolRenameMap {
  const ordered = groundTruthNames
    .map((raw) => ({ bytes: Buffer.from(raw, 'utf8'), raw }))
    .sort((left, right) => Buffer.compare(left.bytes, right.bytes));
  /** Rendered name → the advertised name that holds it. */
  const holders = new Map<string, string>();
  /** Advertised name → the first rendered name it was given, and how it got it. */
  const given = new Map<string, { change: ToolRenameChange; rendered: string }>();
  const maxLength = MAX_TOOL_NAME_LENGTH - TOOL_PREFIX.length;
  for (const { raw } of ordered) {
    const name = copilotToolName(raw);
    const isCut = name.length > maxLength;
    let rendered = name.slice(0, maxLength);
    if (isCut) {
      for (let number = 2; holders.has(rendered); number += 1) {
        const suffix = String(number);
        rendered = `${name.slice(0, maxLength - suffix.length)}${suffix}`;
      }
    }
    holders.set(rendered, raw);
    if (!given.has(raw)) given.set(raw, { change: isCut ? 'shortened' : 'sanitized', rendered });
  }

  const renames = new Map<string, ToolRename>();
  for (const [raw, { change, rendered }] of given) {
    const holder = holders.get(rendered);
    if (holder !== raw) {
      renames.set(raw, {
        kind: 'dropped',
        reason: `${JSON.stringify(holder)} also renders as ${JSON.stringify(rendered)}, and Copilot sends only the last such name in sorted order`,
      });
    } else if (rendered !== raw) {
      renames.set(raw, { change, kind: 'renamed', rendered });
    }
  }
  return renames;
}

/**
 * Where the caller's own Copilot unpacks each release it runs, about 350 MB,
 * under `pkg/<platform>/<version>`. The install step unpacks there and the
 * launch reuses it. A run adds its own version and, because it is killed, leaves
 * two small lock files there; with updates off, Copilot removes no other version.
 */
function packageCache(): string {
  const { COPILOT_CACHE_HOME, COPILOT_PKG_CACHE_HOME, LOCALAPPDATA, XDG_CACHE_HOME } = process.env;
  const configured = COPILOT_PKG_CACHE_HOME || COPILOT_CACHE_HOME;
  if (configured) return configured;
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'copilot');
  const caches = process.platform === 'win32' ? LOCALAPPDATA : XDG_CACHE_HOME;
  return join(caches || join(homedir(), '.cache'), 'copilot');
}

/** What the install step and the launch share. */
function clientEnvironment(home: string): Record<string, string> {
  return {
    // On, a newer release in the package cache runs in place of the one asked for.
    COPILOT_AUTO_UPDATE: 'false',
    // Even `--version` makes a directory for logs here.
    COPILOT_HOME: join(home, '.copilot'),
    COPILOT_PKG_CACHE_HOME: packageCache(),
    // Copilot's and npm's compile caches would otherwise go in the install step's temp directory, the caller's.
    NODE_DISABLE_COMPILE_CACHE: '1',
  };
}

/**
 * Copilot replaces `$NAME`, `${NAME}`, and `${NAME:-default}` in a URL or a
 * header value once, and leaves what it puts there alone. So a header value is
 * one reference. A URL has to be valid before that, so it is written out with a
 * reference for each `$` it holds.
 */
function buildMcpConfig({ headers, target, timeoutMs }: CaptureSetup): string {
  const entry =
    target.kind === 'stdio'
      ? // The launcher command line: the target's environment lives in its spec file, not here.
        { args: target.args, command: target.command, type: 'local' }
      : {
          headers: referencedHeaders(headers),
          type: 'http',
          url: target.url.replaceAll('$', () => envReference(DOLLAR_VARIABLE)),
        };
  const server = {
    ...entry,
    // Otherwise a long tool list can go behind a search tool, out of the request.
    deferTools: 'never',
    // Its limit on a server's start and first tools/list; it takes less than 60 s as 60 s.
    timeout: Math.ceil(timeoutMs),
    tools: ['*'],
  };
  return `${JSON.stringify({ mcpServers: { [SERVER_KEY]: server } }, null, 2)}\n`;
}

/** GitHub Copilot CLI — loopback capture of converted input schemas. Opt-in. */
export const copilotAdapter: Adapter = captureAdapter({
  launch: async (setup) => {
    const { home, origin, target } = setup;
    const configPath = join(home, 'mcp.json');
    await writeFile(configPath, buildMcpConfig(setup));
    return {
      args: [
        '-p',
        'ping',
        '--allow-all-tools',
        '--disable-builtin-mcps',
        '--additional-mcp-config',
        `@${configPath}`,
      ],
      env: {
        ...clientEnvironment(home),
        COPILOT_MCP_TOOL_CACHE: 'false',
        COPILOT_MODEL: 'crosscheck-stub',
        COPILOT_OFFLINE: 'true',
        COPILOT_PROVIDER_API_KEY: 'mcp-crosscheck-dummy',
        COPILOT_PROVIDER_BASE_URL: `${origin}/v1`,
        COPILOT_PROVIDER_TYPE: 'openai',
        ...(target.kind === 'http' ? { [DOLLAR_VARIABLE]: '$' } : {}),
      },
    };
  },
  name: 'copilot',
  read: readCopilotBody,
  source: npxPackage('@github/copilot', { primeEnv: clientEnvironment }),
  toolRenames: copilotToolRenames,
});
