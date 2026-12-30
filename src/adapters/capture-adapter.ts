/**
 * @file src/adapters/capture-adapter.ts
 * The one flow behind every capture-only adapter. It finds the client, starts
 * it in an isolated environment fenced to loopback, waits for the first model
 * request that carries tools, and turns how that ended into the adapter's
 * result. No login, no model reply, nothing sent past this machine.
 *
 * An adapter supplies only what is its client's own, as a `CaptureClient`:
 * where the client comes from, its configuration, command line and environment
 * names, how it reads its MCP tools out of a request, and its rename rule.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  Adapter,
  AdapterContext,
  AdapterName,
  AdapterRunResult,
  AdapterTarget,
  TargetSpec,
  ToolRename,
  ToolRenameMap,
} from '../types.js';
import { excerpt, nodeExec } from '../util/exec.js';
import { captureEnvironment, type TargetHeader, targetHeaders } from './capture-environment.js';
import type { CapturedTools } from './captured-tools.js';
import { type ClientSource, notStartedDetail } from './client-source.js';
import {
  type InterceptOutcome,
  type InterceptReply,
  type InterceptRequest,
  interceptModelRequest,
} from './model-intercept.js';

/** The key every adapter configures the server under test as. A client that namespaces tool names puts it in each. */
export const SERVER_KEY = 'target';

/** A rename model's verdict on a tool that lost its rendered name to `holder`, where `client` keeps one by list order. */
export function shadowedTool(options: {
  client: string;
  holder: string;
  keeps: 'first' | 'last';
  rendered: string;
}): ToolRename {
  const { client, holder, keeps, rendered } = options;
  return {
    kind: 'dropped',
    reason: `${JSON.stringify(holder)}, listed ${keeps === 'first' ? 'before' : 'after'} it, also renders as ${JSON.stringify(rendered)}, and ${client} keeps only the ${keeps}`,
  };
}

/** What an adapter configures its client from. */
export interface CaptureSetup {
  /** The HTTP target's headers, for the client to expand from the environment. Empty for a stdio target. */
  headers: readonly TargetHeader[];
  /** The client's throwaway `HOME`: write its configuration here. */
  home: string;
  /** The model intercept, such as `http://127.0.0.1:49152`: the provider base URL, without a path. */
  origin: string;
  /** The server under test. A stdio target is the launcher's command line, and carries no environment. */
  target: AdapterTarget;
  /** The run's `--timeout`, which any startup limit of the client's own has to follow. */
  timeoutMs: number;
}

/** The client's own part of its launch. */
export interface CaptureLaunch {
  args: string[];
  /** Added to the base environment, whose names (`PATH`, the home and temp directories, the proxy fence, header values) win. */
  env?: Record<string, string>;
}

/** One capture-only client: everything about it that the shared flow does not know. */
export interface CaptureClient {
  /**
   * Wording for a capture that carried no MCP tools, where the default does not
   * fit the client. A client that prints why it left the server out is quoted
   * from its stderr, which arrives with header values already redacted.
   */
  emptyCapture?: string | ((stderr: string) => string);
  /**
   * The client's own words for a server it could not connect to, found in the
   * stderr it left when it exited before any model request; null when that is
   * not why it exited. The exit is then a `handshake-failure`, not `adapter-broken`.
   */
  handshakeFailure?: (stderr: string) => string | null;
  /** Write the client's configuration and return its command line. Runs once the intercept listens. */
  launch: (setup: CaptureSetup) => CaptureLaunch | Promise<CaptureLaunch>;
  name: AdapterName;
  /** Read the server's tools out of the captured request body. */
  read: (body: unknown) => CapturedTools;
  /** The answer to each model request; omitted, every one is refused with a 401. */
  reply?: (request: InterceptRequest) => InterceptReply;
  source: ClientSource;
  /** Which targets the client can be pointed at; omitted, both transports. */
  supports?: Adapter['supports'];
  toolRenames?: (groundTruthNames: readonly string[]) => ToolRenameMap;
}

/** What an adapter's outcome adds to its name, version, and duration. */
type Finished = Omit<AdapterRunResult, 'adapter' | 'durationMs' | 'resolvedVersion'>;

/** Refuse a model request the way a provider refuses a bad key, so the client stops there. */
export const REFUSED_REPLY: InterceptReply = {
  body: JSON.stringify({
    error: { message: 'mcp-crosscheck capture complete', type: 'auth_error' },
  }),
  status: 401,
};

function failed(status: AdapterRunResult['status'], statusDetail: string): Finished {
  return { canary: null, status, statusDetail, surface: null };
}

/** The result of a client that never ran against the server. */
function neverStarted(statusDetail: string): Finished {
  return { ...failed('adapter-broken', statusDetail), neverStarted: true };
}

