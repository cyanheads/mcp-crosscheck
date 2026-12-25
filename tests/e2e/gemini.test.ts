/**
 * @file tests/e2e/gemini.test.ts
 * Gemini CLI lane. The orchestration block runs `runCrosscheck` against the
 * fixture server with a fake `gemini` posting to the adapter's real intercept,
 * in the default suite. The gated block runs the real Gemini CLI through npx,
 * on CROSSCHECK_E2E_GEMINI=1. Run:
 * `CROSSCHECK_E2E_GEMINI=1 bun test tests/e2e/gemini.test.ts`.
 */

import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CrosscheckOptions, runCrosscheck } from '../../src/run.js';
import type { Finding, JsonSchema, RunReport, TargetSpec } from '../../src/types.js';
import { loadFixture } from '../helpers/captured-fixtures.js';
import { fakeCaptureClient, jsonPost } from '../helpers/fake-clients.js';
import { npxExec } from '../helpers/fake-exec.js';
import {
  canonicalEnvNames,
  FIXTURE_ARGS,
  FIXTURE_TARGET,
  fixtureAdvertising,
  launchProbes,
  REPO_ROOT,
  runCli,
  startHttpFixture,
  TIMEOUT_MS,
} from './harness.js';

const GEMINI_LANE = process.env.CROSSCHECK_E2E_GEMINI === '1';
const LANE_TIMEOUT_MS = 600_000;

/** An advertised tool. */
const tool = (name: string, inputSchema: JsonSchema = { type: 'object' }) => ({
  inputSchema,
  name,
});

/** The one finding Gemini CLI leaves on the bundled fixture. */
const NULLABLE_RETYPED: Finding = {
  detail: 'property explicit type changed from null|string to string',
  evidence: { from: 'null|string', kind: 'property-retyped', to: 'string' },
  path: 'typed_edges.nullable_note',
  rule: 'property-retyped',
  severity: 'fail',
};

/** Run the gemini adapter with a fake client that sends `body` as its model request. */
function runFake(
  target: TargetSpec,
  body: unknown,
  options: Partial<CrosscheckOptions> = {},
): Promise<RunReport> {
  const fake = fakeCaptureClient(
    (_args, opts) => ({ config: '', origin: opts.env?.GOOGLE_GEMINI_BASE_URL ?? '' }),
    (origin) => [[`${origin}/v1beta/models/pro:streamGenerateContent?alt=sse`, jsonPost(body)]],
  );
  return runCrosscheck({
    adapters: ['gemini'],
    exec: npxExec(fake.spawn),
    pins: { gemini: '0.74.1' },
    target,
    timeoutMs: TIMEOUT_MS,
    ...options,
  });
}

if (!GEMINI_LANE) console.error('[e2e] gemini lane skipped — set CROSSCHECK_E2E_GEMINI=1');

describe('gemini orchestration', () => {
  test('the frozen capture, compared with the fixture it was captured from, has the one finding', async () => {
    const report = await runFake(FIXTURE_TARGET, loadFixture('gemini-request.json'));
    const [gemini] = report.adapters;
    expect([gemini?.status, gemini?.toolCount, gemini?.canary]).toEqual([
      'ok',
      6,
      { attempted: false, detail: 'gemini adapter is capture-only', ok: null },
    ]);
    expect(gemini?.findings).toEqual([NULLABLE_RETYPED]);
  });

  test('a gemini baseline entry round-trips: once accepted, the finding no longer fails the run', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'crosscheck-gemini-baseline-'));
    const baselinePath = join(dir, 'baseline.json');
    const capture = loadFixture('gemini-request.json');
    try {
      await runFake(FIXTURE_TARGET, capture, { baselinePath, updateBaseline: true });
      expect(JSON.parse(await readFile(baselinePath, 'utf8')).entries).toEqual([
        {
          adapter: 'gemini',
          evidence: NULLABLE_RETYPED.evidence,
          path: NULLABLE_RETYPED.path,
          rule: NULLABLE_RETYPED.rule,
        },
      ]);
      const report = await runFake(FIXTURE_TARGET, capture, { baselinePath });
      expect([report.pass, report.acknowledgedCount, report.staleCount]).toEqual([true, 1, 0]);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  test('a wait_for_previous the server declares fails the run at its own path once Gemini CLI overwrites it', async () => {
    const declared = (type: string) => ({
      properties: {
        job: { type: 'string' },
        wait_for_previous: { description: `A ${type}.`, type },
      },
      type: 'object',
    });
    const report = await runFake(fixtureAdvertising([tool('queue', declared('string'))]), {
      tools: [
        {
          functionDeclarations: [
            { name: 'mcp_target_queue', parametersJsonSchema: declared('boolean') },
          ],
        },
      ],
    });
    const failing = report.adapters[0]?.findings.filter(({ severity }) => severity === 'fail');
    expect(failing?.map(({ path }) => path)).toEqual(['queue.wait_for_previous']);
    expect(report.pass).toBe(false);
  });

  test('a capture with only built-in tools fails the handshake unless the server advertises none', async () => {
    const builtIns = { tools: [{ functionDeclarations: [{ name: 'read_file' }] }] };
    const outcomes = [];
    for (const target of [FIXTURE_TARGET, fixtureAdvertising([])]) {
      const report = await runFake(target, builtIns);
      outcomes.push([report.adapters[0]?.status, report.pass]);
    }
    expect(outcomes).toEqual([
      ['handshake-failure', false],
      ['ok', true],
    ]);
  });
});

