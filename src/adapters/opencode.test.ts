/**
 * @file src/adapters/opencode.test.ts
 * OpenCode adapter tests: the request-body parser against a real OpenCode
 * 1.19.6 intercepted request captured 2026-12-25, what the adapter configures
 * and starts, driven through a fake `opencode run` that posts to the real
 * loopback intercept, and the rename model pinned to names OpenCode 1.19.6 sent.
 * The flow around them is covered in capture-adapter.test.ts and client-source.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { FIXTURE_GROUND_TRUTH, loadFixture } from '../../tests/helpers/captured-fixtures.js';
import { fakeCaptureClient, jsonPost } from '../../tests/helpers/fake-clients.js';
import {
  adapterHarness,
  type CaptureCall,
  managed,
  npxExec,
} from '../../tests/helpers/fake-exec.js';
import { compareSurface } from '../invariants.js';
import type { AdapterContext, ToolRename } from '../types.js';
import { opencodeAdapter, opencodeToolRenames, surfaceFromOpencodeBody } from './opencode.js';

const { context } = adapterHarness('crosscheck-opencode-');
const PIN = '1.19.6';

const fn = (name: string, fields: Record<string, unknown> = {}) => ({
  function: { description: '', name, parameters: { type: 'object' }, ...fields },
  type: 'function',
});

describe('surfaceFromOpencodeBody', () => {
  const fixture = loadFixture('opencode-request.json');
  const surface = surfaceFromOpencodeBody(fixture);

  test('the frozen request fixture retains only its parser-relevant tools payload', () => {
    expect(Object.keys(fixture as Record<string, unknown>)).toEqual(['tools']);
  });

  test("reads the server's tools without their prefix and leaves out opencode's own", () => {
    expect(surface?.tools.map((tool) => tool.name)).toEqual([
      'branch_only_fields',
      'echo_message',
      'nested_config',
      'no_args',
      'typed_edges',
      'union_modes',
    ]);
  });

  test('the only findings are the two branch properties its closed root excludes', () => {
    const findings = compareSurface(FIXTURE_GROUND_TRUTH, surface ?? { tools: [] });
    expect(findings.map(({ path, rule, severity }) => [severity, rule, path])).toEqual([
      ['fail', 'property-excluded', 'branch_only_fields.by_id'],
      ['fail', 'property-excluded', 'branch_only_fields.by_name'],
    ]);
  });

  test('returns null for bodies without MCP tools', () => {
    expect(surfaceFromOpencodeBody({ tools: [fn('bash')] })).toBeNull();
    expect(surfaceFromOpencodeBody({})).toBeNull();
    expect(surfaceFromOpencodeBody('nope')).toBeNull();
  });
});

/** Fake `opencode run`: reads the intercept out of its inline configuration, sends its title request, then `body`. */
function fakeOpencode(body: unknown) {
  return fakeCaptureClient(
    (_args, opts) => {
      const config = opts.env?.OPENCODE_CONFIG_CONTENT ?? '';
      const { provider } = JSON.parse(config);
      return { config, origin: new URL(provider.crosscheck.options.baseURL).origin };
    },
    (origin) => [
      [`${origin}/v1/chat/completions`, jsonPost({ messages: [] })],
      [`${origin}/v1/chat/completions`, jsonPost(body)],
    ],
  );
}

async function runFake(overrides: Partial<AdapterContext> = {}, tools = [fn('target_echo')]) {
  const fake = fakeOpencode({ tools });
  const calls: CaptureCall[] = [];
  const result = await opencodeAdapter.run(
    context(npxExec(fake.spawn, {}, calls), { pins: { opencode: PIN }, ...overrides }),
  );
  return { calls, fake, result };
}

