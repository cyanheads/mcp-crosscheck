/**
 * @file tests/e2e/copilot.test.ts
 * GitHub Copilot CLI lane, on CROSSCHECK_E2E_COPILOT=1: installs the full
 * Copilot CLI and runs it against the fixture server through the provider
 * intercept. The CLI unpacks about 350 MB, into a cache this file makes and
 * removes. Run: `CROSSCHECK_E2E_COPILOT=1 bun test tests/e2e/copilot.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { statSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Glob } from 'bun';

import type { RunReport } from '../../src/types.js';
import { FIXTURE_ARGS, rulesOf, runCli, startHttpFixture } from './harness.js';

const COPILOT_LANE = process.env.CROSSCHECK_E2E_COPILOT === '1';
const RUN_MS = 540_000;
const TEST_MS = 600_000;
/** What Copilot 1.0.129 loses of the fixture's six tools. */
const FIXTURE_FINDINGS = [
  ['constraint-dropped', 'echo_message.message'],
  ['constraint-dropped', 'echo_message.repeat'],
  ['anyof-ignored', 'union_modes'],
  ['property-untyped', 'branch_only_fields.by_id'],
  ['description-lost', 'branch_only_fields.by_id'],
  ['property-untyped', 'branch_only_fields.by_name'],
  ['description-lost', 'branch_only_fields.by_name'],
  ['anyof-ignored', 'branch_only_fields'],
  ['constraint-dropped', 'nested_config.config.retries'],
  ['constraint-dropped', 'nested_config.config.tags'],
  ['constraint-dropped', 'nested_config.config.transport.timeoutMs'],
];

if (!COPILOT_LANE) console.error('[e2e] copilot lane skipped — set CROSSCHECK_E2E_COPILOT=1');

