/**
 * @file src/adapters/crush.ts
 * Crush adapter (opt-in), over the shared capture flow
 * (src/adapters/capture-adapter.ts): `crush run` starts with a configuration
 * whose one provider is the loopback intercept, and its first Chat Completions
 * request that carries tools is Crush's exact rendered view of the MCP server.
 * Its session-title requests carry none.
 *
 * Crush source paths below are of github.com/charmbracelet/crush at v1.2.1.
 */
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Adapter, RenderedSurface, ToolRename, ToolRenameMap } from '../types.js';
import { type CaptureSetup, captureAdapter, SERVER_KEY } from './capture-adapter.js';
import { type CapturedTools, capturedSurface, readChatCompletionsTools } from './captured-tools.js';
import { npxPackage } from './client-source.js';

const CONFIG_FILE = 'crush.json';
const PROVIDER = 'crosscheck';
const MODEL = 'stub';

/** Where Crush keeps its configuration and state, the first of which it reads `crush.json` from. */
function stateDirectories(home: string): Record<string, string> {
  return {
    CRUSH_GLOBAL_CONFIG: home,
    CRUSH_GLOBAL_DATA: join(home, 'data'),
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'share'),
  };
}

/**
 * A configured value that Crush resolves to exactly `value`. It expands the
 * command, each argument, the URL, and each header value as the text of a shell
 * here-document, `$(command)` included (`ExpandValueInDir`,
 * internal/shell/expand.go), where a backslash keeps the three characters that
 * mean anything there literal.
 */
function literal(value: string): string {
  return value.replaceAll(/[\\$`]/g, '\\$&');
}

/**
 * The server entry carries no `timeout`. Crush's own limit on a server, 10 s by
 * default, could follow the run's, but its first request leaves 10 s after start
 * whatever that says (`InitWaitBudget`, internal/agent/tools/mcp/initgate.go).
 */
function targetConfig({ headers, target }: CaptureSetup): Record<string, unknown> {
  if (target.kind === 'stdio') {
    return { args: target.args.map(literal), command: literal(target.command), type: 'stdio' };
  }
  return {
    // What a variable expands to is not expanded again.
    headers: Object.fromEntries(headers.map(({ name, variable }) => [name, `$${variable}`])),
    type: 'http',
    url: literal(target.url),
  };
}

function buildConfig(setup: CaptureSetup): string {
  const model = { model: MODEL, provider: PROVIDER };
  return JSON.stringify({
    mcp: { [SERVER_KEY]: targetConfig(setup) },
    models: { large: model, small: model },
    options: { disable_metrics: true, disable_provider_auto_update: true },
    providers: {
      [PROVIDER]: {
        api_key: 'mcp-crosscheck',
        base_url: `${setup.origin}/v1`,
        models: [{ context_window: 128_000, default_max_tokens: 1_000, id: MODEL, name: MODEL }],
        type: 'openai-compat',
      },
    },
  });
}

function readCrushBody(body: unknown): CapturedTools {
  return readChatCompletionsTools(body, `mcp__${SERVER_KEY}__`);
}

/**
 * Extract Crush's rendered MCP tools from a captured request body: the functions
 * named `mcp__target__<tool>`. Entries that do not parse are left out. Null when
 * no MCP tool parsed.
 */
export function surfaceFromCrushBody(body: unknown): RenderedSurface | null {
  return capturedSurface(readCrushBody(body));
}

/** Crush's bound on `mcp__target__<tool>`, a hash suffix included; a cleaned name is ASCII. */
const MAX_TOOL_NAME_LENGTH = 64;
const HASH_LENGTH = 6;
/** What Crush calls a name that cleans down to nothing. */
const PLACEHOLDER = 'x';

/** `clean`: characters outside `[a-zA-Z0-9_-]` become `_`, a run of `_` becomes one, and none is left at either end. */
function cleanCrushName(name: string): string {
  const cleaned = name.replaceAll(/[^a-zA-Z0-9_-]/g, '_').replaceAll(/_{2,}/g, '_');
  return cleaned.replace(/^_/, '').replace(/_$/, '') || PLACEHOLDER;
}

/**
 * Crush's rename of the configured server's tools, a port of `Tool`
 * (internal/mcpname/mcpname.go) for the server keyed `target`. A name that
 * cleaning leaves alone and that fits 64 characters beside the server's is
 * verbatim. Any other is cleaned, cut to fit, and ends in
 * `__<6 hex of sha256("target\0<tool>")>`. Each name is settled on its own, and
 * a cleaned one holds no `__`, so a hashed name never meets a verbatim one. Pure.
 */
export function crushToolRenames(groundTruthNames: readonly string[]): ToolRenameMap {
  const available = MAX_TOOL_NAME_LENGTH - `mcp__${SERVER_KEY}__`.length;
  const renames = new Map<string, ToolRename>();
  for (const raw of new Set(groundTruthNames)) {
    const cleaned = cleanCrushName(raw);
    if (cleaned === raw && raw.length <= available) continue;
    const digest = createHash('sha256').update(`${SERVER_KEY}\0${raw}`, 'utf8').digest('hex');
    const suffix = `__${digest.slice(0, HASH_LENGTH)}`;
    const fitted = cleaned.slice(0, available - suffix.length).replace(/_$/, '');
    renames.set(raw, { change: 'hashed', kind: 'renamed', rendered: `${fitted}${suffix}` });
  }
  return renames;
}

/** Crush — provider-intercept capture of the converted tool surface. Opt-in. */
export const crushAdapter: Adapter = captureAdapter({
  emptyCapture:
    'model request captured but it carried no MCP tools — the server may have failed to start under crush, which waits at most 10 s for it whatever --timeout says',
  launch: async (setup) => {
    await writeFile(join(setup.home, CONFIG_FILE), buildConfig(setup));
    return {
      args: [
        'run',
        '--quiet',
        '--data-dir',
        join(setup.home, 'project'),
        '--model',
        `${PROVIDER}/${MODEL}`,
        'ping',
      ],
      env: stateDirectories(setup.home),
    };
  },
  name: 'crush',
  read: readCrushBody,
  source: npxPackage('@charmland/crush', { primeEnv: stateDirectories }),
  toolRenames: crushToolRenames,
});
