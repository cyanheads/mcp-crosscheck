/**
 * @file src/adapters/gemini.ts
 * Gemini CLI adapter (opt-in), over the shared capture flow
 * (src/adapters/capture-adapter.ts): one headless prompt runs under a throwaway
 * `GEMINI_CLI_HOME` whose API base URL is the loopback intercept. A routing
 * request without tools goes out first; the `:streamGenerateContent` request
 * after it carries the server's tools as `mcp_target_<tool>` declarations.
 *
 * Gemini CLI holds its first request until every configured server has
 * connected or failed, so a failed server leaves a request with only the
 * built-in tools in it.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isRecord } from '../schema.js';
import type { Adapter, RenderedSurface, ToolRename, ToolRenameMap } from '../types.js';
import { excerpt } from '../util/exec.js';
import {
  type CaptureLaunch,
  type CaptureSetup,
  captureAdapter,
  SERVER_KEY,
  shadowedTool,
} from './capture-adapter.js';
import { DOLLAR_VARIABLE, envReference } from './capture-environment.js';
import {
  bodyTools,
  type CapturedTools,
  capturedSurface,
  readPrefixedTools,
} from './captured-tools.js';
import { npxPackage } from './client-source.js';

/** What Gemini CLI puts before the name of each of that server's tools. */
const TOOL_PREFIX = `mcp_${SERVER_KEY}_`;
/** Gemini CLI's own limit, one below the 64 characters the Gemini API allows. */
const MAX_TOOL_NAME_LENGTH = 63;
/** The parameter Gemini CLI adds to every tool's input, in place of one the server declared under that name. */
const INJECTED_PROPERTY = 'wait_for_previous';
/** A built-in tool that Gemini CLI turns off when it runs headless, and with it an MCP tool of the same name. */
const HEADLESS_EXCLUDED = 'ask_user';

/**
 * A settings value that Gemini CLI reads as `text` itself. It expands `$NAME`,
 * `${NAME}`, and `${NAME:-default}` in every setting, once.
 */
function literal(text: string): string {
  return text.replaceAll('$', () => envReference(DOLLAR_VARIABLE));
}

/** Holds a lone `%`, for a header value on Windows. */
const PERCENT_VARIABLE = 'MCP_CROSSCHECK_PERCENT';

/**
 * The target's headers, as settings naming an environment variable each, and
 * those variables. Gemini CLI expands a header twice: `$NAME` with the other
 * settings, then every variable in the result, where an unset one becomes empty
 * and `\$` a plain `$`. So the variable holds the value with each `$` escaped.
 * On Windows the second pass also replaces `%NAME%`, once and before the rest,
 * with no escape for it, so each `%` there is a reference to one.
 */
function headerSettings({ headers, target }: CaptureSetup): {
  env: Record<string, string>;
  headers: Record<string, string>;
} {
  const values = target.kind === 'http' ? (target.headers ?? {}) : {};
  const windows = process.platform === 'win32';
  const settings: ReturnType<typeof headerSettings> = {
    env: windows ? { [PERCENT_VARIABLE]: '%' } : {},
    headers: {},
  };
  for (const { name, variable } of headers) {
    const escaped = `${variable}_ESCAPED`;
    const value = (values[name] as string).replaceAll('$', () => '\\$');
    settings.env[escaped] = windows ? value.replaceAll('%', `%${PERCENT_VARIABLE}%`) : value;
    settings.headers[name] = `$${escaped}`;
  }
  return settings;
}

/** The names that move Gemini CLI's state and its machine-wide settings into the throwaway `HOME`. */
function stateEnvironment(home: string): Record<string, string> {
  return {
    GEMINI_CLI_HOME: home,
    GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(home, 'system-defaults.json'),
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(home, 'system-settings.json'),
  };
}

/**
 * Allows every tool. Headless, Gemini CLI denies what it would ask a user
 * about, and leaves a denied tool out of the request: every MCP tool, and, even
 * on a server marked `trust`, one whose own name is that of a denied built-in,
 * such as `write_file` or `run_shell_command`. An interactive session sends
 * them all. Nothing can run here: the model never answers.
 */
const POLICY = `[[rule]]
toolName = "*"
decision = "allow"
priority = 999
`;