/** The result of a client that exited before any tools-bearing request. */
function exitedResult(
  client: CaptureClient,
  outcome: Extract<InterceptOutcome, { kind: 'exited' }>,
  missing: string,
  redact: (text: string) => string,
): Finished {
  const { exit, stderrTail, stdoutTail } = outcome;
  const { name } = client;
  if (exit.spawnErrorCode !== undefined) {
    const code = exit.spawnErrorCode;
    return neverStarted(notStartedDetail({ code, missing, name, redact, text: stderrTail }));
  }
  const refusal = client.handshakeFailure?.(stderrTail) ?? null;
  if (refusal !== null) {
    return failed(
      'handshake-failure',
      `${name} exited because it could not connect to the server — ${excerpt(redact(refusal))}`,
    );
  }
  // Some clients explain an early exit only on stdout, as Claude Code does.
  const printed = excerpt(redact(stderrTail.trim() === '' ? stdoutTail : stderrTail));
  const ending = exit.signal === null ? `exit code ${exit.code}` : `ended by ${exit.signal}`;
  return failed(
    'adapter-broken',
    `${name} exited before issuing a tools-bearing model request — ${printed === '' ? ending : printed}`,
  );
}

function emptyCaptureDetail({ emptyCapture, name }: CaptureClient, stderr: string): string {
  if (typeof emptyCapture === 'function') return emptyCapture(stderr);
  return (
    emptyCapture ??
    `model request captured but it carried no MCP tools — the server may have failed to start under ${name}`
  );
}

/** The result of a captured request. */
function capturedResult(
  client: CaptureClient,
  outcome: Extract<InterceptOutcome, { kind: 'captured' }>,
  redact: (text: string) => string,
): Finished {
  const { name } = client;
  const { tools, unreadable } = client.read(outcome.body);
  if (unreadable.length > 0) {
    return failed(
      'capture-failure',
      `model request captured but ${unreadable.length} MCP tool ${unreadable.length === 1 ? 'entry' : 'entries'} in it could not be read: ${unreadable.join(', ')}`,
    );
  }
  return {
    canary: { attempted: false, detail: `${name} adapter is capture-only`, ok: null },
    ...(tools.length === 0
      ? { emptyCapture: { detail: emptyCaptureDetail(client, redact(outcome.stderrTail)) } }
      : {}),
    status: 'ok',
    statusDetail: null,
    surface: { tools },
  };
}

async function runCapture(
  client: CaptureClient,
  artifact: string,
  ctx: AdapterContext,
): Promise<AdapterRunResult> {
  const startedAt = Date.now();
  const { redact, target, timeoutMs } = ctx;
  const { name } = client;
  const exec = ctx.exec ?? nodeExec;
  const home = await mkdtemp(join(ctx.workDir, `${name}-home-`));
  const resolution = await client.source({ ctx, exec, home, name });
  const finish = (finished: Finished): AdapterRunResult => ({
    adapter: name,
    durationMs: Date.now() - startedAt,
    resolvedVersion:
      resolution.kind === 'resolved' ? resolution.client.version : resolution.version,
    ...finished,
  });

  if (resolution.kind === 'unavailable') return finish(neverStarted(resolution.detail));
  const resolved = resolution.client;
  const path = process.env.PATH;
  if (path === undefined || path === '') {
    return finish(neverStarted(`PATH is required to launch ${name}`));
  }

  // A short name: some platforms cap a Unix socket's whole path at 104 bytes, and a client may put one here.
  const tmpDir = await mkdtemp(join(ctx.workDir, 't-'));
  const outcome = await interceptModelRequest({
    launch: async (origin) => {
      const { args, env } = await client.launch({
        headers: targetHeaders(target),
        home,
        origin,
        target,
        timeoutMs,
      });
      ctx.log(`${name}: running ${resolved.version ?? 'unknown version'}, intercept at ${origin}`);
      return exec.spawn(resolved.command, [...resolved.args, ...args], {
        cwd: ctx.workDir,
        // The base comes last, so nothing an adapter or its source adds can open the fence.
        env: {
          ...resolved.env,
          ...env,
          ...captureEnvironment({ caller: process.env, home, origin, path, target, tmpDir }),
        },
        inheritEnv: false,
        signal: ctx.signal,
      });
    },
    reply: client.reply ?? (() => REFUSED_REPLY),
    timeoutMs,
  });

  if (outcome.kind === 'exited') {
    return finish(exitedResult(client, outcome, resolved.missing, redact));
  }
  if (outcome.kind === 'timeout') {
    return finish(
      failed('handshake-failure', `no tools-bearing model request captured within ${timeoutMs}ms`),
    );
  }
  if (ctx.artifactsDir !== null) {
    await writeFile(join(ctx.artifactsDir, artifact), JSON.stringify(outcome.body, null, 2));
  }
  return finish(capturedResult(client, outcome, redact));
}

/** Build the opt-in adapter that runs `client` through the shared capture flow. */
export function captureAdapter(client: CaptureClient): Adapter {
  const artifact = `${client.name}.request.json`;
  return {
    artifact,
    name: client.name,
    optIn: true,
    run: (ctx) => runCapture(client, artifact, ctx),
    supports: client.supports ?? ((_target: TargetSpec) => true),
    ...(client.toolRenames === undefined ? {} : { toolRenames: client.toolRenames }),
  };
}
