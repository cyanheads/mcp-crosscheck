#!/usr/bin/env node
/**
 * @file src/cli.ts
 * CLI entry: argument parsing, progress on stderr, report on stdout.
 * Exit codes: 0 = pass, 1 = failures (or fatal error), 2 = usage error, 3 = a
 * client never started and nothing else failed. A run interrupted by SIGINT,
 * SIGTERM, or SIGHUP cleans up, then ends by that signal.
 * With `--json`, every run writes exactly one JSON document to stdout.
 */
import { writeFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { join } from 'node:path';
import { type ParseArgsOptionsConfig, parseArgs } from 'node:util';

import {
  ADAPTER_NAMES,
  CAPTURE_ARTIFACTS,
  DEFAULT_ADAPTERS,
  isAdapterName,
  unknownAdapterMessage,
} from './adapters/index.js';
import { parseHttpHeaders } from './cli-args.js';
import { createRedactor } from './redact.js';
import { renderHumanReport, toJsonError, toJsonReport } from './report.js';
import {
  type CrosscheckOptions,
  CrosscheckUsageError,
  MAX_TIMEOUT_MS,
  runCrosscheck,
} from './run.js';
import type { AdapterName, CanarySpec, RunReport, TargetSpec } from './types.js';
import { VERSION } from './version.js';

/** Where the help's descriptions start, and the column they wrap before. */
const HELP_COLUMN = 23;
const HELP_WIDTH = 88;

/** `lead` and a comma-separated list of `items`, wrapped in the help's description column. */
function helpList(lead: string, items: readonly string[]): string {
  const lines = [lead];
  for (const [index, item] of items.entries()) {
    const word = `${item}${index === items.length - 1 ? '.' : ','}`;
    const line = `${lines.at(-1)} ${word}`;
    if (HELP_COLUMN + line.length <= HELP_WIDTH) lines[lines.length - 1] = line;
    else lines.push(word);
  }
  return lines.join(`\n${' '.repeat(HELP_COLUMN)}`);
}

const USAGE = `mcp-crosscheck v${VERSION}
Run real MCP clients against your built server and verify the tool surface
they actually render. No model inference or non-loopback provider traffic.

Usage:
  mcp-crosscheck [flags] -- <command> [args...]     stdio server under test
  mcp-crosscheck --http <url> [flags]               running streamable-http server

Flags:
  --adapters <a,b,c>   ${helpList('Adapters:', ADAPTER_NAMES)}
                       Default: ${DEFAULT_ADAPTERS.join(',')}. Agent CLI captures are opt-in and use
                       local intercepts without login or non-loopback API traffic.
  --canary '<tool>={json}'
                       Safe tool to round-trip through each adapter with exactly these
                       args (e.g. --canary 'echo_message={"message":"probe"}').
                       Verified against ground truth first. Never synthesized.
  --env <K=V>          Environment variable for the spawned server (repeatable; stdio only).
  --header <Name: value>
                       HTTP request header for the target (repeatable; HTTP only).
  --pin <name=version> Pin an adapter version (repeatable), e.g. --pin mcpo=0.0.20.
                       A client run as installed, such as claude-code, must match its pin.
  --mcpo-with <spec>   Extra uvx --with dependency constraint for mcpo (repeatable).
                       mcpo 0.0.20 and older also run with mcp<2 and fastapi<0.145;
                       an entry naming either package replaces that default.
  --artifacts <dir>    ${helpList('Save the report and raw captures:', ['report.json', 'ground-truth.json', ...CAPTURE_ARTIFACTS])}
  --timeout <seconds>  Per-stage timeout, 0.001 to ${MAX_TIMEOUT_MS / 1000}. Default: 120.
  --baseline <file>    Acknowledge matching reviewed rendering drift (read-only).
  --update-baseline    Replace selected successful adapter entries after the run.
  --json               One JSON document on stdout: the report, or an error document
                       when the run ends without one.
  -h, --help           This help.
  -V, --version        Print version.

Exit codes: 0 pass · 1 failures · 2 usage error · 3 a client never started (its runner
is missing, or its install failed) and nothing else failed.
Ctrl-C, SIGTERM, or a closed terminal (SIGHUP) stops the running client, removes
the run's scratch files, and ends with the signal's own status (130, 143, 129).
Another one more than a second later ends at once.`;

const OPTIONS = {
  adapters: { type: 'string' },
  artifacts: { type: 'string' },
  baseline: { type: 'string' },
  canary: { type: 'string' },
  env: { multiple: true, type: 'string' },
  help: { short: 'h', type: 'boolean' },
  header: { multiple: true, type: 'string' },
  http: { type: 'string' },
  json: { type: 'boolean' },
  'mcpo-with': { multiple: true, type: 'string' },
  pin: { multiple: true, type: 'string' },
  timeout: { type: 'string' },
  'update-baseline': { type: 'boolean' },
  version: { short: 'V', type: 'boolean' },
} as const satisfies ParseArgsOptionsConfig;

/**
 * Whether this run answers in JSON: a `--json` token, in any form, before the
 * `--` terminator. A raw scan decides rather than a parse, so a flag-parse
 * error still answers in JSON, even a string flag missing its value right
 * before `--json` — a lenient parse would read `--json` as that value, which
 * the strict parse never accepts. A `--json` after `--` belongs to the server command.
 */
function jsonRequested(args: string[]): boolean {
  const end = args.indexOf('--');
  return (end === -1 ? args : args.slice(0, end)).some(
    (arg) => arg === '--json' || arg.startsWith('--json='),
  );
}

/** Strict flag parse. An unknown flag, a missing value, or a value on a switch is a usage error. */
function parseFlags(args: string[]) {
  try {
    return parseArgs({ allowPositionals: true, args, options: OPTIONS });
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      typeof error.code === 'string' &&
      error.code.startsWith('ERR_PARSE_ARGS_')
    ) {
      throw new CrosscheckUsageError(error.message);
    }
    throw error;
  }
}

