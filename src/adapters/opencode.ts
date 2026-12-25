/**
 * @file src/adapters/opencode.ts
 * OpenCode adapter (opt-in), over the shared capture flow
 * (src/adapters/capture-adapter.ts): `opencode run` starts with a configuration
 * whose one provider is the loopback intercept, and its first Chat Completions
 * request that carries tools is OpenCode's exact rendered view of the MCP server.
 * A title request without tools goes out beside it.
 *
 * OpenCode source paths below are of github.com/anomalyco/opencode at v1.19.6.
 */
import { join } from 'node:path';

import type { Adapter, RenderedSurface, ToolRename, ToolRenameMap } from '../types.js';
import { type CaptureSetup, captureAdapter, SERVER_KEY, shadowedTool } from './capture-adapter.js';
import { tempDirectory } from './capture-environment.js';
import { type CapturedTools, capturedSurface, readChatCompletionsTools } from './captured-tools.js';
import { type ClientSource, npxPackage } from './client-source.js';

const PACKAGE = 'opencode-ai';

/** Where OpenCode keeps its state. It creates all of these on every start, `--version` included. */
function stateDirectories(home: string): Record<string, string> {
  return {
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_STATE_HOME: join(home, 'state'),
  };
}

/**
 * OpenCode's own limit on connecting to a server and on listing its tools, 30 s
 * each by default, follows the run's. It takes whole milliseconds only.
 */
function targetConfig({ target, timeoutMs }: CaptureSetup): Record<string, unknown> {
  const timeout = Math.ceil(timeoutMs);
  return target.kind === 'stdio'
    ? { command: [target.command, ...target.args], timeout, type: 'local' }
    : { headers: target.headers ?? {}, oauth: false, timeout, type: 'remote', url: target.url };
}

/**
 * The configuration, as JSON in which OpenCode finds nothing to expand. It
 * replaces each `{env:NAME}`, and then each `{file:path}`, in the text of a
 * configuration before it parses that text (`substitute`,
 * packages/opencode/src/config/variable.ts). The brace that would open one is
 * written as a JSON escape, which only the parser turns back into a brace.
 *
 * Header values are therefore literal here, in a variable of the client's
 * environment. Named as `{env:NAME}` they would be pasted into the JSON as they
 * are: a quote or a backslash in one breaks the configuration, and `{file:path}`
 * in one is replaced by that file's content.
 */
function configContent(setup: CaptureSetup): string {
  const config = {
    mcp: { [SERVER_KEY]: targetConfig(setup) },
    provider: {
      crosscheck: {
        models: { stub: {} },
        npm: '@ai-sdk/openai-compatible',
        options: { apiKey: 'mcp-crosscheck', baseURL: `${setup.origin}/v1` },
      },
    },
  };
  return JSON.stringify(config).replaceAll(/\{(?=env:|file:)/g, '\\u007b');
}

function readOpencodeBody(body: unknown): CapturedTools {
  return readChatCompletionsTools(body, `${SERVER_KEY}_`);
}

/**
 * Extract OpenCode's rendered MCP tools from a captured request body: the
 * functions named `target_<tool>`. Entries that do not parse are left out. Null
 * when no MCP tool parsed.
 */
export function surfaceFromOpencodeBody(body: unknown): RenderedSurface | null {
  return capturedSurface(readOpencodeBody(body));
}

/**
 * OpenCode's rename of the configured server's tools, a port of `sanitize` and
 * `toolName` (packages/opencode/src/mcp/catalog.ts): each UTF-16 unit outside
 * `[a-zA-Z0-9_-]` becomes `_`, with no limit on length. The tools are then keyed
 * by that name in `tools/list` order (`MCP.tools`, packages/opencode/src/mcp/index.ts),
 * so of names that render alike the last listed is kept and the rest are
 * dropped. A repeated name is one tool. Pure.
 */
export function opencodeToolRenames(groundTruthNames: readonly string[]): ToolRenameMap {
  const sanitize = (name: string) => name.replaceAll(/[^a-zA-Z0-9_-]/g, '_');
  /** Rendered name → the advertised name that keeps it. */
  const kept = new Map(groundTruthNames.map((raw) => [sanitize(raw), raw]));
  const renames = new Map<string, ToolRename>();
  for (const raw of new Set(groundTruthNames)) {
    const rendered = sanitize(raw);
    const holder = kept.get(rendered);
    if (holder !== raw) {
      // Every rendered name in the list has a keeper in `kept`.
      renames.set(
        raw,
        shadowedTool({ client: 'OpenCode', holder: holder as string, keeps: 'last', rendered }),
      );
    } else if (rendered !== raw) {
      renames.set(raw, { change: 'sanitized', kind: 'renamed', rendered });
    }
  }
  return renames;
}

const install = npxPackage(PACKAGE, {
  primeEnv: (home) => ({
    ...stateDirectories(home),
    // Its install script links the platform's binary, and npm 12 skips install scripts by default.
    npm_config_allow_scripts: PACKAGE,
    ...tempDirectory(home),
  }),
});

/**
 * The npm package. npx reuses a copy it already holds, and one that npm 12
 * installed for something else has no binary, whatever this run allows. OpenCode
 * then says how to repair a `node_modules` the user never made, so the detail
 * names the copy to delete instead.
 */
const source: ClientSource = async (request) => {
  const resolution = await install(request);
  if (
    resolution.kind === 'resolved' ||
    !resolution.detail.includes('postinstall script was not run')
  ) {
    return resolution;
  }
  const spec = resolution.version === null ? PACKAGE : `${PACKAGE}@${resolution.version}`;
  return {
    ...resolution,
    detail: `npx holds a copy of ${spec} that was installed without its install script and cannot start — delete it with npm cache npx rm <key>, whose key npm cache npx ls prints, then run again with npm's ignore-scripts setting off`,
  };
};

/** OpenCode — provider-intercept capture of the converted tool surface. Opt-in. */
export const opencodeAdapter: Adapter = captureAdapter({
  // The MCP SDK inside OpenCode ends the initialize request at 60 s, and no setting reaches it.
  emptyCapture:
    'model request captured but it carried no MCP tools — the server may have failed to start under opencode, which waits at most 60 s for its initialize reply whatever --timeout says',
  launch: (setup) => ({
    args: ['run', '--model', 'crosscheck/stub', 'ping'],
    env: {
      ...stateDirectories(setup.home),
      OPENCODE_CONFIG_CONTENT: configContent(setup),
      // The provider catalog comes from models.opencode.ai, which the fence refuses.
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      // Otherwise it reads configuration and instructions from the scratch directory's ancestors.
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    },
  }),
  name: 'opencode',
  read: readOpencodeBody,
  source,
  toolRenames: opencodeToolRenames,
});