describe.skipIf(!COPILOT_LANE)('copilot lane', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'crosscheck-copilot-'));
  });
  afterAll(() => rm(dir, { force: true, recursive: true }));

  async function runCopilot(...args: string[]) {
    const result = await runCli(['--adapters', 'copilot', '--json', ...args], RUN_MS, {
      COPILOT_PKG_CACHE_HOME: join(dir, 'packages'),
    });
    return { ...result, report: JSON.parse(result.stdout) as RunReport };
  }

  /** The releases in the package cache, each with when it was unpacked, by its marker file. */
  function unpacked(): { atMs: number; version: string | undefined }[] {
    const cwd = join(dir, 'packages');
    const markers = new Glob('pkg/*/*/.extraction-complete').scanSync({ cwd, dot: true });
    return Array.from(markers, (path) => ({
      atMs: statSync(join(cwd, path)).mtimeMs,
      version: path.split('/').at(-2),
    }));
  }

  test(
    'captures the converted tool surface, and a second run accepts its baseline without unpacking again',
    async () => {
      const baseline = join(dir, 'baseline.json');
      const first = await runCopilot('--baseline', baseline, '--update-baseline', ...FIXTURE_ARGS);
      const [copilot] = first.report.adapters;
      console.error(`[e2e] copilot lane exercised copilot ${copilot?.resolvedVersion}`);
      expect([copilot?.status, copilot?.toolCount]).toEqual(['ok', 6]);
      expect(rulesOf(first.report)).toEqual(FIXTURE_FINDINGS);
      expect(copilot?.canary).toEqual({
        attempted: false,
        detail: 'copilot adapter is capture-only',
        ok: null,
      });
      const cache = unpacked();
      expect(cache.map(({ version }) => version)).toEqual([copilot?.resolvedVersion ?? '']);

      const second = await runCopilot('--baseline', baseline, ...FIXTURE_ARGS);
      expect([second.code, second.report.pass]).toEqual([0, true]);
      expect(second.report.adapters[0]?.acknowledgedFindings).toHaveLength(FIXTURE_FINDINGS.length);
      expect(second.report.adapters[0]?.newFindings).toEqual([]);
      expect(unpacked()).toEqual(cache);
    },
    TEST_MS,
  );

  test(
    'a server that advertises no tools passes',
    async () => {
      const { code, report } = await runCopilot('--env', 'MCP_FIXTURE_TOOLS=[]', ...FIXTURE_ARGS);
      const [copilot] = report.adapters;
      expect([code, copilot?.status, copilot?.toolCount, copilot?.findings]).toEqual([
        0,
        'ok',
        0,
        [],
      ]);
    },
    TEST_MS,
  );

  test(
    'every name Copilot rewrites, cuts, or drops is matched by the rename model',
    async () => {
      const long = (end: string) => `${'p'.repeat(57)}${end}`;
      const kept = ['plain', 'UPPER', '_lead', 'constructor', 'q'.repeat(57)];
      const rewritten = [
        ...['a.b', 'with space', 'u@h', 'CAFÉ', 'e\u0301', '日本-tool', 'tool.日本', '日。本'],
        ...['😀tool', '...', long('C'), long('b'), long('A'), `g/${'g'.repeat(54)}2`],
        // Past the cut, where only the order of their UTF-8 bytes tells them apart.
        ...[`${'m'.repeat(57)}.😀`, `${'m'.repeat(57)}.．`, 'v'.repeat(70), `${'v'.repeat(70)}w`],
        `g-${'g'.repeat(55)}A`,
      ];
      const dropped = ['a-b', '!!!', `g-${'g'.repeat(55)}B`];
      const names = [...dropped, ...rewritten, ...kept];
      // A name matched to another tool's rendering would add a description-altered finding.
      const tools = names.map((name, index) => ({
        description: `Tool ${index}.`,
        inputSchema: { type: 'object' },
        name,
      }));
      const { report } = await runCopilot(
        '--env',
        `MCP_FIXTURE_TOOLS=${JSON.stringify(tools)}`,
        ...FIXTURE_ARGS,
      );
      expect([report.adapters[0]?.status, report.adapters[0]?.toolCount]).toEqual([
        'ok',
        rewritten.length + kept.length,
      ]);
      expect(rulesOf(report)).toEqual([
        ...dropped.map((name) => ['tool-missing', name]),
        ...rewritten.map((name) => ['tool-renamed', name]),
      ]);
    },
    TEST_MS,
  );

  test(
    'every tool of a long list is in the request',
    async () => {
      const tools = Array.from({ length: 150 }, (_, index) => ({
        description: `Tool ${index}.`,
        inputSchema: { type: 'object' },
        name: `tool_${index}`,
      }));
      const { code, report } = await runCopilot(
        '--env',
        `MCP_FIXTURE_TOOLS=${JSON.stringify(tools)}`,
        ...FIXTURE_ARGS,
      );
      expect([code, report.adapters[0]?.toolCount, report.adapters[0]?.findings]).toEqual([
        0,
        150,
        [],
      ]);
    },
    TEST_MS,
  );

  test(
    'captures a protected streamable-http target whose URL and header hold expansion syntax',
    async () => {
      const secret = `dummy $HOME \${HOME} \${NOPE:-default}`;
      const fixture = await startHttpFixture({
        MCP_REQUIRED_HEADER_NAME: 'X-Fixture-Auth',
        MCP_REQUIRED_HEADER_VALUE: secret,
      });
      try {
        const { report, stdout } = await runCopilot(
          '--header',
          `X-Fixture-Auth: ${secret}`,
          '--artifacts',
          dir,
          '--http',
          `${fixture.url}?q=$HOME`,
        );
        expect([report.adapters[0]?.status, report.adapters[0]?.toolCount]).toEqual(['ok', 6]);
        expect(rulesOf(report)).toEqual(FIXTURE_FINDINGS);
        for (const text of [
          stdout,
          await readFile(join(dir, 'report.json'), 'utf8'),
          await readFile(join(dir, 'copilot.request.json'), 'utf8'),
        ]) {
          expect(text).not.toContain(secret);
        }
      } finally {
        fixture.stop();
      }
    },
    TEST_MS,
  );
});
