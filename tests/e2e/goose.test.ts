/**
 * @file tests/e2e/goose.test.ts
 * goose lane. The orchestration block runs `runCrosscheck` against the fixture
 * server with a fake installed `goose` posting to the adapter's real intercept,
 * in the default suite. The gated block runs the installed Goose against the
 * fixture server, on CROSSCHECK_E2E_GOOSE=1. Run:
 * `CROSSCHECK_E2E_GOOSE=1 bun test tests/e2e/goose.test.ts`.
 */

import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CrosscheckOptions, runCrosscheck } from '../../src/run.js';
import type { RunReport, TargetSpec } from '../../src/types.js';
import type { Exec } from '../../src/util/exec.js';
import { loadFixture } from '../helpers/captured-fixtures.js';
import { fakeCaptureClient, jsonPost } from '../helpers/fake-clients.js';
import { installedExec } from '../helpers/fake-exec.js';
import {
  canonicalEnvNames,
  FIXTURE_ARGS,
  FIXTURE_SERVER,
  FIXTURE_TARGET,
  fixtureAdvertising,
  launchProbes,
  minimal,
  REPO_ROOT,
  runCli,
  startHttpFixture,
  TIMEOUT_MS,
} from './harness.js';

const GOOSE_LANE = process.env.CROSSCHECK_E2E_GOOSE === '1';
const START_LIMIT =
  'goose gives a server 10 s to answer its first request, whatever --timeout says';
/** The one divergence Goose 1.64.0 renders the fixture with. */
const FIXTURE_FINDINGS = [['property-retyped', 'typed_edges.nullable_note', 'fail']];

/** Goose's entry for a minimal tool it sends as `name`. */
const entry = (name: string) => ({
  function: { name, parameters: { type: 'object' } },
  type: 'function',
});
/** What Goose always sends, whatever the server: its own built-in tools. */
const BUILT_INS = ['apps__list_apps', 'shell'].map(entry);

/** An installed goose 1.64.0 that prints `stderr`, then sends one request with `body`. */
function installedGoose(body: unknown, stderr = ''): Exec {
  const fake = fakeCaptureClient(
    (_args, { env }) => ({ config: '', origin: env?.OPENAI_HOST ?? '' }),
    (origin) => [[`${origin}/v1/chat/completions`, jsonPost(body)]],
  );
  return installedExec(
    (command, args, options) => ({
      ...fake.spawn(command, args, options),
      stderrTail: () => stderr,
    }),
    { stdout: ' 1.64.0\n' },
  );
}

function runGoose(
  target: TargetSpec,
  exec: Exec,
  options: Partial<CrosscheckOptions> = {},
): Promise<RunReport> {
  return runCrosscheck({ adapters: ['goose'], exec, target, timeoutMs: TIMEOUT_MS, ...options });
}

if (!GOOSE_LANE) console.error('[e2e] goose lane skipped — set CROSSCHECK_E2E_GOOSE=1');

