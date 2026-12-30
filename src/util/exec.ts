/**
 * @file src/util/exec.ts
 * Process helpers: bounded one-shot execution with output capture, and managed
 * long-running children. Both spawn detached process groups on POSIX so that
 * package-runner wrappers (npx, uvx) and their children die together: on a
 * timeout, abort, or kill while the leader runs, and the moment the leader exits, when
 * anything it left in the group is an orphan. Output is decoded as UTF-8 across
 * pipe chunks, and no call waits on a pipe past `PIPE_DRAIN_GRACE_MS` after
 * its child exits, whoever still holds it. A command that never starts ends
 * with `spawnErrorCode` whether the OS refusal is thrown by `spawn` or emitted
 * as `error`.
 *
 * The `Exec` interface is the injection seam for all of it: adapters resolve
 * `ctx.exec ?? nodeExec`, so tests substitute fakes and never spawn processes.
 */
import {
  type ChildProcess,
  type SpawnOptions as NodeSpawnOptions,
  spawn,
} from 'node:child_process';
import { win32 as win32Path } from 'node:path';

import { certificateSettings } from './certificates.js';

/**
 * Cap captured output so a runaway child cannot exhaust memory. Counts UTF-16
 * code units (`string.length`), not bytes. Each read is kept whole while the
 * capture is under the cap, so a capture can pass it by up to one read.
 */
const MAX_CAPTURE_CODE_UNITS = 2 * 1024 * 1024;
/** Keep this many UTF-16 code units of recent output for error reporting on managed children. */
const TAIL_CODE_UNITS = 64 * 1024;
/**
 * How long a child's pipes may stay open after it exits. A descendant beyond
 * teardown's reach (one that left the process group on POSIX, or any
 * descendant on Windows once the leader is gone) can hold them indefinitely;
 * past this grace they are cut and the call returns without them.
 */
const PIPE_DRAIN_GRACE_MS = 1_000;

/**
 * How a child ended. A command that never started has a null `code` and
 * `signal` and carries `spawnErrorCode`.
 */
export interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /**
   * The command never started: the spawn error's code, such as `ENOENT` for a
   * command not on PATH or `E2BIG` for an argument list the OS refuses.
   */
  spawnErrorCode?: string;
}

export interface ExecResult extends ChildExit {
  /** Captured stderr, or the spawn error's text for a command that never started. */
  stderr: string;
  stdout: string;
  /**
   * Set when stdout reached the capture cap (`MAX_CAPTURE_CODE_UNITS`: 2 Mi
   * UTF-16 code units, not bytes) and a later read was discarded, so `stdout`
   * holds only the start of the output.
   */
  stdoutTruncated?: true;
  timedOut: boolean;
}

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** False starts the child with only `env`; omitted preserves inherited-environment behavior. */
  inheritEnv?: boolean;
  /** Kills the child's tree when it aborts. Already aborted, it throws its reason and starts nothing. */
  signal?: AbortSignal | undefined;
}

export interface ExecOptions extends SpawnOptions {
  timeoutMs: number;
}

interface SpawnCommand {
  args: string[];
  command: string;
}

type ChildSpawn = (command: string, args: string[], options: NodeSpawnOptions) => ChildProcess;

interface NodeExecDependencies {
  execPath: string;
  kill: typeof process.kill;
  platform: NodeJS.Platform;
  spawn: ChildSpawn;
}

const SYSTEM_DEPENDENCIES: NodeExecDependencies = {
  execPath: process.execPath,
  kill: process.kill,
  platform: process.platform,
  spawn,
};

/**
 * Node's own npm CLIs by bare command. On Windows a bare `npm` or `npx` reaches
 * only its `.cmd` shim, which `spawn` cannot launch without a shell.
 */
const WINDOWS_NPM_CLIS = new Map([
  ['npm', 'npm-cli.js'],
  ['npx', 'npx-cli.js'],
]);

/** Resolve Windows `npm` and `npx` to Node's npm CLIs without routing arbitrary commands through a shell. */
export function resolveSpawnCommand(
  command: string,
  args: string[],
  platform = process.platform,
  execPath = process.execPath,
): SpawnCommand {
  const cli = platform === 'win32' ? WINDOWS_NPM_CLIS.get(command) : undefined;
  if (cli === undefined) return { args, command };
  return {
    args: [win32Path.join(win32Path.dirname(execPath), 'node_modules', 'npm', 'bin', cli), ...args],
    command: execPath,
  };
}

