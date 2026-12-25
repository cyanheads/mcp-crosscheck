/**
 * @file src/adapters/crush.test.ts
 * Crush adapter tests: the request-body parser against a real Crush 1.2.1
 * intercepted request captured 2026-12-25, what the adapter configures and
 * starts, driven through a fake `crush run` that posts to the real loopback
 * intercept, and the rename model pinned to names Crush 1.2.1 sent. The flow
 * around them is covered in capture-adapter.test.ts and client-source.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURE_GROUND_TRUTH, loadFixture } from '../../tests/helpers/captured-fixtures.js';
import { fakeCaptureClient, jsonPost } from '../../tests/helpers/fake-clients.js';
import { adapterHarness, type CaptureCall, npxExec } from '../../tests/helpers/fake-exec.js';
import { compareSurface } from '../invariants.js';
import type { AdapterContext, ToolRename } from '../types.js';
import { crushAdapter, crushToolRenames, surfaceFromCrushBody } from './crush.js';

const { context } = adapterHarness('crosscheck-crush-');
const PIN = '1.2.1';

const fn = (name: string, fields: Record<string, unknown> = {}) => ({
  function: { description: '', name, parameters: { type: 'object' }, strict: false, ...fields },
  type: 'function',
});

describe('surfaceFromCrushBody', () => {
  const fixture = loadFixture('crush-request.json');
  const surface = surfaceFromCrushBody(fixture);

  test('the frozen request fixture retains only its parser-relevant tools payload', () => {
    expect(Object.keys(fixture as Record<string, unknown>)).toEqual(['tools']);
  });

  test("reads the server's tools without their prefix and leaves out crush's own", () => {
    expect(surface?.tools.map((tool) => tool.name)).toEqual([
      'branch_only_fields',
      'echo_message',
      'nested_config',
      'no_args',
      'typed_edges',
      'union_modes',
    ]);
  });

  test('the only findings are the root unions it drops', () => {
    const findings = compareSurface(FIXTURE_GROUND_TRUTH, surface ?? { tools: [] });
    expect(findings.map(({ path, rule, severity }) => [severity, rule, path]).toSorted()).toEqual([
      ['fail', 'empty-request-body', 'branch_only_fields'],
      ['info', 'anyof-ignored', 'union_modes'],
    ]);
  });

  test('returns null for bodies without MCP tools', () => {
    expect(surfaceFromCrushBody({ tools: [fn('bash'), fn('mcp__other__echo')] })).toBeNull();
    expect(surfaceFromCrushBody({})).toBeNull();
    expect(surfaceFromCrushBody('nope')).toBeNull();
  });
});

/** Fake `crush run`: reads the intercept out of the crush.json in CRUSH_GLOBAL_CONFIG, sends its title request, then `body`. */
function fakeCrush(body: unknown) {
  return fakeCaptureClient(
    (_args, opts) => {
      const config = readFileSync(join(opts.env?.CRUSH_GLOBAL_CONFIG ?? '', 'crush.json'), 'utf8');
      const { providers } = JSON.parse(config);
      return { config, origin: new URL(providers.crosscheck.base_url).origin };
    },
    (origin) => [
      [`${origin}/v1/chat/completions`, jsonPost({ messages: [] })],
      [`${origin}/v1/chat/completions`, jsonPost(body)],
    ],
  );
}

async function runFake(overrides: Partial<AdapterContext> = {}, tools = [fn('mcp__target__echo')]) {
  const fake = fakeCrush({ tools });
  const calls: CaptureCall[] = [];
  const result = await crushAdapter.run(
    context(npxExec(fake.spawn, {}, calls), { pins: { crush: PIN }, ...overrides }),
  );
  return { calls, fake, result };
}

