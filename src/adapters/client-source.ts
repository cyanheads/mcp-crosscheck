/**
 * @file src/adapters/client-source.ts
 * Where a capture-only client comes from, settled before it is launched: an npm
 * package at one exact release (`npxPackage`) or an executable already on PATH
 * (`installedExecutable`). Both run in the caller's environment, outside the
 * launch's fence, and answer with the command line that starts the client and
 * the version it is, or with why it cannot run.
 *
 * The prime and the launch name one spec, so the release reported is the release
 * that ran. A `--version` prime installs it into the caller's npm
 * cache, and the launch, which cannot reach a registry from behind the fence,
 * runs it offline from there.
 */
import type { AdapterContext, AdapterName } from '../types.js';
import { type Exec, type ExecResult, excerpt } from '../util/exec.js';
import { npmLatestVersion } from '../util/versions.js';

/** A version printed as a word of its own, a leading `v` or closing full stop left out: never part of a URL or a file name. */
const VERSION_PATTERN = /(?<=^v?|\sv?)\d+\.\d+\.\d+(?:[-+][\w.+-]*\w)?(?=\.?(?:\s|$))/;
const INSTALL_BUDGET_MS = 180_000;
const LOOKUP_BUDGET_MS = 30_000;
const NPX_MISSING = 'npx is not on PATH; it ships with npm, part of Node.js';

/** A client ready to launch: `command` with `args`, then the adapter's own arguments. */
export interface ResolvedClient {
  args: string[];
  command: string;
  /** What the launch needs beside the base environment. */
  env: Record<string, string>;
  /** Shown when `command` turns out not to be on PATH: what is missing, and what provides it. */
  missing: string;
  /** The release this is, or null when nothing named it. */
  version: string | null;
}

export type ClientResolution =
  | { client: ResolvedClient; kind: 'resolved' }
  | { detail: string; kind: 'unavailable'; version: string | null };

export interface SourceRequest {
  ctx: AdapterContext;
  exec: Exec;
  /** The client's throwaway `HOME`, which exists and is still empty. */
  home: string;
  name: AdapterName;
}

/** Finds the client one run exercises. */
export type ClientSource = (request: SourceRequest) => Promise<ClientResolution>;

/** A command that never started: a missing one is named with what provides it; anything else keeps the spawn error. */
export function notStartedDetail(options: {
  code: string;
  missing: string;
  name: AdapterName;
  redact: (text: string) => string;
  text: string;
}): string {
  const { code, missing, name, redact, text } = options;
  const printed = excerpt(redact(text));
  const shown = printed === '' ? `spawn failed with ${code}` : printed;
  return `${name} could not start — ${code === 'ENOENT' ? `${missing} (${shown})` : shown}`;
}

/** Why a command that ran gave no usable answer: its timeout, what it printed, or its exit code. */
function failureText(
  command: string,
  result: ExecResult,
  timeoutMs: number,
  redact: (text: string) => string,
): string {
  if (result.timedOut) return `${command} timed out after ${timeoutMs}ms`;
  const printed = excerpt(redact(result.stderr.trim() === '' ? result.stdout : result.stderr));
  return printed === ''
    ? `${command} exited with code ${result.code} and printed nothing`
    : printed;
}

/**
 * What `npm config get` printed for several `keys`, as `npm_config_*`
 * variables: a `key=value` line each, with `null` or `undefined` for one that
 * is unset.
 */
function printedSettings(keys: readonly string[], stdout: string): Record<string, string> {
  const settings: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const separator = line.indexOf('=');
    const key = line.slice(0, Math.max(separator, 0));
    const value = line.slice(separator + 1).trim();
    if (keys.includes(key) && !['', 'null', 'undefined'].includes(value)) {
      settings[`npm_config_${key}`] = value;
    }
  }
  return settings;
}

/**
 * The npm settings an offline launch needs from the caller's configuration,
 * read before `HOME` is replaced: where the cache is, and what npm looks a
 * cached package up by. One part is the registry's URL; a scope can have a
 * registry of its own. The other is whether a release-age limit is in force
 * (`before`, `min-release-age`): under one npm asks for a package's full
 * document instead of the abbreviated one, and caches the two apart.
 *
 * npm fails the whole lookup over a registry URL it would redact, one with
 * credentials or a GUID in it, but hands that URL to any script it runs. The
 * caller's npmrc itself stays out of the launch: npm passes a proxy named there
 * on to the client, which opens the fence.
 */
async function npmLaunchSettings(
  { ctx, exec }: SourceRequest,
  pkg: string,
): Promise<{ env: Record<string, string> } | { failure: string }> {
  const timeoutMs = Math.min(ctx.timeoutMs, LOOKUP_BUDGET_MS);
  const npm = (args: string[]) =>
    exec.capture('npm', args, { cwd: ctx.workDir, signal: ctx.signal, timeoutMs });
  const scope = pkg.startsWith('@') ? [`${pkg.slice(0, pkg.indexOf('/'))}:registry`] : [];
  const keys = ['cache', 'registry', 'before', 'min-release-age', ...scope];
  const result = await npm(['config', 'get', ...keys]);
  let env: Record<string, string> = {};
  if (result.code === 0) {
    env = printedSettings(keys, result.stdout);
  } else if (!result.timedOut && result.spawnErrorCode === undefined) {
    const others = await npm(['config', 'get', ...keys.filter((key) => key !== 'registry')]);
    const registry = await npm(['exec', '-c', 'node -p process.env.npm_config_registry']);
    if (others.code === 0 && registry.code === 0) {
      env = printedSettings(keys, `${others.stdout}\nregistry=${registry.stdout}`);
    }
  }
  return env.npm_config_cache === undefined
    ? { failure: failureText('npm config get', result, timeoutMs, ctx.redact) }
    : { env: { npm_config_offline: 'true', ...env } };
}

