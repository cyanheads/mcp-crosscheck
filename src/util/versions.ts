/**
 * @file src/util/versions.ts
 * Registry lookups for an unpinned adapter's latest release. Latest floats by
 * design, so an unpinned run settles the release up front, spawns exactly that
 * one on every invocation, and reports it: a bare package name could run a
 * locally installed copy of another version instead. Lookups are bounded and
 * best-effort; null means unresolved, and the run spawns `@latest` and reports
 * no version. An aborted `signal` is no such failure: the lookup rejects with
 * its reason.
 */
import type { Exec, ExecResult } from './exec.js';

/**
 * Latest published version of an npm package, via `npm view`, which names it
 * even when the caller's release-age limit (`before`, `min-release-age`) rules
 * it out. `npx` then refuses that exact version; see `refusedByReleaseAge`.
 */
export async function npmLatestVersion(
  pkg: string,
  workDir: string,
  exec: Exec,
  signal?: AbortSignal,
): Promise<string | null> {
  const result = await exec.capture('npm', ['view', pkg, 'version'], {
    cwd: workDir,
    signal,
    timeoutMs: 15_000,
  });
  const match = result.stdout.trim().match(/\d+\.\d+\.\d+\S*/);
  return match?.[0] ?? null;
}

/** Whether npm failed because no published version fits the spec within the caller's release-age limit. */
export function refusedByReleaseAge(result: ExecResult): boolean {
  return result.code !== 0 && /\bETARGET\b/.test(result.stderr);
}

/**
 * The version npm itself takes for `<pkg>@latest`: the latest release, or the
 * newest one within the caller's release-age limit. `npm pack --dry-run` fetches
 * the tarball into npm's cache, where the `npx` that follows finds it, and
 * prints its file name, `<name>-<version>.tgz`.
 */
export async function npmLatestAllowedVersion(
  pkg: string,
  workDir: string,
  exec: Exec,
  signal?: AbortSignal,
): Promise<string | null> {
  const result = await exec.capture('npm', ['pack', `${pkg}@latest`, '--dry-run'], {
    cwd: workDir,
    signal,
    timeoutMs: 30_000,
  });
  return result.stdout.trim().match(/-(\d+\.\d+\.\d+\S*)\.tgz$/)?.[1] ?? null;
}

/**
 * The release of a Python package that an unpinned `uvx` runs, as the package
 * `uvx` installed for it says. That follows the caller's uv settings, the
 * package index and `exclude-newer` among them, and fetches a newer Python when
 * the one at hand is too old for the package, where `uv pip compile` finds no
 * release at all. The `uvx` that follows finds the install in uv's cache.
 */
export async function uvxLatestVersion(
  pkg: string,
  workDir: string,
  exec: Exec,
  signal?: AbortSignal,
): Promise<string | null> {
  const print = `from importlib.metadata import version; print(version("${pkg}"))`;
  const result = await exec.capture('uvx', ['--from', `${pkg}@latest`, 'python', '-c', print], {
    cwd: workDir,
    signal,
    timeoutMs: 60_000,
  });
  return result.stdout.trim().match(/^\d\S*$/)?.[0] ?? null;
}