async function launch(setup: CaptureSetup): Promise<CaptureLaunch> {
  const { home, origin, target, timeoutMs } = setup;
  const header = headerSettings(setup);
  const server =
    target.kind === 'stdio'
      ? // The launcher command line: the target's environment lives in its spec file, not here.
        { args: target.args.map(literal), command: literal(target.command) }
      : { headers: header.headers, type: 'http', url: literal(target.url) };
  const settings = {
    general: { enableAutoUpdate: false, enableAutoUpdateNotification: false },
    // Gemini CLI's own limit on connecting and on listing tools, 10 minutes each by default, follows the run's.
    mcpServers: { [SERVER_KEY]: { ...server, timeout: Math.ceil(timeoutMs) } },
    privacy: { usageStatisticsEnabled: false },
    security: { auth: { selectedType: 'gemini-api-key' } },
    telemetry: { enabled: false },
  };
  const directory = join(home, '.gemini');
  await mkdir(join(directory, 'policies'), { recursive: true });
  await writeFile(join(directory, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`);
  await writeFile(join(directory, 'policies', 'crosscheck.toml'), POLICY);
  return {
    // `--debug` prints why a server failed, for `emptyCapture`; the tools sent are the same without it.
    args: ['--skip-trust', '--debug', '-p', 'ping'],
    env: {
      ...stateEnvironment(home),
      ...header.env,
      [DOLLAR_VARIABLE]: '$',
      GEMINI_API_KEY: 'mcp-crosscheck',
      GOOGLE_GEMINI_BASE_URL: origin,
    },
  };
}

/**
 * A tool declaration without the `wait_for_previous` Gemini CLI added to it. On
 * a tool that declares its own, the client wrote over that one, so the server's
 * is then reported missing, which it is.
 */
function withoutInjected(declaration: Record<string, unknown>): Record<string, unknown> {
  const { parametersJsonSchema: schema } = declaration;
  if (!isRecord(schema) || !isRecord(schema.properties)) return declaration;
  const { [INJECTED_PROPERTY]: _injected, ...properties } = schema.properties;
  return { ...declaration, parametersJsonSchema: { ...schema, properties } };
}

/** Read the server's tools out of a captured request body. */
function readGeminiBody(body: unknown): CapturedTools {
  const declarations = bodyTools(body)
    .flatMap((entry): unknown[] =>
      isRecord(entry) && Array.isArray(entry.functionDeclarations)
        ? entry.functionDeclarations
        : [],
    )
    .filter(isRecord)
    .map(withoutInjected);
  return readPrefixedTools(declarations, {
    prefix: TOOL_PREFIX,
    schemaKey: 'parametersJsonSchema',
  });
}

/**
 * Extract Gemini CLI's rendered MCP tools from a captured request body, without
 * the `wait_for_previous` parameter it adds to each. Entries that do not parse
 * are left out. Null when no MCP tool parsed.
 */
export function surfaceFromGeminiBody(body: unknown): RenderedSurface | null {
  return capturedSurface(readGeminiBody(body));
}

/**
 * The full name Gemini CLI sends a tool under, a port of `generateValidName`
 * (packages/core/src/tools/mcp-tool.ts, v0.74.1) for the server keyed `target`:
 * each UTF-16 unit outside `[A-Za-z0-9_\-.:]` becomes `_`, and a name past the
 * limit keeps its first and last 30 characters around `...`.
 */
function geminiToolName(name: string): string {
  const valid = `${TOOL_PREFIX}${name}`.replace(/[^a-zA-Z0-9_\-.:]/g, '_');
  return valid.length > MAX_TOOL_NAME_LENGTH
    ? `${valid.slice(0, 30)}...${valid.slice(-30)}`
    : valid;
}

/**
 * Gemini CLI's rename of the configured server's tools. Its registry
 * (packages/core/src/tools/tool-registry.ts, v0.74.1) is keyed by the rendered
 * name and overwrites, so of the names that render alike only the one listed
 * last is sent. A repeated name is one tool. A tool named `ask_user` is left
 * out by the headless run the capture uses, whatever the policy. Pure.
 */
export function geminiToolRenames(groundTruthNames: readonly string[]): ToolRenameMap {
  /** Rendered name → the advertised name that holds it once every tool is registered. */
  const holders = new Map(groundTruthNames.map((name) => [geminiToolName(name), name]));
  const renames = new Map<string, ToolRename>();
  for (const name of groundTruthNames) {
    const full = geminiToolName(name);
    const holder = holders.get(full);
    const rendered = full.slice(TOOL_PREFIX.length);
    if (holder !== name) {
      // Every full name in the list has a holder.
      renames.set(
        name,
        shadowedTool({ client: 'Gemini CLI', holder: holder as string, keeps: 'last', rendered }),
      );
    } else if (rendered === HEADLESS_EXCLUDED) {
      renames.set(name, {
        kind: 'dropped',
        reason: `Gemini CLI has a built-in tool named ${JSON.stringify(rendered)} that it turns off outside an interactive session, and leaves out every tool of that name with it; an interactive session sends this one`,
      });
    } else if (rendered !== name) {
      // Replacing characters keeps a name's length, so only a cut one was over the limit.
      const cut = TOOL_PREFIX.length + name.length > MAX_TOOL_NAME_LENGTH;
      renames.set(name, { change: cut ? 'shortened' : 'sanitized', kind: 'renamed', rendered });
    }
  }
  return renames;
}

/** Gemini CLI's line on a server it got no tools from: the reason, then usually the error itself, which repeats it. */
const DISCOVERY_FAILURE = new RegExp(
  `Error during discovery for MCP server '${SERVER_KEY}': (.*?)(?: \\S*Error: \\1)?$`,
  'm',
);

/**
 * What 0.61.0 to 0.69.0 say of every HTTP server on Node 26 when `NO_PROXY` is
 * set, as the fence sets it (measured on 26.15.1; 0.70.0 connects).
 */
const NODE_26_FAILURE = 'Unexpected content type: null';

/** Why a captured request carries no MCP tools, in Gemini CLI's own words where it gave any. */
function emptyCapture(stderr: string): string {
  const reason = DISCOVERY_FAILURE.exec(stderr)?.[1];
  const captured = 'model request captured but it carried no MCP tools';
  if (reason === undefined) return `${captured}, and gemini reported no error from the server`;
  const note = reason.includes(NODE_26_FAILURE)
    ? ' (on Node 26, Gemini CLI before 0.70.0 fails this way on every HTTP server, whatever the server does)'
    : '';
  return `${captured} — gemini could not use the server: ${excerpt(reason)}${note}`;
}

/** Gemini CLI — provider-intercept capture of the converted tool surface. Opt-in. */
export const geminiAdapter: Adapter = captureAdapter({
  emptyCapture,
  launch,
  name: 'gemini',
  read: readGeminiBody,
  source: npxPackage('@google/gemini-cli', { primeEnv: stateEnvironment }),
  toolRenames: geminiToolRenames,
});