/**
 * An npm package run through npx: the pinned release, or the registry's latest,
 * installed by one `npx -y <package>@<version> --version` prime. `npm view`
 * names the latest release even when the caller's release-age limit rules it
 * out; an unpinned run then installs `@latest`, for which npx takes the newest
 * release within the limit.
 *
 * The prime really starts the client, because an install can succeed and leave
 * one that cannot start: npm 12 skips install scripts unless
 * `npm_config_allow_scripts` names the package.
 *
 * `primeEnv` adds names to the prime's inherited environment: an npm setting
 * like that one, or the state directory of a client that writes to it even to
 * print its version, inside the throwaway `HOME` it is handed. Never `HOME`
 * itself, through which npm finds the caller's cache and registry.
 */
export function npxPackage(
  pkg: string,
  options: { primeEnv?: (home: string) => Record<string, string> } = {},
): ClientSource {
  return async (request) => {
    const { ctx, exec, home, name } = request;
    const pin = ctx.pins[name];
    const timeoutMs = Math.min(ctx.timeoutMs, INSTALL_BUDGET_MS);
    const install = (spec: string) =>
      exec.capture('npx', ['-y', spec, '--version'], {
        cwd: ctx.workDir,
        ...(options.primeEnv === undefined ? {} : { env: options.primeEnv(home) }),
        signal: ctx.signal,
        timeoutMs,
      });

    let named = pin ?? (await npmLatestVersion(pkg, ctx.workDir, exec, ctx.signal));
    let spec = `${pkg}@${named ?? 'latest'}`;
    let prime = await install(spec);
    const ruledOut = prime.code !== 0 && /\bETARGET\b/.test(prime.stderr);
    if (ruledOut && pin === undefined && named !== null) {
      named = null;
      spec = `${pkg}@latest`;
      prime = await install(spec);
    }
    const version = named ?? prime.stdout.trim().match(VERSION_PATTERN)?.[0] ?? null;
    const unavailable = (detail: string) => ({ detail, kind: 'unavailable', version }) as const;

    if (prime.spawnErrorCode !== undefined) {
      const { spawnErrorCode: code, stderr: text } = prime;
      return unavailable(
        notStartedDetail({ code, missing: NPX_MISSING, name, redact: ctx.redact, text }),
      );
    }
    if (prime.timedOut || prime.code !== 0) {
      const command = `npx -y ${spec} --version`;
      return unavailable(
        `${name} could not be installed with ${command} — ${failureText(command, prime, timeoutMs, ctx.redact)}`,
      );
    }
    const settings = await npmLaunchSettings(request, pkg);
    if ('failure' in settings) {
      return unavailable(`could not read npm's cache and registry settings — ${settings.failure}`);
    }
    return {
      client: {
        args: ['-y', spec],
        command: 'npx',
        env: settings.env,
        missing: NPX_MISSING,
        version,
      },
      kind: 'resolved',
    };
  };
}

/**
 * An executable the caller has installed, at whatever version it reports. A pin
 * is an exact requirement rather than an install directive: another version is
 * unavailable. `missing` says what is not on PATH and what provides it.
 *
 * `versionEnv` adds names to the version check's inherited environment: the
 * state directory of a client that writes to it even to print its version,
 * inside the throwaway `HOME` it is handed.
 */
export function installedExecutable(
  command: string,
  missing: string,
  options: { versionEnv?: (home: string) => Record<string, string> } = {},
): ClientSource {
  return async ({ ctx, exec, home, name }) => {
    const timeoutMs = Math.min(ctx.timeoutMs, LOOKUP_BUDGET_MS);
    const result = await exec.capture(command, ['--version'], {
      cwd: ctx.workDir,
      ...(options.versionEnv === undefined ? {} : { env: options.versionEnv(home) }),
      signal: ctx.signal,
      timeoutMs,
    });
    const version = `${result.stdout}\n${result.stderr}`.match(VERSION_PATTERN)?.[0] ?? null;
    const unavailable = (detail: string) => ({ detail, kind: 'unavailable', version }) as const;

    if (result.spawnErrorCode !== undefined) {
      const { spawnErrorCode: code, stderr: text } = result;
      return unavailable(notStartedDetail({ code, missing, name, redact: ctx.redact, text }));
    }
    if (result.timedOut || result.code !== 0 || version === null) {
      return unavailable(
        `the installed ${command} did not report a version — ${failureText(`${command} --version`, result, timeoutMs, ctx.redact)}`,
      );
    }
    const pin = ctx.pins[name];
    if (pin !== undefined && pin !== version) {
      return unavailable(`the installed ${command} ${version} does not match requested pin ${pin}`);
    }
    return { client: { args: [], command, env: {}, missing, version }, kind: 'resolved' };
  };
}