/** Run the real Gemini CLI, at latest, through the crosscheck CLI. */
async function runLane(args: string[]): Promise<{ report: RunReport; stdout: string }> {
  const { stderr, stdout } = await runCli(['--adapters', 'gemini', '--json', ...args], 540_000);
  if (stdout.trim() === '') throw new Error(`no report — ${stderr}`);
  const report = JSON.parse(stdout) as RunReport;
  console.error(`[e2e] gemini lane exercised gemini ${report.adapters[0]?.resolvedVersion}`);
  return { report, stdout };
}

describe.skipIf(!GEMINI_LANE)('gemini lane', () => {
  test(
    'captures the six fixture tools over stdio, started exactly as ground truth starts them',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'crosscheck-gemini-probe-'));
      const probePath = join(dir, 'probe.jsonl');
      const passed = { 'A B': '1', MCP_FIXTURE_PROBE_PATH: probePath, 'MY.VAR': '$HOME' };
      try {
        const { report } = await runLane([
          ...Object.entries(passed).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
          ...FIXTURE_ARGS,
        ]);
        const [gemini] = report.adapters;
        expect([gemini?.status, gemini?.toolCount]).toEqual(['ok', 6]);
        expect(gemini?.findings).toEqual([NULLABLE_RETYPED]);
        const probes = await launchProbes(probePath);
        // Ground truth first, then each start under Gemini CLI.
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
    },
    LANE_TIMEOUT_MS,
  );

  test(
    'every name Gemini CLI rewrites, overwrites, or leaves out is as the rename model has it',
    async () => {
      const long = `${'k'.repeat(19)}-cut-${'e'.repeat(30)}`;
      const names = [
        'plain',
        'a.b',
        'a_b',
        'mcp_foo',
        '_lead',
        'colon:x',
        '9start',
        'n'.repeat(52),
        'ns/tool',
        'with space',
        '日本',
        'go😀',
        long,
        // Named like built-ins that a headless run denies.
        'write_file',
        'run_shell_command',
        'ask_user',
        // Alike once rendered, in both orders.
        'x/y',
        'x_y',
        'p_q',
        'p/q',
      ];
      const { report } = await runLane([
        '--env',
        `MCP_FIXTURE_TOOLS=${JSON.stringify(names.map((name) => tool(name)))}`,
        ...FIXTURE_ARGS,
      ]);
      const [gemini] = report.adapters;
      expect([gemini?.status, gemini?.toolCount]).toEqual(['ok', names.length - 3]);
      expect(
        gemini?.findings.map(({ evidence, path }) => [
          path,
          evidence.kind === 'tool-renamed' ? evidence.change : evidence.kind,
        ]),
      ).toEqual([
        ['ns/tool', 'sanitized'],
        ['with space', 'sanitized'],
        ['日本', 'sanitized'],
        ['go😀', 'sanitized'],
        [long, 'shortened'],
        ['ask_user', 'tool-missing'],
        ['x/y', 'tool-missing'],
        ['p_q', 'tool-missing'],
        ['p/q', 'sanitized'],
      ]);
    },
    LANE_TIMEOUT_MS,
  );

  test(
    'of two tools that render alike, the one compared is the one listed last',
    async () => {
      const typed = (type: string) => ({ properties: { v: { type } }, type: 'object' });
      const { report } = await runLane([
        '--env',
        `MCP_FIXTURE_TOOLS=${JSON.stringify([tool('x/y', typed('string')), tool('x_y', typed('integer'))])}`,
        ...FIXTURE_ARGS,
      ]);
      // Were the first one sent, `x_y` would come back retyped.
      expect(report.adapters[0]?.findings.map(({ path, rule }) => [rule, path])).toEqual([
        ['tool-missing', 'x/y'],
      ]);
    },
    LANE_TIMEOUT_MS,
  );

  test(
    'a server that advertises no tools passes',
    async () => {
      const { report } = await runLane(['--env', 'MCP_FIXTURE_TOOLS=[]', ...FIXTURE_ARGS]);
      const [gemini] = report.adapters;
      expect([report.pass, gemini?.status, gemini?.toolCount]).toEqual([true, 'ok', 0]);
    },
    LANE_TIMEOUT_MS,
  );

  test(
    'captures a protected streamable-http target, its header and URL unchanged by what Gemini CLI expands',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'crosscheck-gemini-http-'));
      const secret = 'gemini-$HOME-$UNSET-dummy$';
      const path = '/$HOME/mcp?key=$GEMINI_API_KEY';
      const fixture = await startHttpFixture({
        MCP_REQUIRED_HEADER_NAME: 'X-Fixture-Auth',
        MCP_REQUIRED_HEADER_VALUE: secret,
      });
      const seen = new Set<string>();
      // The fixture serves any path, so a front records the one each client asked for.
      const front = Bun.serve({
        fetch: async (request) => {
          const { pathname, search } = new URL(request.url);
          seen.add(`${pathname}${search}`);
          return fetch(fixture.url, {
            body: request.method === 'POST' ? await request.text() : null,
            headers: request.headers,
            method: request.method,
          });
        },
        hostname: '127.0.0.1',
        idleTimeout: 0,
        port: 0,
      });
      try {
        const { report, stdout } = await runLane([
          '--header',
          `X-Fixture-Auth: ${secret}`,
          '--artifacts',
          dir,
          '--http',
          `http://127.0.0.1:${front.port}${path}`,
        ]);
        const [gemini] = report.adapters;
        expect([gemini?.status, gemini?.statusDetail, gemini?.toolCount]).toEqual(['ok', null, 6]);
        expect(gemini?.findings).toEqual([NULLABLE_RETYPED]);
        expect([...seen]).toEqual([path]);
        expect(stdout).not.toContain(secret);
        expect(await readFile(join(dir, 'gemini.request.json'), 'utf8')).not.toContain(secret);
      } finally {
        await front.stop(true);
        fixture.stop();
        await rm(dir, { force: true, recursive: true });
      }
    },
    LANE_TIMEOUT_MS,
  );
});