function parseCanary(raw: string): CanarySpec {
  const separator = raw.indexOf('=');
  if (separator <= 0) {
    throw new CrosscheckUsageError(`--canary must be '<tool>={json}', got: ${raw}`);
  }
  const tool = raw.slice(0, separator);
  const argsRaw = raw.slice(separator + 1);
  let args: unknown;
  try {
    args = JSON.parse(argsRaw);
  } catch {
    throw new CrosscheckUsageError(`--canary args are not valid JSON: ${argsRaw}`);
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new CrosscheckUsageError('--canary args must be a JSON object');
  }
  return { args: args as Record<string, unknown>, tool };
}

function parseKeyValue(raw: string, flag: string): [string, string] {
  const separator = raw.indexOf('=');
  if (separator <= 0) {
    throw new CrosscheckUsageError(`${flag} must be KEY=VALUE, got: ${raw}`);
  }
  return [raw.slice(0, separator), raw.slice(separator + 1)];
}

function parseAdapters(raw: string): AdapterName[] {
  const names = raw
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  if (names.length === 0) {
    throw new CrosscheckUsageError('--adapters was given but names no adapters');
  }
  return names.map((name) => {
    if (!isAdapterName(name)) {
      throw new CrosscheckUsageError(unknownAdapterMessage(name));
    }
    return name;
  });
}

/** `--timeout` seconds as timer milliseconds, within the range Node timers honor. */
function parseTimeoutMs(raw: string | undefined): number {
  if (raw === undefined) return 120_000;
  const milliseconds = Number(raw) * 1000;
  if (!(milliseconds >= 1 && milliseconds <= MAX_TIMEOUT_MS)) {
    throw new CrosscheckUsageError(
      `--timeout must be a number of seconds from 0.001 to ${MAX_TIMEOUT_MS / 1000} (about 24.8 days), got: ${raw}`,
    );
  }
  return Math.round(milliseconds);
}

/**
 * The signals that interrupt a run. SIGHUP is a closed terminal or a dropped
 * SSH session. `nohup` gives no reason to leave it alone: Node resets the
 * ignore it sets, so SIGHUP ends this process whether or not it is handled.
 */
const INTERRUPTS = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const;

/**
 * How long after the first interrupt signal another still counts as that one.
 * One Ctrl-C reaches a CLI started by `npx` twice: from the terminal, and from
 * npm, which forwards the signal it received too.
 */
const SAME_INTERRUPT_MS = 1_000;

/** Why an interrupted run ended. */
class RunInterrupted extends Error {
  readonly signal: NodeJS.Signals;
  constructor(signal: NodeJS.Signals) {
    super(`interrupted by ${signal}`);
    this.signal = signal;
  }
}

/** Progress goes to stderr, so stdout carries only the report. */
function log(line: string): void {
  console.error(`[crosscheck] ${line}`);
}

/**
 * Run the crosscheck, aborting it on the first interrupt signal, which rejects
 * with `RunInterrupted` once the run has cleaned up, even one already past its
 * last client. Clients run in process groups of their own, so a terminal's
 * Ctrl-C never reaches them directly. The handlers go `SAME_INTERRUPT_MS`
 * after the first signal, which leaves a later one its default: ending the
 * process at once.
 */
async function runInterruptibly(options: CrosscheckOptions): Promise<RunReport> {
  const controller = new AbortController();
  const release = () => {
    for (const signal of INTERRUPTS) process.off(signal, interrupt);
  };
  const interrupt = (signal: NodeJS.Signals) => {
    if (controller.signal.aborted) return;
    log(`${signal} received — stopping the run and cleaning up`);
    controller.abort(new RunInterrupted(signal));
    setTimeout(release, SAME_INTERRUPT_MS).unref();
  };
  for (const signal of INTERRUPTS) process.on(signal, interrupt);
  try {
    const report = await runCrosscheck({ ...options, signal: controller.signal });
    controller.signal.throwIfAborted();
    return report;
  } finally {
    // An interrupted run's stay until `endProcess`, so a repeat can't cut its report short.
    if (!controller.signal.aborted) release();
  }
}