describe('goose orchestration', () => {
  test('a capture with no server tools passes against a server that advertises none', async () => {
    const report = await runGoose(fixtureAdvertising([]), installedGoose({ tools: BUILT_INS }));
    const [goose] = report.adapters;
    expect([report.pass, goose?.status, goose?.statusDetail, goose?.toolCount]).toEqual([
      true,
      'ok',
      null,
      0,
    ]);
    expect(goose?.findings).toEqual([]);
  });

  test("a server goose left out is one handshake-failure, with goose's reason and its start limit", async () => {
    const report = await runGoose(
      fixtureAdvertising([minimal('echo')]),
      installedGoose(
        { tools: BUILT_INS },
        "  ⚠ Failed to start extension 'target' (MCP stdio handshake failed (uncorrelated error response: expected id 1, error response carried 0), stderr = ), continuing without it\n",
      ),
    );
    const [goose] = report.adapters;
    expect([report.pass, goose?.status, goose?.toolCount]).toEqual([
      false,
      'handshake-failure',
      null,
    ]);
    expect(goose?.findings.map((finding) => [finding.rule, finding.detail])).toEqual([
      [
        'handshake-failure',
        `client could not complete the MCP handshake — goose could not start the server and went on without it — MCP stdio handshake failed (uncorrelated error response: expected id 1, error response carried 0), stderr =; ${START_LIMIT}`,
      ],
    ]);
  });

  test('hashed names are matched to their own tools; the loser of a collision is tool-missing', async () => {
    const advertised = ['db.query', 'db/query', 'a.b', 'a_b_87079f80', 'plain'].map(minimal);
    // The names Goose 1.64.0 sends for this list.
    const sent = ['db_query_f1c91d1a', 'db_query_a3ec08c5', 'a_b_87079f80', 'plain'];
    const report = await runGoose(
      fixtureAdvertising(advertised),
      installedGoose({ tools: [...BUILT_INS, ...sent.map((name) => entry(`target__${name}`))] }),
    );
    const [goose] = report.adapters;
    expect([goose?.status, goose?.toolCount]).toEqual(['ok', 4]);
    expect(goose?.findings.map((finding) => [finding.rule, finding.path, finding.detail])).toEqual([
      [
        'tool-renamed',
        'db.query',
        'tool name was hashed in rendering — the client renders it as "db_query_f1c91d1a"',
      ],
      [
        'tool-renamed',
        'db/query',
        'tool name was hashed in rendering — the client renders it as "db_query_a3ec08c5"',
      ],
      [
        'tool-renamed',
        'a.b',
        'tool name was hashed in rendering — the client renders it as "a_b_87079f80"',
      ],
      [
        'tool-missing',
        'a_b_87079f80',
        'tool is missing from the rendered surface — the client drops it: "a.b", listed before it, also renders as "a_b_87079f80", and Goose keeps only the first',
      ],
    ]);
  });

  test('a goose baseline entry round-trips', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'crosscheck-goose-baseline-'));
    const baselinePath = join(dir, 'baseline.json');
    const run = (options: Partial<CrosscheckOptions>) =>
      runGoose(FIXTURE_TARGET, installedGoose(loadFixture('goose-request.json')), options);
    try {
      expect((await run({})).failCount).toBe(1);
      await run({ baselinePath, updateBaseline: true });
      expect(JSON.parse(await readFile(baselinePath, 'utf8')).entries).toEqual([
        {
          adapter: 'goose',
          evidence: { from: 'null|string', kind: 'property-retyped', to: 'string' },
          path: 'typed_edges.nullable_note',
          rule: 'property-retyped',
        },
      ]);
      const report = await run({ baselinePath });
      expect([report.pass, report.acknowledgedCount, report.staleCount]).toEqual([true, 1, 0]);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});