/**
 * Kill a live child and its platform-native process tree. A child that has
 * already exited is left alone: on POSIX its exit already swept the group (see
 * `superviseExit`), and signalling the group ID again later could reach an
 * unrelated group that has since reused it.
 */
export function killTree(
  child: ChildProcess,
  overrides: Partial<Pick<NodeExecDependencies, 'kill' | 'platform' | 'spawn'>> = {},
): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const dependencies = { ...SYSTEM_DEPENDENCIES, ...overrides };
  if (dependencies.platform === 'win32') {
    try {
      const taskkill = dependencies.spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        detached: false,
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      });
      taskkill.on('error', () => {});
      taskkill.unref?.();
    } catch {
      /* best-effort teardown */
    }
    return;
  }
  try {
    dependencies.kill(-child.pid, 'SIGKILL');
    return;
  } catch {
    /* group may already be gone — fall through to direct kill */
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* already exited */
  }
}

/** Kill the child's tree if `signal` aborts before the returned release is called, at the child's end. */
function killOnAbort(
  child: ChildProcess,
  signal: AbortSignal | undefined,
  dependencies: NodeExecDependencies,
): () => void {
  const kill = () => killTree(child, dependencies);
  signal?.addEventListener('abort', kill, { once: true });
  return () => signal?.removeEventListener('abort', kill);
}

/** An OS refusal that `spawn` throws (`E2BIG`, `ENAMETOOLONG`) rather than emits as `error`. */
function isSyncSpawnFailure(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'syscall' in error && error.syscall === 'spawn';
}

/**
 * This process's environment, less what an outer `npx` was told to run, and
 * with its certificate paths absolute, since a child can start in another
 * directory. npm exports its `--package` and `-c` to the command it starts, and
 * an adapter's own `npx` would obey them instead of the release it is given.
 */
function inheritedEnvironment(): NodeJS.ProcessEnv {
  const { npm_config_call, npm_config_package, ...environment } = process.env;
  return { ...environment, ...certificateSettings(environment) };
}

/**
 * Start the child, detached into its own process group on POSIX. An OS refusal
 * that `spawn` throws is returned instead, for the caller to report as a
 * command that never started. Any other throw, such as an invalid argument,
 * is a caller bug and propagates.
 */
