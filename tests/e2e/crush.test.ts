/**
 * @file tests/e2e/crush.test.ts
 * Crush lane, on CROSSCHECK_E2E_CRUSH=1: installs the full Crush binary and runs
 * it against the fixture server through the provider intercept. Run:
 * `CROSSCHECK_E2E_CRUSH=1 bun test tests/e2e/crush.test.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunReport } from '../../src/types.js';
import { FIXTURE_SERVER, minimal, rulesOf, runCli, startHttpFixture } from './harness.js';

const CRUSH_LANE = process.env.CROSSCHECK_E2E_CRUSH === '1';
const RUN_MS = 540_000;
const TEST_MS = 600_000;
const LOST_UNIONS = [
  ['anyof-ignored', 'union_modes'],
  ['empty-request-body', 'branch_only_fields'],
];

if (!CRUSH_LANE) console.error('[e2e] crush lane skipped — set CROSSCHECK_E2E_CRUSH=1');

/** One run against the stdio fixture advertising `tools`, or its own when omitted. */
async function runStdio(tools?: unknown[], env: Record<string, string> = {}) {
  const passed = tools === undefined ? [] : ['--env', `MCP_FIXTURE_TOOLS=${JSON.stringify(tools)}`];
  const result = await runCli(
    ['--adapters', 'crush', ...passed, '--json', '--', process.execPath, FIXTURE_SERVER],
    RUN_MS,
    env,
  );
  return { code: result.code, report: JSON.parse(result.stdout) as RunReport };
}

describe.skipIf(!CRUSH_LANE)('crush lane', () => {
  test(
    'captures the converted tool surface through the provider intercept',
    async () => {
      const { report } = await runStdio();
      const [crush] = report.adapters;
      console.error(`[e2e] crush lane exercised crush ${crush?.resolvedVersion}`);
      expect([crush?.status, crush?.toolCount]).toEqual(['ok', 6]);
      expect(rulesOf(report)?.toSorted()).toEqual(LOST_UNIONS);
      expect(crush?.canary).toEqual({
        attempted: false,
        detail: 'crush adapter is capture-only',
        ok: null,
      });
    },
    TEST_MS,
  );

  test(
    'a server that advertises no tools passes',
    async () => {
      const { code, report } = await runStdio([]);
      const [crush] = report.adapters;
      expect([code, crush?.status, crush?.toolCount, crush?.findings]).toEqual([0, 'ok', 0, []]);
    },
    TEST_MS,
  );

  test(
    'every name Crush rewrites is matched by the rename model',
    async () => {
      const cut = `${'k'.repeat(42)}_${'k'.repeat(20)}`;
      const names = [
        'a.b',
        'a_b',
        '_lead',
        'd__e',
        '日本',
        '😀',
        'v'.repeat(51),
        'v'.repeat(52),
        cut,
      ];
      const { code, report } = await runStdio(names.map(minimal));
      const [crush] = report.adapters;
      expect([code, crush?.status, crush?.toolCount]).toEqual([0, 'ok', names.length]);
      expect(rulesOf(report)).toEqual(
        ['a.b', '_lead', 'd__e', '日本', '😀', 'v'.repeat(52), cut].map((name) => [
          'tool-renamed',
          name,
        ]),
      );
    },
    TEST_MS,
  );

  test(
    'a launcher path holding shell syntax starts the server and runs nothing',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'crosscheck-crush-path-'));
      const marker = join(dir, 'crush-ran-this');
      // The spec file the launcher is handed sits under the temporary directory.
      const scratch = join(dir, `$HOME $(touch ${marker}) \`touch ${marker}\``);
      try {
        await mkdir(scratch, { recursive: true });
        const { report } = await runStdio(undefined, { TMPDIR: scratch });
        expect([report.adapters[0]?.status, report.adapters[0]?.toolCount]).toEqual(['ok', 6]);
        expect(existsSync(marker)).toBe(false);
      } finally {
        await rm(dir, { force: true, recursive: true });
      }
    },
    TEST_MS,
  );

  test(
    'captures a protected streamable-http target whose URL and header hold shell syntax',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'crosscheck-crush-http-'));
      const marker = join(dir, 'crush-ran-this');
      const secret = `dummy $HOME \\ $(touch ${marker})`;
      const fixture = await startHttpFixture({
        MCP_REQUIRED_HEADER_NAME: 'X-Fixture-Auth',
        MCP_REQUIRED_HEADER_VALUE: secret,
      });
      try {
        const result = await runCli(
          [
            '--adapters',
            'crush',
            '--header',
            `X-Fixture-Auth: ${secret}`,
            '--artifacts',
            dir,
            '--json',
            '--http',
            `${fixture.url}?q=$(touch%20${marker})`,
          ],
          RUN_MS,
        );
        const report = JSON.parse(result.stdout) as RunReport;
        expect([report.adapters[0]?.status, report.adapters[0]?.toolCount]).toEqual(['ok', 6]);
        expect(rulesOf(report)?.toSorted()).toEqual(LOST_UNIONS);
        expect(existsSync(marker)).toBe(false);
        for (const text of [
          result.stdout,
          await readFile(join(dir, 'report.json'), 'utf8'),
          await readFile(join(dir, 'crush.request.json'), 'utf8'),
        ]) {
          expect(text).not.toContain(secret);
          expect(text).not.toContain(JSON.stringify(secret).slice(1, -1));
        }
      } finally {
        fixture.stop();
        await rm(dir, { force: true, recursive: true });
      }
    },
    TEST_MS,
  );
});
