/**
 * @file tests/e2e/harness.ts
 * Shared constants and helpers for the end-to-end lanes, which run against the
 * bundled fixture server and are layered by cost. One file per lane:
 *
 *   1. hermetic core — `bun test tests/e2e/hermetic.test.ts`: the programmatic
 *      API over stdio and streamable-http
 *   2. CLI process   — `bun test tests/e2e/cli.test.ts`: the real CLI: help,
 *      version, usage exit codes
 *   3. inspector     — `tests/e2e/inspector.test.ts`, CROSSCHECK_E2E_NETWORK=1
 *      (npx resolves the client)
 *   4. mcpo          — `tests/e2e/mcpo.test.ts`, CROSSCHECK_E2E_NETWORK=1 and
 *      `uv` on PATH
 *   5. codex         — `tests/e2e/codex.test.ts`, CROSSCHECK_E2E_CODEX=1 (boots
 *      the full Codex binary)
 *   6. claude-code   — `tests/e2e/claude-code.test.ts`, CROSSCHECK_E2E_CLAUDE_CODE=1
 *      (installed Claude Code)
 *
 * Every other capture-only client's lane follows 5 and 6: `tests/e2e/<name>.test.ts`,
 * gated on CROSSCHECK_E2E_<NAME>=1.
 *
 * A bare `bun test` runs lanes 1 and 2 plus each client file's ungated
 * orchestration tests, which drive `runCrosscheck` through a fake `Exec`: no
 * network, no binaries beyond bun itself. The gated lanes resolve their clients
 * at latest, so they belong in a deliberate run rather than the default suite.
 *
 * Every client starts a stdio target through the crosscheck launcher, which runs
 * it the way ground truth does: in the caller's directory, with the SDK's default
 * environment plus `--env`. Adapter package runners still launch from a neutral
 * scratch cwd.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

import type { CanarySpec, RunReport, TargetSpec } from '../../src/types.js';
import { type ExecResult, execCapture, spawnManaged } from '../../src/util/exec.js';
import { getFreePort, waitForReady } from '../../src/util/net.js';

export const REPO_ROOT = join(import.meta.dir, '..', '..');
export const CLI = join(REPO_ROOT, 'src', 'cli.ts');
export const FIXTURE_SERVER = join(import.meta.dir, '..', 'fixture-server', 'server.ts');
/** Pinned so version resolution short-circuits instead of calling `npm view`. */
export const INSPECTOR_PIN = '2.1.0';
export const TIMEOUT_MS = 30_000;
export const NETWORK_LANES = process.env.CROSSCHECK_E2E_NETWORK === '1';

/** `repeat` is an integer: every adapter has to carry a non-string argument through unchanged. */
export const CANARY: CanarySpec = { args: { message: 'probe', repeat: 2 }, tool: 'echo_message' };
/** The same canary as the `--canary '<tool>={json}'` flag spells it. */
export const CANARY_FLAG = `${CANARY.tool}=${JSON.stringify(CANARY.args)}`;
/** The fixture's one tool with an `outputSchema`, on page 4 of 6 when the fixture pages one tool at a time. */
export const NESTED_CANARY: CanarySpec = {
  args: { config: { retries: 1 } },
  tool: 'nested_config',
};

/** The fixture as a stdio target, and as the tail of a CLI command line. */
export const FIXTURE_TARGET: Extract<TargetSpec, { kind: 'stdio' }> = {
  args: [FIXTURE_SERVER],
  command: process.execPath,
  env: {},
  kind: 'stdio',
};
export const FIXTURE_ARGS = ['--', process.execPath, FIXTURE_SERVER];

/** The fixture, advertising `tools` in place of its own. */
export function fixtureAdvertising(tools: unknown[]): TargetSpec {
  return { ...FIXTURE_TARGET, env: { MCP_FIXTURE_TOOLS: JSON.stringify(tools) } };
}

/** A minimal advertised tool. */
export const minimal = (name: string) => ({ inputSchema: { type: 'object' }, name });

/** The first adapter's findings, as `[rule, path]` pairs. */
export const rulesOf = (report: RunReport) =>
  report.adapters[0]?.findings.map(({ path, rule }) => [rule, path]);

export function runCli(
  args: string[],
  timeoutMs = 60_000,
  env: Record<string, string> = {},
): Promise<ExecResult> {
  return execCapture(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, env, timeoutMs });
}

/** Refuses every connection, so a run that gets past validation fails fast at ground truth. */
export const UNREACHABLE_URL = 'http://127.0.0.1:1/mcp';

/** Start the fixture over streamable HTTP with `env` and wait until it listens. The caller stops it. */
export async function startHttpFixture(
  env: Record<string, string> = {},
): Promise<{ stop: () => void; url: string }> {
  const port = await getFreePort();
  const proc = spawnManaged(process.execPath, [FIXTURE_SERVER], {
    env: { ...env, MCP_HTTP_PORT: String(port), MCP_TRANSPORT_TYPE: 'http' },
  });
  const failure = await waitForReady({
    failFast: () => (proc.hasExited() ? `fixture server exited — ${proc.stderrTail()}` : null),
    intervalMs: 50,
    probe: () => Promise.resolve(proc.stderrTail().includes('streamable-http on')),
    timeoutMs: TIMEOUT_MS,
  });
  if (failure !== null) {
    proc.kill();
    throw new Error(failure);
  }
  return { stop: () => proc.kill(), url: `http://127.0.0.1:${port}/mcp` };
}

/** One line a fixture started with `MCP_FIXTURE_PROBE_PATH` records per start. */
interface LaunchProbe {
  argv: string[];
  cwd: string;
  envNames: string[];
  home: string | null;
}

export async function launchProbes(path: string): Promise<LaunchProbe[]> {
  return (await readFile(path, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as LaunchProbe);
}

/** Ground truth's environment, by name: the SDK's default inherited set plus `--env`. */
export function canonicalEnvNames(passed: Record<string, string>, extra: string[] = []): string[] {
  return [
    ...new Set([...Object.keys(getDefaultEnvironment()), ...Object.keys(passed), ...extra]),
  ].sort();
}
