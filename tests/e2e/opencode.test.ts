/**
 * @file tests/e2e/opencode.test.ts
 * OpenCode lane, on CROSSCHECK_E2E_OPENCODE=1: installs the full OpenCode
 * binary and runs it against the fixture server through the provider intercept.
 * Run: `CROSSCHECK_E2E_OPENCODE=1 bun test tests/e2e/opencode.test.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunReport } from '../../src/types.js';
import { FIXTURE_SERVER, minimal, rulesOf, runCli, startHttpFixture } from './harness.js';

const OPENCODE_LANE = process.env.CROSSCHECK_E2E_OPENCODE === '1';
const RUN_MS = 540_000;
const TEST_MS = 600_000;
const EXCLUDED = [
  ['property-excluded', 'branch_only_fields.by_id'],
  ['property-excluded', 'branch_only_fields.by_name'],
];

if (!OPENCODE_LANE) {
  console.error('[e2e] opencode lane skipped — set CROSSCHECK_E2E_OPENCODE=1');
}

/** One run against the stdio fixture advertising `tools`, or its own when omitted. */
async function runStdio(tools?: unknown[]) {
  const env = tools === undefined ? [] : ['--env', `MCP_FIXTURE_TOOLS=${JSON.stringify(tools)}`];
  const result = await runCli(
    ['--adapters', 'opencode', ...env, '--json', '--', process.execPath, FIXTURE_SERVER],
    RUN_MS,
  );
  return { code: result.code, report: JSON.parse(result.stdout) as RunReport };
}

describe.skipIf(!OPENCODE_LANE)('opencode lane', () => {
  test(
    'captures the converted tool surface through the provider intercept',
    async () => {
      const { report } = await runStdio();
      const [opencode] = report.adapters;
      console.error(`[e2e] opencode lane exercised opencode ${opencode?.resolvedVersion}`);
      expect([opencode?.status, opencode?.toolCount]).toEqual(['ok', 6]);
      expect(rulesOf(report)).toEqual(EXCLUDED);
      expect(opencode?.canary).toEqual({
        attempted: false,
        detail: 'opencode adapter is capture-only',
        ok: null,
      });
    },
    TEST_MS,
  );

  test(
    'a server that advertises no tools passes',
    async () => {
      const { code, report } = await runStdio([]);
      const [opencode] = report.adapters;
      expect([code, opencode?.status, opencode?.toolCount, opencode?.findings]).toEqual([
        0,
        'ok',
        0,
        [],
      ]);
    },
    TEST_MS,
  );

  test(
    'every name OpenCode rewrites or drops is matched by the rename model',
    async () => {
      const names = ['a.b', 'a_b', 'dotted.name', 'x😀', 'x__', '日本', '_lead', 'w'.repeat(120)];
      const { report } = await runStdio(names.map(minimal));
      expect([report.adapters[0]?.status, report.adapters[0]?.toolCount]).toEqual(['ok', 6]);
      expect(rulesOf(report)).toEqual([
        ['tool-missing', 'a.b'],
        ['tool-renamed', 'dotted.name'],
        ['tool-missing', 'x😀'],
        ['tool-renamed', '日本'],
      ]);
    },
    TEST_MS,
  );

  test(
    'captures a protected streamable-http target whose URL and header hold expansion syntax',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'crosscheck-opencode-http-'));
      // OpenCode would paste a variable into the first and a file's content into the second.
      const secret = 'dummy "quoted" {env:HOME} {file:/etc/hosts}';
      const fixture = await startHttpFixture({
        MCP_REQUIRED_HEADER_NAME: 'X-Fixture-Auth',
        MCP_REQUIRED_HEADER_VALUE: secret,
      });
      try {
        const url = `${fixture.url}?q={env:HOME}`;
        const result = await runCli(
          [
            '--adapters',
            'opencode',
            '--header',
            `X-Fixture-Auth: ${secret}`,
            '--artifacts',
            dir,
            '--json',
            '--http',
            url,
          ],
          RUN_MS,
        );
        const report = JSON.parse(result.stdout) as RunReport;
        expect([report.adapters[0]?.status, report.adapters[0]?.toolCount]).toEqual(['ok', 6]);
        expect(rulesOf(report)).toEqual(EXCLUDED);
        for (const text of [
          result.stdout,
          await readFile(join(dir, 'report.json'), 'utf8'),
          await readFile(join(dir, 'opencode.request.json'), 'utf8'),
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