function spawnDetached(
  command: string,
  args: string[],
  opts: SpawnOptions,
  dependencies: NodeExecDependencies,
): ChildProcess | NodeJS.ErrnoException {
  const resolved = resolveSpawnCommand(command, args, dependencies.platform, dependencies.execPath);
  try {
    return dependencies.spawn(resolved.command, resolved.args, {
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      detached: dependencies.platform !== 'win32',
      env:
        opts.inheritEnv === false ? (opts.env ?? {}) : { ...inheritedEnvironment(), ...opts.env },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (isSyncSpawnFailure(error)) return error;
    throw error;
  }
}

/** The end of a command whose spawn failed, however the failure arrived. */
function notStarted(error: NodeJS.ErrnoException): ChildExit {
  return {
    code: null,
    signal: null,
    ...(error.code === undefined ? {} : { spawnErrorCode: error.code }),
  };
}

/**
 * Report a child's end exactly once: on `close`, when every holder of its pipes
 * is gone; on `error`, as a command that never started; or
 * `PIPE_DRAIN_GRACE_MS` after the leader exits, when a descendant beyond reach
 * still holds the pipes and they are cut instead. On POSIX the leader's exit
 * also SIGKILLs its process group, since anything it left there is an orphan.
 * The group ID stays reserved while any member lives, so this is the last
 * moment it is known to name only this child's descendants.
 */
function superviseExit(
  child: ChildProcess,
  dependencies: NodeExecDependencies,
  onEnd: (exit: ChildExit, error: NodeJS.ErrnoException | null) => void,
): void {
  let ended = false;
  let drain: ReturnType<typeof setTimeout> | undefined;
  const end = (exit: ChildExit, error: NodeJS.ErrnoException | null = null) => {
    if (ended) return;
    ended = true;
    clearTimeout(drain);
    onEnd(exit, error);
  };

  child.on('exit', (code, signal) => {
    if (dependencies.platform !== 'win32' && child.pid !== undefined) {
      try {
        dependencies.kill(-child.pid, 'SIGKILL');
      } catch {
        /* the leader left nothing behind in its group */
      }
    }
    // The immediate defers the cut past one poll phase, so a loop stalled for
    // the whole grace still reads the output and EOF already waiting on the pipes.
    drain = setTimeout(
      () =>
        setImmediate(() => {
          if (ended) return;
          child.stdout?.destroy();
          child.stderr?.destroy();
          end({ code, signal });
        }),
      PIPE_DRAIN_GRACE_MS,
    );
  });
  child.on('close', (code, signal) => end({ code, signal }));
  child.on('error', (error) => end(notStarted(error), error));
}

/** The last `TAIL_CODE_UNITS` of `text`, never opening on the second half of a surrogate pair. */
function keepTail(text: string): string {
  const kept = text.slice(-TAIL_CODE_UNITS);
  const first = kept.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? kept.slice(1) : kept;
}

function execCaptureWith(
  command: string,
  args: string[],
  opts: ExecOptions,
  dependencies: NodeExecDependencies,
): Promise<ExecResult> {
  const { signal } = opts;
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawnDetached(command, args, opts, dependencies);
    if (child instanceof Error) {
      resolve({ ...notStarted(child), stderr: String(child), stdout: '', timedOut: false });
      return;
    }
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let timedOut = false;

    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < MAX_CAPTURE_CODE_UNITS) stdout += chunk;
      else stdoutTruncated = true;
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < MAX_CAPTURE_CODE_UNITS) stderr += chunk;
    });

    // The budget bounds the command itself; once it exits, the drain grace bounds the rest.
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, dependencies);
    }, opts.timeoutMs);
    child.on('exit', () => clearTimeout(timer));
    const releaseSignal = killOnAbort(child, signal, dependencies);

    superviseExit(child, dependencies, (exit, error) => {
      clearTimeout(timer);
      releaseSignal();
      if (signal?.aborted === true) {
        reject(signal.reason);
        return;
      }
      resolve({
        ...exit,
        stderr: error === null ? stderr : String(error),
        stdout,
        ...(stdoutTruncated ? { stdoutTruncated } : {}),
        timedOut,
      });
    });
  });
}

function spawnManagedWith(
  command: string,
  args: string[],
  opts: SpawnOptions,
  dependencies: NodeExecDependencies,
): ManagedProcess {
  opts.signal?.throwIfAborted();
  const child = spawnDetached(command, args, opts, dependencies);
  if (child instanceof Error) {
    const text = String(child);
    return {
      exited: Promise.resolve(notStarted(child)),
      hasExited: () => true,
      kill: () => {},
      stderrTail: () => text,
      stdoutTail: () => '',
    };
  }
  let stdoutTail = '';
  let stderrTail = '';
  let ended = false;

  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    stdoutTail = keepTail(stdoutTail + chunk);
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderrTail = keepTail(stderrTail + chunk);
  });

  const releaseSignal = killOnAbort(child, opts.signal, dependencies);
  const exited = new Promise<ChildExit>((resolve) => {
    superviseExit(child, dependencies, (exit, error) => {
      ended = true;
      releaseSignal();
      if (error !== null) stderrTail = String(error);
      resolve(exit);
    });
  });

  return {
    exited,
    hasExited: () => ended,
    kill: () => killTree(child, dependencies),
    stderrTail: () => stderrTail,
    stdoutTail: () => stdoutTail,
  };
}

/** Build the real Exec seam or an isolated platform variant for process-level tests. */
export function createNodeExec(overrides: Partial<NodeExecDependencies> = {}): Exec {
  const dependencies = { ...SYSTEM_DEPENDENCIES, ...overrides };
  return {
    capture: (command, args, opts) => execCaptureWith(command, args, opts, dependencies),
    spawn: (command, args, opts) => spawnManagedWith(command, args, opts, dependencies),
  };
}

/**
 * Run a command to completion, capturing bounded stdout/stderr. The tree is
 * killed on timeout, and whatever the command leaves running in its group is
 * killed when it exits. An aborted `signal` kills the tree too, and the call
 * rejects with its reason once the command has ended.
 */
export function execCapture(
  command: string,
  args: string[],
  opts: ExecOptions,
): Promise<ExecResult> {
  return execCaptureWith(command, args, opts, SYSTEM_DEPENDENCIES);
}