/**
 * End the process by an exit code, or by the signal that interrupted the run,
 * once stdout and stderr have drained. Waiting for the event loop to empty
 * instead could take forever: a process that a stdio target leaves behind holds
 * ground truth's pipes open for as long as it lives. The signal is raised again
 * because a shell loop stops on a command that died of Ctrl-C, but carries on
 * past one that merely exited 130. Windows has no such end (raising a signal
 * there is an unconditional kill), so the code stands.
 */
async function endProcess(end: number | NodeJS.Signals): Promise<void> {
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) => new Promise<void>((resolve) => stream.write('', () => resolve())),
    ),
  );
  if (typeof end === 'number') process.exit(end);
  const code = 128 + constants.signals[end];
  if (process.platform === 'win32') process.exit(code);
  // The code stands in until the signal is delivered.
  process.exitCode = code;
  process.removeAllListeners(end);
  process.kill(process.pid, end);
}

/** A finished run's exit code. 3 needs every failure to be a client that never started, and `tools/list` read to its end. */
function reportExitCode({ groundTruth, pass, summary }: RunReport): number {
  if (pass) return 0;
  return summary.serverFailCount === 0 && groundTruth.truncation === null ? 3 : 1;
}

/** Run the CLI. Resolves with its exit code, or with the signal that interrupted the run. */
async function main(args: string[]): Promise<number | NodeJS.Signals> {
  const json = jsonRequested(args);
  let redact = (text: string) => text;
  try {
    const { positionals, values } = parseFlags(args);

    if (values.help === true) {
      console.log(USAGE);
      return 0;
    }
    if (values.version === true) {
      console.log(VERSION);
      return 0;
    }

    let headers: Record<string, string>;
    try {
      headers = parseHttpHeaders(values.header ?? []);
    } catch (error) {
      throw new CrosscheckUsageError(error instanceof Error ? error.message : String(error));
    }
    redact = createRedactor(Object.values(headers));

    if (values['update-baseline'] === true && values.baseline === undefined) {
      throw new CrosscheckUsageError('--update-baseline requires --baseline <file>');
    }

    let target: TargetSpec;
    if (values.http !== undefined) {
      if (positionals.length > 0) {
        throw new CrosscheckUsageError('--http and a stdio command are mutually exclusive');
      }
      if (values.env !== undefined) {
        throw new CrosscheckUsageError('--env is supported only with a stdio target');
      }
      target = { headers, kind: 'http', url: values.http };
    } else {
      if (values.header !== undefined) {
        throw new CrosscheckUsageError('--header is supported only with --http');
      }
      const [command, ...commandArgs] = positionals;
      if (command === undefined) {
        throw new CrosscheckUsageError(
          'no target — pass a stdio command after `--`, or --http <url> (see --help)',
        );
      }
      const env = Object.fromEntries(
        (values.env ?? []).map((entry) => parseKeyValue(entry, '--env')),
      );
      target = { args: commandArgs, command, env, kind: 'stdio' };
    }

    // A blank version is rejected by runCrosscheck, which serves the library too.
    const pins: Partial<Record<AdapterName, string>> = {};
    for (const entry of values.pin ?? []) {
      const [name, version] = parseKeyValue(entry, '--pin');
      if (!isAdapterName(name)) {
        throw new CrosscheckUsageError(`--pin names unknown adapter "${name}"`);
      }
      if (Object.hasOwn(pins, name)) {
        throw new CrosscheckUsageError(`--pin names adapter "${name}" more than once`);
      }
      pins[name] = version;
    }

    const timeoutMs = parseTimeoutMs(values.timeout);
    const report = await runInterruptibly({
      adapters: values.adapters === undefined ? DEFAULT_ADAPTERS : parseAdapters(values.adapters),
      artifactsDir: values.artifacts ?? null,
      baselinePath: values.baseline ?? null,
      canary: values.canary === undefined ? null : parseCanary(values.canary),
      log,
      mcpoWith: values['mcpo-with'] ?? [],
      pins,
      target,
      timeoutMs,
      updateBaseline: values['update-baseline'] === true,
    });

    if (values.artifacts !== undefined) {
      await writeFile(join(values.artifacts, 'report.json'), toJsonReport(report));
    }
    console.log(json ? toJsonReport(report) : renderHumanReport(report));
    return reportExitCode(report);
  } catch (error) {
    const usage = error instanceof CrosscheckUsageError;
    const message = redact(error instanceof Error ? error.message : String(error));
    console.error(`mcp-crosscheck: ${message}`);
    if (json) console.log(toJsonError(usage ? 'usage' : 'runtime', message));
    if (error instanceof RunInterrupted) return error.signal;
    return usage ? 2 : 1;
  }
}

// A reader that goes away, such as `| head` or a `tee` ended by the same Ctrl-C, must not crash a run before it cleans up.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
await endProcess(await main(process.argv.slice(2)));