describe('opencode', () => {
  test('supports both transports', () => {
    expect(
      opencodeAdapter.supports({ headers: {}, kind: 'http', url: 'https://example.com/mcp' }),
    ).toBe(true);
    expect(opencodeAdapter.supports({ args: [], command: 'node', env: {}, kind: 'stdio' })).toBe(
      true,
    );
  });

  test('ok: runs the pinned release on the intercept, with the launcher command line as its one server', async () => {
    const { calls, fake, result } = await runFake();
    expect([result.status, result.resolvedVersion]).toEqual(['ok', PIN]);
    expect(result.surface?.tools.map((tool) => tool.name)).toEqual(['echo']);
    expect(calls[0]?.args).toEqual(['-y', 'opencode-ai@1.19.6', '--version']);
    expect([fake.command(), ...fake.args()]).toEqual([
      'npx',
      '-y',
      'opencode-ai@1.19.6',
      'run',
      '--model',
      'crosscheck/stub',
      'ping',
    ]);
    expect(JSON.parse(fake.config())).toEqual({
      mcp: { target: { command: ['node', 'server.js'], timeout: 5_000, type: 'local' } },
      provider: {
        crosscheck: {
          models: { stub: {} },
          npm: '@ai-sdk/openai-compatible',
          options: { apiKey: 'mcp-crosscheck', baseURL: `http://127.0.0.1:${fake.port()}/v1` },
        },
      },
    });
  });

  test("the launch and the version check both keep opencode's state in the throwaway home", async () => {
    const { calls, fake } = await runFake();
    const launch = fake.options().env ?? {};
    const home = launch.HOME ?? '';
    const state = {
      XDG_CACHE_HOME: `${home}/cache`,
      XDG_CONFIG_HOME: `${home}/config`,
      XDG_DATA_HOME: `${home}/data`,
      XDG_STATE_HOME: `${home}/state`,
    };
    expect(home).not.toBe('');
    expect(launch).toMatchObject({
      ...state,
      npm_config_offline: 'true',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    });
    expect(calls[0]?.options.env).toEqual({
      ...state,
      npm_config_allow_scripts: 'opencode-ai',
      TEMP: home,
      TMP: home,
      TMPDIR: home,
    });
  });

  test("opencode's limit on a server follows the run's, in whole milliseconds", async () => {
    for (const [timeoutMs, timeout] of [
      [5_000, 5_000],
      [1_500.25, 1_501],
      [2_147_483_647, 2_147_483_647],
    ] as const) {
      const stdio = await runFake({ timeoutMs });
      const http = await runFake({
        target: { headers: {}, kind: 'http', url: 'http://127.0.0.1:9000/mcp' },
        timeoutMs,
      });
      expect(JSON.parse(stdio.fake.config()).mcp.target.timeout).toBe(timeout);
      expect(JSON.parse(http.fake.config()).mcp.target).toEqual({
        headers: {},
        oauth: false,
        timeout,
        type: 'remote',
        url: 'http://127.0.0.1:9000/mcp',
      });
    }
  });

  test('a URL, header values, and arguments reach opencode with nothing in them left to expand', async () => {
    const hostile = 'a "q" \\{env:HOME} {file:/etc/hosts} b';
    const url = 'http://127.0.0.1:9000/mcp?a={env:HOME}&b={file:~/x}';
    const http = await runFake({
      target: { headers: { 'X-Auth': hostile }, kind: 'http', url },
    });
    const stdio = await runFake({
      target: { args: ['/tmp/{env:HOME}/launch.js', hostile], command: 'node', kind: 'stdio' },
    });
    for (const { fake } of [http, stdio]) expect(fake.config()).not.toMatch(/\{(?:env|file):/);
    expect(JSON.parse(http.fake.config()).mcp.target).toMatchObject({
      headers: { 'X-Auth': hostile },
      url,
    });
    expect(JSON.parse(stdio.fake.config()).mcp.target.command).toEqual([
      'node',
      '/tmp/{env:HOME}/launch.js',
      hostile,
    ]);
  });

  test("a header value is only in the client's environment, never in its arguments or a file", async () => {
    const secret = 'dummy-secret-value';
    const { fake } = await runFake({
      target: {
        headers: { Authorization: `Bearer ${secret}` },
        kind: 'http',
        url: 'http://127.0.0.1:9000/mcp',
      },
    });
    expect(fake.args().join(' ')).not.toContain(secret);
    expect(readdirSync(fake.options().env?.HOME ?? '')).toEqual([]);
  });

  test("a capture without the server's tools names opencode's own limit", async () => {
    const { result } = await runFake({}, [fn('bash')]);
    expect([result.status, result.surface]).toEqual(['ok', { tools: [] }]);
    expect(result.emptyCapture?.detail).toContain('waits at most 60 s for its initialize reply');
  });

  test('a target_ entry that does not parse is a capture-failure that names it', async () => {
    const { result } = await runFake({}, [
      fn('target_good'),
      fn('target_bad', { parameters: 'x' }),
    ]);
    expect([result.status, result.statusDetail]).toEqual([
      'capture-failure',
      'model request captured but 1 MCP tool entry in it could not be read: "target_bad"',
    ]);
  });
});

describe('opencode: an install without its install script', () => {
  const failedPrime = (stderr: string) =>
    opencodeAdapter.run(
      context(
        npxExec(() => managed({}), { prime: { code: 1, stderr } }),
        { pins: { opencode: PIN } },
      ),
    );

  test('names the npx copy to delete', async () => {
    // What `npx -y opencode-ai@1.19.6 --version` prints from a copy npm 12.2.3 installed.
    const result = await failedPrime(`npm notice run npx
npm notice run 'opencode' --version
Error: opencode-ai's postinstall script was not run.

This occurs when using --ignore-scripts during installation, or when using a
package manager like pnpm that does not run postinstall scripts by default.

To fix this, run the postinstall script manually:
  cd node_modules/opencode-ai && node postinstall.mjs

Or reinstall opencode-ai without the --ignore-scripts flag.
`);
    expect([result.status, result.resolvedVersion]).toEqual(['adapter-broken', PIN]);
    expect(result.statusDetail).toBe(
      "npx holds a copy of opencode-ai@1.19.6 that was installed without its install script and cannot start — delete it with npm cache npx rm <key>, whose key npm cache npx ls prints, then run again with npm's ignore-scripts setting off",
    );
  });

  test("any other failed install keeps npm's own words", async () => {
    const result = await failedPrime('npm error code E404');
    expect([result.status, result.statusDetail]).toEqual([
      'adapter-broken',
      'opencode could not be installed with npx -y opencode-ai@1.19.6 --version — npm error code E404',
    ]);
  });
});

describe('opencodeToolRenames', () => {
  const sanitized = (rendered: string): ToolRename => ({
    change: 'sanitized',
    kind: 'renamed',
    rendered,
  });

  test('matches the names OpenCode 1.19.6 sent for a server listing the names it changes', () => {
    const w = 'w'.repeat(120);
    const renames = opencodeToolRenames([
      'plain',
      'a.b',
      'a_b',
      'ns/tool',
      'with space',
      'double__underscore',
      'UPPER',
      '_lead',
      'trail_',
      'a-b',
      'colon:x',
      '日本',
      w,
      'tool',
      'tool.',
      '9start',
    ]);
    expect(Object.fromEntries(renames)).toEqual({
      'a.b': {
        kind: 'dropped',
        reason: '"a_b", listed after it, also renders as "a_b", and OpenCode keeps only the last',
      },
      'colon:x': sanitized('colon_x'),
      'ns/tool': sanitized('ns_tool'),
      'tool.': sanitized('tool_'),
      'with space': sanitized('with_space'),
      日本: sanitized('__'),
    });
  });

  test('the last listed of the names that render alike is kept, a repeated one counting where it is last', () => {
    expect([...opencodeToolRenames(['a_b', 'a.b', 'a/b']).entries()]).toEqual([
      ['a_b', expect.objectContaining({ kind: 'dropped' })],
      ['a.b', expect.objectContaining({ kind: 'dropped' })],
      ['a/b', sanitized('a_b')],
    ]);
    expect([...opencodeToolRenames(['a_b', 'a.b', 'a_b']).keys()]).toEqual(['a.b']);
  });

  test('a character outside the basic plane becomes two underscores', () => {
    expect(opencodeToolRenames(['x😀']).get('x😀')).toEqual(sanitized('x__'));
  });

  test('names it renders verbatim, and an empty list, map nothing', () => {
    expect(opencodeToolRenames(['__proto__', 'constructor', 'x-1', 'x-1']).size).toBe(0);
    expect(opencodeToolRenames([]).size).toBe(0);
  });
});