export interface ManagedProcess {
  /**
   * Settles when the child's pipes close, or within `PIPE_DRAIN_GRACE_MS` of
   * its exit, one an aborted `signal` caused included. A command that never
   * started settles it with `spawnErrorCode`.
   */
  exited: Promise<ChildExit>;
  hasExited: () => boolean;
  kill: () => void;
  /** Recent stderr, or the spawn error's text for a command that never started. */
  stderrTail: () => string;
  stdoutTail: () => string;
}

/** Spawn a long-running child with rolling output tails and group teardown. */
export function spawnManaged(command: string, args: string[], opts: SpawnOptions): ManagedProcess {
  return spawnManagedWith(command, args, opts, SYSTEM_DEPENDENCIES);
}

/**
 * The seam every adapter runs its child processes through. Swapping it lets
 * failure-path classification be tested without breaking a real upstream; it is
 * not an abstraction layer, so it carries exactly the two calls `exec.ts` offers.
 */
export interface Exec {
  capture(command: string, args: string[], opts: ExecOptions): Promise<ExecResult>;
  spawn(command: string, args: string[], opts: SpawnOptions): ManagedProcess;
}

/** Real child processes — the default for every adapter run. */
export const nodeExec: Exec = createNodeExec();

const BOX_DRAWING_ONLY = /^[\s\u2500-\u257f]+$/u;
const ERROR_WORD = /\b(?:error|exception|traceback|cannot|failed)\b|\berr!/i;
/**
 * An error named by its class, as a runtime prints one: `KeyError: 'x'`,
 * `TypeError [ERR_X]: …`, or the bare name ending a line. A name that merely
 * contains the word, such as `at Socket.onError (…)` in a stack, is not one.
 */
const ERROR_CLASS = /\b[A-Z]\w*(?:Error|Exception)(?::|$| \[)/;
const WARNING_SHAPED = /\bwarn(?:ing)?\b/i;
/** A line whose message goes on below it: `ZodError: [`, `ConfigError: Invalid environment:`. */
const CONTINUES_BELOW = /[[{(:]$/;
const TRACEBACK_HEADER = /Traceback \(most recent call last\):$/;
/** The indentation before a line's own text, with the `|` and `+` rules Python draws an exception group with. */
const MARGIN = /^[\s|+]*/;

/**
 * Compress process output into a short single-line excerpt for findings and
 * status detail. Output past `maxLength` is cut to end at its last line that
 * states an error, or past it when its message goes on below and there is room.
 * In a Python traceback that is the first line after the frames, back at the
 * header's own margin, whatever the exception is called.
 */
export function excerpt(text: string, maxLength = 400): string {
  if (!Number.isSafeInteger(maxLength) || maxLength < 0) {
    throw new RangeError('maxLength must be a non-negative safe integer');
  }

  const lines: string[] = [];
  let offset = 0;
  let lastErrorEnd = -1;
  let lastErrorContinues = false;
  /** The margin of the traceback being read, or null outside one. */
  let traceback: number | null = null;
  for (const raw of text.split(/\r\n?|\n/u)) {
    const line = raw.trim().replace(/\s+/g, ' ');
    if (line === '' || BOX_DRAWING_ONLY.test(line)) continue;
    offset += line.length + (lines.length > 0 ? 1 : 0);
    lines.push(line);

    const margin = MARGIN.exec(raw)?.[0].length ?? 0;
    const closesTraceback = margin === traceback;
    if (traceback !== null && margin <= traceback) traceback = null;
    if (TRACEBACK_HEADER.test(line)) traceback = margin;

    const statesError =
      closesTraceback ||
      (!WARNING_SHAPED.test(line) && (ERROR_WORD.test(line) || ERROR_CLASS.test(line)));
    if (statesError) {
      lastErrorEnd = offset;
      lastErrorContinues = CONTINUES_BELOW.test(line);
    }
  }
  const flat = lines.join(' ');
  if (flat.length <= maxLength) return flat;
  if (lastErrorEnd === -1) return `${flat.slice(0, maxLength)}…`;
  if (maxLength === 0) return '…';
  const omittedAfter = lastErrorEnd < flat.length;
  const contentLength = omittedAfter ? maxLength - 1 : maxLength;
  const start = Math.max(0, lastErrorEnd - contentLength);
  const end = lastErrorContinues ? start + contentLength : lastErrorEnd;
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${omittedAfter ? '…' : ''}`;
}