describe.skipIf(!GOOSE_LANE)('goose lane', () => {
  async function crosscheck(...args: string[]) {
    const result = await runCli(['--adapters', 'goose', '--json', ...args], 540_000);
    const report = JSON.parse(result.stdout) as RunReport;
    return { goose: report.adapters[0], report, result };
  }

  test('captures the converted tool surface of the installed goose', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'crosscheck-goose-version-'));
    try {
      // Goose writes a log even to print its version.
      const version = Bun.spawnSync(['goose', '--version'], {
        env: { ...process.env, GOOSE_PATH_ROOT: dir },
      })
        .stdout.toString()
        .trim();
      console.error(`[e2e] goose lane exercised Goose ${version}`);
      const { goose } = await crosscheck(...FIXTURE_ARGS);
      expect([goose?.adapter, goose?.resolvedVersion, goose?.status, goose?.toolCount]).toEqual([
        'goose',
        version,
        'ok',
        6,
      ]);
      expect(goose?.canary).toEqual({
        attempted: false,
        detail: 'goose adapter is capture-only',
        ok: null,
      });
      expect(goose?.findings.map(({ path, rule, severity }) => [rule, path, severity])).toEqual(
        FIXTURE_FINDINGS,
      );
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  }, 600_000);

  test('starts the target exactly as ground truth does, with every --env name intact', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'crosscheck-goose-probe-'));
    const probePath = join(dir, 'probe.jsonl');
    const passed = { 'A B': '1', 'MY.VAR': '1', MCP_FIXTURE_PROBE_PATH: probePath, 'Q"X': '1' };
    try {
      const { goose } = await crosscheck(
        ...Object.entries(passed).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
        ...FIXTURE_ARGS,
      );
      expect([goose?.status, goose?.toolCount]).toEqual(['ok', 6]);
      const probes = await launchProbes(probePath);
      // Ground truth first, then each start under Goose.
      expect(probes.length).toBeGreaterThanOrEqual(2);
      for (const probe of probes) {
        expect(probe).toEqual({
          argv: [],
          cwd: REPO_ROOT,
          envNames: canonicalEnvNames(passed),
          home: process.env.HOME ?? null,
        });
      }
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  }, 600_000);

  test('captures a protected streamable-http target, its URL and header values unexpanded', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'crosscheck-goose-http-'));
    const secret = 'goose-http-$HOME-dummy';
    const fixture = await startHttpFixture({
      MCP_REQUIRED_HEADER_NAME: 'X-Fixture-Auth',
      MCP_REQUIRED_HEADER_VALUE: secret,
    });
    try {
      const { goose, result } = await crosscheck(
        '--header',
        `X-Fixture-Auth: ${secret}`,
        '--artifacts',
        dir,
        '--http',
        `${fixture.url}?q=$MCP_CROSSCHECK_TARGET_HEADER_0`,
      );
      expect([goose?.status, goose?.statusDetail, goose?.toolCount]).toEqual(['ok', null, 6]);
      expect(goose?.findings.map(({ path, rule, severity }) => [rule, path, severity])).toEqual(
        FIXTURE_FINDINGS,
      );
      expect(result.stdout + result.stderr).not.toContain(secret);
      for (const file of ['report.json', 'goose.request.json']) {
        expect(await readFile(join(dir, file), 'utf8')).not.toContain(secret);
      }
    } finally {
      fixture.stop();
      await rm(dir, { force: true, recursive: true });
    }
  }, 600_000);

  test('a server that advertises no tools passes', async () => {
    const { goose, report, result } = await crosscheck(
      '--env',
      'MCP_FIXTURE_TOOLS=[]',
      ...FIXTURE_ARGS,
    );
    expect([result.code, report.pass, goose?.status, goose?.toolCount, goose?.findings]).toEqual([
      0,
      true,
      'ok',
      0,
      [],
    ]);
  }, 600_000);

  test('a server that dies under goose is a handshake-failure with the reason goose printed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'crosscheck-goose-dead-'));
    const server = join(dir, 'once.ts');
    const marker = JSON.stringify(join(dir, 'served'));
    // Serves ground truth, then exits at once on every later start.
    await writeFile(
      server,
      `import { existsSync, writeFileSync } from 'node:fs';
if (existsSync(${marker})) {
  console.error('boom: no database');
  process.exit(3);
}
writeFileSync(${marker}, '');
await import(${JSON.stringify(FIXTURE_SERVER)});
`,
    );
    try {
      const { goose } = await crosscheck('--', process.execPath, server);
      expect(goose?.status).toBe('handshake-failure');
      expect(goose?.statusDetail).toStartWith(
        'goose could not start the server and went on without it — ',
      );
      expect(goose?.statusDetail).toContain('boom: no database');
      expect(goose?.statusDetail).toEndWith(START_LIMIT);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  }, 600_000);

  test('every name Goose rewrites or drops is matched by the rename model', async () => {
    const long = 'z'.repeat(64);
    const pastOneChunk = 'q'.repeat(1100);
    const names = [
      'db.query',
      'db/query',
      'db_query',
      'plain',
      'é.x',
      'a.b',
      'a_b_87079f80',
      'ta\u{E0041}g',
      'x'.repeat(56),
      `${long}A`,
      `${long}B`,
      pastOneChunk,
    ];
    const { goose } = await crosscheck(
      '--env',
      `MCP_FIXTURE_TOOLS=${JSON.stringify(names.map(minimal))}`,
      ...FIXTURE_ARGS,
    );
    // The collision's loser and the tagged name are dropped by the client itself.
    expect([goose?.status, goose?.toolCount]).toEqual(['ok', names.length - 2]);
    expect(goose?.findings.map((finding) => [finding.rule, finding.path])).toEqual([
      ['tool-renamed', 'db.query'],
      ['tool-renamed', 'db/query'],
      ['tool-renamed', 'é.x'],
      ['tool-renamed', 'a.b'],
      ['tool-missing', 'a_b_87079f80'],
      ['tool-missing', 'ta\u{E0041}g'],
      ['tool-renamed', `${long}A`],
      ['tool-renamed', `${long}B`],
      ['tool-renamed', pastOneChunk],
    ]);
  }, 600_000);
});