describe('crush', () => {
  test('supports both transports', () => {
    expect(
      crushAdapter.supports({ headers: {}, kind: 'http', url: 'https://example.com/mcp' }),
    ).toBe(true);
    expect(crushAdapter.supports({ args: [], command: 'node', env: {}, kind: 'stdio' })).toBe(true);
  });

  test('ok: runs the pinned release on the intercept, with the launcher command line as its one server', async () => {
    const { calls, fake, result } = await runFake();
    expect([result.status, result.resolvedVersion]).toEqual(['ok', PIN]);
    expect(result.surface?.tools.map((tool) => tool.name)).toEqual(['echo']);
    expect(calls[0]?.args).toEqual(['-y', '@charmland/crush@1.2.1', '--version']);
    const home = fake.options().env?.HOME ?? '';
    expect([fake.command(), ...fake.args()]).toEqual([
      'npx',
      '-y',
      '@charmland/crush@1.2.1',
      'run',
      '--quiet',
      '--data-dir',
      `${home}/project`,
      '--model',
      'crosscheck/stub',
      'ping',
    ]);
    const model = { model: 'stub', provider: 'crosscheck' };
    expect(JSON.parse(fake.config())).toEqual({
      mcp: { target: { args: ['server.js'], command: 'node', type: 'stdio' } },
      models: { large: model, small: model },
      options: { disable_metrics: true, disable_provider_auto_update: true },
      providers: {
        crosscheck: {
          api_key: 'mcp-crosscheck',
          base_url: `http://127.0.0.1:${fake.port()}/v1`,
          models: [
            { context_window: 128_000, default_max_tokens: 1_000, id: 'stub', name: 'stub' },
          ],
          type: 'openai-compat',
        },
      },
    });
  });

  test("the launch and the version check both keep crush's state in the throwaway home", async () => {
    const { calls, fake } = await runFake();
    const launch = fake.options().env ?? {};
    const home = launch.HOME ?? '';
    const state = {
      CRUSH_GLOBAL_CONFIG: home,
      CRUSH_GLOBAL_DATA: `${home}/data`,
      XDG_CACHE_HOME: `${home}/cache`,
      XDG_CONFIG_HOME: `${home}/config`,
      XDG_DATA_HOME: `${home}/share`,
    };
    expect(home).not.toBe('');
    expect(launch).toMatchObject({ ...state, npm_config_offline: 'true' });
    expect(calls[0]?.options.env).toEqual(state);
  });

  test('a command line, a URL, and their shell syntax are escaped, so crush resolves each to itself', async () => {
    const stdio = await runFake({
      target: {
        args: ['/tmp/$HOME/`id`/launch.js', 'C:\\dir\\$(touch x)', '"q" \'s\' ~', '$'],
        command: '/opt/$NODE/bin/node',
        kind: 'stdio',
      },
    });
    expect(JSON.parse(stdio.fake.config()).mcp.target).toEqual({
      args: ['/tmp/\\$HOME/\\`id\\`/launch.js', 'C:\\\\dir\\\\\\$(touch x)', '"q" \'s\' ~', '\\$'],
      command: '/opt/\\$NODE/bin/node',
      type: 'stdio',
    });
    const http = await runFake({
      target: {
        headers: {},
        kind: 'http',
        url: 'http://127.0.0.1:9000/mcp?$filter=x&y=$(touch%20z)',
      },
    });
    expect(JSON.parse(http.fake.config()).mcp.target).toEqual({
      headers: {},
      type: 'http',
      url: 'http://127.0.0.1:9000/mcp?\\$filter=x&y=\\$(touch%20z)',
    });
  });

  test('header values stay in the environment, named in the configuration', async () => {
    const secret = 'dummy-$(touch x)-value';
    const { fake } = await runFake({
      target: {
        headers: { Authorization: `Bearer ${secret}`, 'X-Tenant': 'fixture-tenant' },
        kind: 'http',
        url: 'http://127.0.0.1:9000/mcp',
      },
    });
    expect(JSON.parse(fake.config()).mcp.target.headers).toEqual({
      Authorization: '$MCP_CROSSCHECK_TARGET_HEADER_0',
      'X-Tenant': '$MCP_CROSSCHECK_TARGET_HEADER_1',
    });
    expect(fake.options().env).toMatchObject({
      MCP_CROSSCHECK_TARGET_HEADER_0: `Bearer ${secret}`,
      MCP_CROSSCHECK_TARGET_HEADER_1: 'fixture-tenant',
    });
    for (const text of [fake.config(), fake.args().join(' ')]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain('fixture-tenant');
    }
  });

  test("a capture without the server's tools names crush's own limit", async () => {
    const { result } = await runFake({}, [fn('bash')]);
    expect([result.status, result.surface]).toEqual(['ok', { tools: [] }]);
    expect(result.emptyCapture?.detail).toContain('waits at most 10 s');
  });

  test('an mcp__target__ entry that does not parse is a capture-failure that names it', async () => {
    const { result } = await runFake({}, [
      fn('mcp__target__good'),
      fn('mcp__target__bad', { parameters: 'x' }),
    ]);
    expect([result.status, result.statusDetail]).toEqual([
      'capture-failure',
      'model request captured but 1 MCP tool entry in it could not be read: "mcp__target__bad"',
    ]);
  });
});

