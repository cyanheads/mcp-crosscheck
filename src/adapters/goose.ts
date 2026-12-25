/**
 * @file src/adapters/goose.ts
 * Goose adapter (opt-in), over the shared capture flow
 * (src/adapters/capture-adapter.ts): the installed `goose` runs one headless
 * prompt from a throwaway GOOSE_PATH_ROOT whose config file names the target as
 * its only configured extension, with the loopback intercept as its OpenAI host.
 * Its first tools-bearing Chat Completions request holds the server's tools as
 * `target__<name>` beside Goose's built-in ones.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Adapter, RenderedSurface, ToolRename, ToolRenameMap } from '../types.js';
import { blake3Hex } from '../util/blake3.js';
import { excerpt } from '../util/exec.js';
import { type CaptureSetup, captureAdapter, SERVER_KEY, shadowedTool } from './capture-adapter.js';
import { envReference, referencedHeaders, TARGET_URL_VARIABLE } from './capture-environment.js';
import { type CapturedTools, capturedSurface, readChatCompletionsTools } from './captured-tools.js';
import { installedExecutable } from './client-source.js';

/**
 * What every tool of the target's is named under, a hashed one included. None
 * of Goose's own can be: its built-in extensions either prefix their tools
 * with another name (`apps__`, `extensionmanager__`) or send them bare
 * (`shell`, `edit`), and it refuses two extensions with one name.
 */
const TOOL_PREFIX = `${SERVER_KEY}__`;

/** Goose's `config.yaml`, as JSON, which YAML contains. */
function buildConfig({ headers, target, timeoutMs }: CaptureSetup): string {
  const transport =
    target.kind === 'stdio'
      ? // The launcher command line: the target's environment lives in its spec file, not here.
        { args: target.args, cmd: target.command, type: 'stdio' }
      : {
          env_keys: headers.map(({ variable }) => variable),
          // The URL goes in the extension's own variables, so that Goose expands nothing inside it.
          envs: { [TARGET_URL_VARIABLE]: target.url },
          headers: referencedHeaders(headers),
          type: 'streamable_http',
          // Goose expands `$NAME` and `${NAME}` here, once: what a variable holds is left as it is.
          uri: envReference(TARGET_URL_VARIABLE),
        };
  const extension = {
    description: '',
    enabled: true,
    name: SERVER_KEY,
    // In whole seconds. It bounds tools/list, not the server's start (see START_LIMIT).
    timeout: Math.ceil(timeoutMs / 1000),
    ...transport,
  };
  return `${JSON.stringify({ extensions: { [SERVER_KEY]: extension } }, null, 2)}\n`;
}

/** Read the target's `target__<name>` tools out of a captured request body. */
function readGooseBody(body: unknown): CapturedTools {
  return readChatCompletionsTools(body, TOOL_PREFIX);
}

/** Extract the target's tools from a Goose Chat Completions request; unparseable ones are left out. Null when there are none. */
export function surfaceFromGooseBody(body: unknown): RenderedSurface | null {
  return capturedSurface(readGooseBody(body));
}

const PROVIDER_SAFE_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
/** How much of a rewritten name's own text is kept, in Unicode scalars, prefix included. */
const KEPT_NAME_LENGTH = 55;
const HASH_LENGTH = 8;
/** The Unicode Tag block: invisible characters that can hide text in a name. */
const UNICODE_TAG = /[\u{E0000}-\u{E007F}]/u;

/**
 * `provider_safe_tool_name` (crates/oi-kit-agent/src/mcp/lease.rs, Goose
 * 1.64.0), applied to the prefixed name: a name outside `[a-zA-Z0-9_-]{1,64}`
 * becomes its first 55 characters with the others replaced by `_`, then `_`
 * and 8 hex digits of the whole name's BLAKE3. Returned without the prefix,
 * which it always keeps.
 */
function gooseToolName(name: string): string {
  const prefixed = `${TOOL_PREFIX}${name}`;
  if (PROVIDER_SAFE_NAME.test(prefixed)) return name;
  // Spreading walks Unicode scalars, as Rust's `chars()` does; an astral one is two units, one `_`.
  const kept = [...prefixed].slice(0, KEPT_NAME_LENGTH).join('');
  const hash = blake3Hex(new TextEncoder().encode(prefixed)).slice(0, HASH_LENGTH);
  return `${kept.replace(/[^a-zA-Z0-9_-]/gu, '_')}_${hash}`.slice(TOOL_PREFIX.length);
}