describe('crushToolRenames', () => {
  const hashed = (rendered: string): ToolRename => ({
    change: 'hashed',
    kind: 'renamed',
    rendered,
  });

  test('matches the names Crush 1.2.1 sent for a server listing the names it changes', () => {
    const [w, x, y, z] = ['w'.repeat(120), 'x'.repeat(40), 'y'.repeat(58), 'z'.repeat(64)];
    const renames = crushToolRenames([
      'plain',
      'a.b',
      'a_b',
      'ns/tool',
      'with space',
      'double__underscore',
      'UPPER',
      'mcp_foo',
      '_lead',
      'trail_',
      'a-b',
      'colon:x',
      '日本',
      x,
      y,
      `${z}A`,
      `${z}B`,
      w,
      'tool',
      'tool.',
      '9start',
    ]);
    expect(Object.fromEntries(renames)).toEqual({
      _lead: hashed('lead__f50781'),
      'a.b': hashed('a_b__f84ac7'),
      'colon:x': hashed('colon_x__03a366'),
      double__underscore: hashed('double_underscore__89306a'),
      'ns/tool': hashed('ns_tool__ae870e'),
      'tool.': hashed('tool__ba769c'),
      trail_: hashed('trail__a522fa'),
      [w]: hashed(`${'w'.repeat(43)}__fb1500`),
      'with space': hashed('with_space__4fa62f'),
      [y]: hashed(`${'y'.repeat(43)}__3f98f0`),
      [`${z}A`]: hashed(`${'z'.repeat(43)}__eb2c7e`),
      [`${z}B`]: hashed(`${'z'.repeat(43)}__e48ab0`),
      日本: hashed('x__d85e16'),
    });
  });

  test('64 characters with the prefix is the longest name sent verbatim', () => {
    expect(crushToolRenames(['k'.repeat(51)]).size).toBe(0);
    const [rename] = crushToolRenames(['k'.repeat(52)]).values();
    expect(rename).toEqual(hashed(expect.stringMatching(/^k{43}__[0-9a-f]{6}$/)));
  });

  test('a cut that ends on an underscore drops it', () => {
    const [rename] = crushToolRenames([`${'k'.repeat(42)}_${'k'.repeat(20)}`]).values();
    expect(rename).toEqual(hashed(expect.stringMatching(/^k{42}__[0-9a-f]{6}$/)));
  });

  test('a repeated name is one tool, and an empty list maps nothing', () => {
    expect([...crushToolRenames(['a.b', 'a.b']).keys()]).toEqual(['a.b']);
    expect(crushToolRenames(['constructor', 'x-1']).size).toBe(0);
    expect(crushToolRenames([]).size).toBe(0);
  });
});