/**
 * Goose's rename of the configured server's tools, keyed on the extension name
 * `target`. A name with a Unicode Tag character is dropped before any rename
 * (`sanitize_tool_definitions`, crates/oi-kit-agent/src/mcp/tool_unicode_tags.rs);
 * the rest follow `gooseToolName`; of names that render alike, which takes one
 * tool advertised under another's hashed name, the first in `tools/list` order
 * is kept (`ToolCatalog::build`, lease.rs). A repeated name is one tool. Pure.
 */
export function gooseToolRenames(groundTruthNames: readonly string[]): ToolRenameMap {
  const renames = new Map<string, ToolRename>();
  /** Rendered name → the advertised name that took it. */
  const taken = new Map<string, string>();
  for (const raw of new Set(groundTruthNames)) {
    if (UNICODE_TAG.test(raw)) {
      renames.set(raw, {
        kind: 'dropped',
        reason: 'its name holds an invisible Unicode Tag character, and Goose skips such a tool',
      });
      continue;
    }
    const rendered = gooseToolName(raw);
    const holder = taken.get(rendered);
    if (holder !== undefined) {
      renames.set(raw, shadowedTool({ client: 'Goose', holder, keeps: 'first', rendered }));
      continue;
    }
    taken.set(rendered, raw);
    if (rendered !== raw) renames.set(raw, { change: 'hashed', kind: 'renamed', rendered });
  }
  return renames;
}

/**
 * Goose opens with the 2026-07-28 protocol's `server/discover`, over either
 * transport, and waits 10 s for the answer (`DEFAULT_AUTO_DISCOVER_TIMEOUT`,
 * rmcp 3.11.0 src/service/client.rs) before it sends the older `initialize`. A
 * server that was still starting then answers both, and Goose takes its answer
 * to the first as a failure of the second. No Goose setting changes the 10 s.
 */
const START_LIMIT =
  'goose gives a server 10 s to answer its first request, whatever --timeout says';

const FAILURE_START = `Failed to start extension '${SERVER_KEY}' (`;
const FAILURE_END = '), continuing without it';

/**
 * Goose's reason for leaving the target out, from the notice it prints on
 * stderr before it sends its request without the server; null when it printed
 * none. The reason can quote the server's whole stderr, on many lines.
 */
function startFailure(stderr: string): string | null {
  const start = stderr.indexOf(FAILURE_START);
  const end = stderr.lastIndexOf(FAILURE_END);
  return start === -1 || end < start ? null : stderr.slice(start + FAILURE_START.length, end);
}

/** Goose's whole state directory: configuration, sessions, and logs. */
const pathRoot = (home: string) => join(home, 'goose');

/** The detail for a capture without the target's tools: Goose's own reason when it printed one. */
function leftOutDetail(stderr: string): string {
  const reason = startFailure(stderr);
  return reason === null
    ? "model request captured but it carried none of the server's tools — goose printed no notice that the server failed to start, so its tools/list may have failed"
    : `goose could not start the server and went on without it — ${excerpt(reason)}; ${START_LIMIT}`;
}

/** Goose — installed-client loopback capture of converted input schemas. Opt-in. */
export const gooseAdapter: Adapter = captureAdapter({
  emptyCapture: leftOutDetail,
  launch: async (setup) => {
    const root = pathRoot(setup.home);
    const configDir = join(root, 'config');
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, 'config.yaml'), buildConfig(setup));
    return {
      args: ['run', '--no-session', '-t', 'ping'],
      env: {
        GOOSE_DISABLE_KEYRING: '1',
        GOOSE_MODEL: 'crosscheck-stub',
        GOOSE_PATH_ROOT: root,
        GOOSE_PROVIDER: 'openai',
        GOOSE_TELEMETRY_ENABLED: 'false',
        OPENAI_API_KEY: 'mcp-crosscheck-dummy',
        OPENAI_HOST: setup.origin,
      },
    };
  },
  name: 'goose',
  read: readGooseBody,
  source: installedExecutable(
    'goose',
    'goose is not on PATH; it is the command-line program of the Goose agent (Homebrew: block-goose-cli)',
    // Even `goose --version` writes a log.
    { versionEnv: (home) => ({ GOOSE_PATH_ROOT: pathRoot(home) }) },
  ),
  toolRenames: gooseToolRenames,
});
