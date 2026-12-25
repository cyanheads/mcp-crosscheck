/**
 * @file src/adapters/copilot.test.ts
 * GitHub Copilot CLI adapter tests: the request-body parser against a real
 * Copilot CLI 1.0.129 request captured 2026-12-25 from the bundled fixture
 * server, what the adapter configures and starts, driven through a fake
 * `copilot` that posts to the real loopback intercept, and the rename model
 * pinned to names 1.0.129 was seen to send. The flow around them is covered in
 * capture-adapter.test.ts and client-source.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { FIXTURE_TOOLS } from '../../tests/fixture-server/tools.js';
import { FIXTURE_GROUND_TRUTH, loadFixture } from '../../tests/helpers/captured-fixtures.js';
import { expectLinearCpuTime } from '../../tests/helpers/cpu-scaling.js';
import { type FakeClient, fakeCaptureClient, jsonPost } from '../../tests/helpers/fake-clients.js';
import { adapterHarness, type CaptureCall, npxExec } from '../../tests/helpers/fake-exec.js';
import { compareSurface } from '../invariants.js';
import type { AdapterContext, AdapterTarget } from '../types.js';
import { copilotAdapter, copilotToolRenames, surfaceFromCopilotBody } from './copilot.js';

const { context, workDir } = adapterHarness('crosscheck-copilot-');

const PIN = '1.0.129';
const ECHO = { function: { name: 'target-echo', parameters: {} }, type: 'function' };
const GLOB = { function: { name: 'glob', parameters: {} }, type: 'function' };

describe('surfaceFromCopilotBody', () => {
  const fixture = loadFixture('copilot-request.json');
  const surface = surfaceFromCopilotBody(fixture);

  test('reads the tools named for the server, and none of the built-in ones', () => {
    expect(Object.keys(fixture as Record<string, unknown>)).toEqual(['tools']);
    expect((fixture as { tools: unknown[] }).tools).toHaveLength(7);
    expect(surface?.tools.map((tool) => tool.name).sort()).toEqual(
      FIXTURE_TOOLS.map((tool) => tool.name).sort(),
    );
  });

  test('against the fixture server, Copilot 1.0.129 loses what its request lost', () => {
    const findings = compareSurface(FIXTURE_GROUND_TRUTH, surface ?? { tools: [] });
    expect(findings.map(({ path, rule, severity }) => [severity, rule, path])).toEqual([
      ['info', 'constraint-dropped', 'echo_message.message'],
      ['info', 'constraint-dropped', 'echo_message.repeat'],
      ['info', 'anyof-ignored', 'union_modes'],
      ['fail', 'property-untyped', 'branch_only_fields.by_id'],
      ['fail', 'description-lost', 'branch_only_fields.by_id'],
      ['fail', 'property-untyped', 'branch_only_fields.by_name'],
      ['fail', 'description-lost', 'branch_only_fields.by_name'],
      ['info', 'anyof-ignored', 'branch_only_fields'],
      ['info', 'constraint-dropped', 'nested_config.config.retries'],
      ['info', 'constraint-dropped', 'nested_config.config.tags'],
      ['info', 'constraint-dropped', 'nested_config.config.transport.timeoutMs'],
    ]);
  });

  test('a body without the server’s tools has no surface', () => {
    for (const body of [{ tools: [GLOB] }, { tools: [] }, {}, null]) {
      expect(surfaceFromCopilotBody(body)).toBeNull();
    }
  });
});

/** Fake `copilot`: reads the configuration its arguments name and posts each body to its provider. */
function fakeCopilotClient(bodies: unknown[]): FakeClient {
  return fakeCaptureClient(
    (args, opts) => ({
      config: readFileSync(args.at(-1)?.replace(/^@/, '') ?? '', 'utf8'),
      origin: new URL(opts.env?.COPILOT_PROVIDER_BASE_URL ?? '').origin,
    }),
    (origin) => bodies.map((body) => [`${origin}/v1/chat/completions`, jsonPost(body)]),
  );
}

/** Run the adapter over a fake client that posts one readable tool. */
async function runCopilot(overrides: Partial<AdapterContext> = {}, calls: CaptureCall[] = []) {
  const fake = fakeCopilotClient([{ tools: [GLOB, ECHO] }]);
  const result = await copilotAdapter.run(
    context(npxExec(fake.spawn, {}, calls), { pins: { copilot: PIN }, ...overrides }),
  );
  return { fake, result };
}

/** The one server in the configuration a fake client was handed. */
function configuredServer(fake: FakeClient): unknown {
  const { mcpServers } = JSON.parse(fake.config()) as { mcpServers: Record<string, unknown> };
  expect(Object.keys(mcpServers)).toEqual(['target']);
  return mcpServers.target;
}

/** Text Copilot expands in a configured value. */
const expansion = (inside: string) => `\${${inside}}`;

const CACHE_VARIABLES = ['COPILOT_CACHE_HOME', 'COPILOT_PKG_CACHE_HOME', 'XDG_CACHE_HOME'];
const callerCaches = CACHE_VARIABLES.map((name) => [name, process.env[name]] as const);

/** Give this process, the caller of the adapter, exactly these cache variables. */
function setCallerCaches(values: Record<string, string | undefined>): void {
  for (const name of CACHE_VARIABLES) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

describe('copilot', () => {
  afterEach(() => setCallerCaches(Object.fromEntries(callerCaches)));

  test('renders the captured tools under their advertised names', async () => {
    const { result } = await runCopilot();
    expect([result.status, result.resolvedVersion]).toEqual(['ok', PIN]);
    expect(result.surface?.tools.map((tool) => tool.name)).toEqual(['echo']);
  });

  test('a stdio server is the launcher’s command line, with every tool in the request and the run’s limit', async () => {
    const args = ['/opt/launch target.js', '/tmp/dir "q"/target-launch.json'];
    const { fake } = await runCopilot({
      target: { args, command: '/usr/bin/node', kind: 'stdio' },
      timeoutMs: 1_500.5,
    });
    expect(configuredServer(fake)).toEqual({
      args,
      command: '/usr/bin/node',
      deferTools: 'never',
      timeout: 1_501,
      tools: ['*'],
      type: 'local',
    });
  });

  test('an HTTP server names its header variables and keeps each value out of the file and argv', async () => {
    const secret = 'dummy-secret-value';
    const target: AdapterTarget = {
      headers: { Authorization: `Bearer ${secret}`, 'X-Tenant': '$HOME' },
      kind: 'http',
      url: 'http://127.0.0.1:9000/mcp',
    };
    const { fake } = await runCopilot({ target });
    expect(configuredServer(fake)).toEqual({
      deferTools: 'never',
      headers: {
        Authorization: expansion('MCP_CROSSCHECK_TARGET_HEADER_0'),
        'X-Tenant': expansion('MCP_CROSSCHECK_TARGET_HEADER_1'),
      },
      timeout: 5_000,
      tools: ['*'],
      type: 'http',
      url: 'http://127.0.0.1:9000/mcp',
    });
    expect(fake.args().join(' ')).not.toContain(secret);
    const { MCP_CROSSCHECK_TARGET_HEADER_0, MCP_CROSSCHECK_TARGET_HEADER_1 } =
      fake.options().env ?? {};
    expect([MCP_CROSSCHECK_TARGET_HEADER_0, MCP_CROSSCHECK_TARGET_HEADER_1]).toEqual([
      `Bearer ${secret}`,
      '$HOME',
    ]);
  });

  test('each $ in a URL is written as a reference to one, so Copilot expands none of its text', async () => {
    const { fake } = await runCopilot({
      target: {
        headers: {},
        kind: 'http',
        url: `http://127.0.0.1:9000/$HOME?a=${expansion('B:-c')}&d=$$`,
      },
    });
    const dollar = expansion('MCP_CROSSCHECK_DOLLAR');
    expect(configuredServer(fake)).toMatchObject({
      url: `http://127.0.0.1:9000/${dollar}HOME?a=${dollar}{B:-c}&d=${dollar}${dollar}`,
    });
    expect(fake.options().env?.MCP_CROSSCHECK_DOLLAR).toBe('$');
  });

  test('runs one release of @github/copilot against the intercept, with its state in the throwaway home', async () => {
    const calls: CaptureCall[] = [];
    setCallerCaches({ COPILOT_PKG_CACHE_HOME: '/caller/packages' });
    const { fake } = await runCopilot({}, calls);
    const env = fake.options().env ?? {};
    const home = env.HOME ?? '';
    expect(home).toStartWith(workDir());
    expect([fake.command(), ...fake.args()]).toEqual([
      'npx',
      '-y',
      `@github/copilot@${PIN}`,
      '-p',
      'ping',
      '--allow-all-tools',
      '--disable-builtin-mcps',
      '--additional-mcp-config',
      `@${join(home, 'mcp.json')}`,
    ]);
    const shared = {
      COPILOT_AUTO_UPDATE: 'false',
      COPILOT_HOME: join(home, '.copilot'),
      COPILOT_PKG_CACHE_HOME: '/caller/packages',
      NODE_DISABLE_COMPILE_CACHE: '1',
    };
    expect(env).toMatchObject({
      ...shared,
      COPILOT_MCP_TOOL_CACHE: 'false',
      COPILOT_MODEL: 'crosscheck-stub',
      COPILOT_OFFLINE: 'true',
      COPILOT_PROVIDER_API_KEY: 'mcp-crosscheck-dummy',
      COPILOT_PROVIDER_BASE_URL: `http://127.0.0.1:${fake.port()}/v1`,
      COPILOT_PROVIDER_TYPE: 'openai',
    });
    const [install] = calls;
    expect([install?.command, ...(install?.args ?? [])]).toEqual([
      'npx',
      '-y',
      `@github/copilot@${PIN}`,
      '--version',
    ]);
    expect(install?.options.env).toEqual(shared);
  });

  const platformCache =
    process.platform === 'darwin' ? join(homedir(), 'Library', 'Caches') : '/caller/xdg';
  const CACHES: [string, Record<string, string>, string][] = [
    [
      'COPILOT_PKG_CACHE_HOME first',
      { COPILOT_CACHE_HOME: '/caller/cache', COPILOT_PKG_CACHE_HOME: '/caller/packages' },
      '/caller/packages',
    ],
    ['then COPILOT_CACHE_HOME', { COPILOT_CACHE_HOME: '/caller/cache' }, '/caller/cache'],
    [
      'then the platform’s cache directory, as for an empty value',
      { COPILOT_CACHE_HOME: '', COPILOT_PKG_CACHE_HOME: '', XDG_CACHE_HOME: '/caller/xdg' },
      join(platformCache, 'copilot'),
    ],
  ];
  for (const [name, variables, expected] of CACHES) {
    test.skipIf(process.platform === 'win32')(
      `the unpacked release is shared with the caller’s own Copilot: ${name}`,
      async () => {
        setCallerCaches(variables);
        const { fake } = await runCopilot();
        expect(fake.options().env?.COPILOT_PKG_CACHE_HOME).toBe(expected);
      },
    );
  }
});

describe('copilot rename model', () => {
  /** What Copilot 1.0.129 sends each name as, `null` for one it leaves out, read off the model. */
  function rendered(names: string[]): Record<string, string | null> {
    const renames = copilotToolRenames(names);
    return Object.fromEntries(
      names.map((name) => {
        const rename = renames.get(name);
        if (rename === undefined) return [name, name];
        return [name, rename.kind === 'dropped' ? null : rename.rendered];
      }),
    );
  }

  test('names in its character set are sent as they are, whatever JavaScript makes of them', () => {
    const names = ['plain', 'a_b', 'UPPER', '_lead', 'trail_', '-x', '9start', 'constructor', ''];
    expect(copilotToolRenames([...names, 'Tool', 'tool', 'XN--caf-dma'])).toEqual(new Map());
    expect(copilotToolRenames(['__proto__', 'toString'])).toEqual(new Map());
  });

  test('each other ASCII character becomes one hyphen', () => {
    const sent = {
      '...': '---',
      '@lead': '-lead',
      '\tt': '-t',
      'a+b=c': 'a-b-c',
      'colon:x': 'colon-x',
      'ns/tool': 'ns-tool',
      'q"\'`\\': 'q----',
      'tool.': 'tool-',
      'with space': 'with-space',
      'x\u007f': 'x-',
      '{z}': '-z-',
    };
    expect(rendered(Object.keys(sent))).toEqual(sent);
    expect(copilotToolRenames(['ns/tool']).get('ns/tool')).toEqual({
      change: 'sanitized',
      kind: 'renamed',
      rendered: 'ns-tool',
    });
  });

  test('each dot-separated label that is not ASCII becomes its Punycode, neither folded nor normalized', () => {
    const sent = {
      '.é': '-xn--9ca',
      'A.É': 'A-xn--dca',
      CAFÉ: 'xn--CAF-pia',
      Café: 'xn--Caf-dma',
      'a。b': 'a-b',
      café: 'xn--caf-dma',
      'c．d': 'c-d',
      'e\u0301': 'xn--e-xbb',
      'e｡f': 'e-f',
      'soft\u00adhy': 'xn--softhy-eja',
      'tool.日本': 'tool-xn--wgv71a',
      'tool😀': 'xn--tool-y973c',
      'x\u00a0y': 'xn--xy-1ca',
      ß: 'xn--zca',
      É: 'xn--dca',
      'é@b': 'xn---b-9ia',
      'é@日': 'xn----9fa1768e',
      'é.é.é': 'xn--9ca-xn--9ca-xn--9ca',
      'ä/b': 'xn---b-uia',
      é: 'xn--9ca',
      ж_ж: 'xn--_-ktbb',
      نص: 'xn--0gb7a',
      '👨‍👩‍👧': 'xn--1uga80807abag',
      '❤️': 'xn--qei9934e',
      '日。本': 'xn--wgv-xn--8pv',
      日本: 'xn--wgv71a',
      '日本-tool': 'xn---tool-1e1k07e',
      '日本.tool': 'xn--wgv71a-tool',
      '１２': 'xn--8g7cc',
      '😀': 'xn--e28h',
      '😀tool': 'xn--tool-u973c',
      𝒜bc: 'xn--bc-xq70a',
    };
    expect(rendered(Object.keys(sent))).toEqual(sent);
  });

  test('57 characters fit behind target-; a longer name is cut, after it is rewritten', () => {
    const fits = 'q'.repeat(57);
    const cjk = Array.from({ length: 1_200 }, (_, index) => String.fromCodePoint(0x4e07 + index));
    const names = [fits, 'w'.repeat(120), 'é'.repeat(70), cjk.join(''), `${'日'.repeat(20)}.é`];
    expect(Object.values(rendered(names))).toEqual([
      fits,
      'w'.repeat(57),
      `xn--9c${'a'.repeat(51)}`,
      'xn--chqcdefghijklmnopqrstuvwxyz0a1a2a3a4a5a6a7a8a9azb0b1b',
      `xn--wgv${'a'.repeat(19)}-xn--9ca`,
    ]);
    const change = (name: string) => copilotToolRenames([name]).get(name);
    expect(change('w'.repeat(58))).toEqual({
      change: 'shortened',
      kind: 'renamed',
      rendered: 'w'.repeat(57),
    });
    // Cut and rewritten is still a cut; rewritten to a length that fits is not.
    expect(change(`a.${'w'.repeat(60)}`)).toMatchObject({ change: 'shortened' });
    expect(change(`a.${'w'.repeat(55)}`)).toMatchObject({ change: 'sanitized' });
  });

  test('of short names that render alike, only the last in sorted order is sent, wherever it was listed', () => {
    expect(rendered(['a-b', 'a.b'])).toEqual({ 'a-b': null, 'a.b': 'a-b' });
    expect(rendered(['a.b', 'a-b'])).toEqual({ 'a-b': null, 'a.b': 'a-b' });
    expect(rendered(['c/d', 'c.d', 'c-d'])).toEqual({ 'c-d': null, 'c.d': null, 'c/d': 'c-d' });
    expect(rendered(['e.f', 'e:f', 'e-f'])).toEqual({ 'e-f': null, 'e.f': null, 'e:f': 'e-f' });
    expect(rendered(['xn--wgv71a', '日本'])).toEqual({ 'xn--wgv71a': null, 日本: 'xn--wgv71a' });
    expect(copilotToolRenames(['a-b', 'a.b']).get('a-b')).toEqual({
      kind: 'dropped',
      reason:
        '"a.b" also renders as "a-b", and Copilot sends only the last such name in sorted order',
    });
  });

  test('cut names that render alike are numbered from 2 in sorted order, past any number taken', () => {
    const long = (end: string) => `${'p'.repeat(57)}${end}`;
    const cut = (number: number | '') => `${'p'.repeat(57 - `${number}`.length)}${number}`;
    expect(rendered([long('C'), long('b'), long('A')])).toEqual({
      [long('A')]: cut(''),
      [long('C')]: cut(2),
      [long('b')]: cut(3),
    });
    const twelve = Array.from('abcdefghijkl', long);
    expect(rendered(twelve)).toMatchObject({ [long('i')]: cut(9), [long('j')]: cut(10) });
    // Names that fit sort before these and hold the plain cut and its first number.
    expect(rendered([long('A'), cut(''), cut(2)])).toEqual({
      [cut('')]: cut(''),
      [cut(2)]: cut(2),
      [long('A')]: cut(3),
    });
  });

  test('a clash the replaced characters cause is numbered too, once the names are cut', () => {
    const name = (separator: string) => `k${separator}${'k'.repeat(60)}`;
    const cut = `k-${'k'.repeat(55)}`;
    expect(rendered([name('.'), name('-'), name('/')])).toEqual({
      [name('-')]: cut,
      [name('.')]: `${cut.slice(0, -1)}2`,
      [name('/')]: `${cut.slice(0, -1)}3`,
    });
  });

  test('a name that fits replaces a cut one that holds the same text', () => {
    const stem = 'j'.repeat(56);
    expect(rendered([`${stem}-x`, `${stem}/`])).toEqual({
      [`${stem}-x`]: null,
      [`${stem}/`]: `${stem}-`,
    });
    const [first, second, short] = [
      `g-${'g'.repeat(55)}A`,
      `g-${'g'.repeat(55)}B`,
      `g/${'g'.repeat(54)}2`,
    ] as const;
    expect(rendered([first, second, short])).toEqual({
      [first]: `g-${'g'.repeat(55)}`,
      [second]: null,
      [short]: `g-${'g'.repeat(54)}2`,
    });
  });

  test('sorted order is that of UTF-8 bytes, not UTF-16 units', () => {
    // U+FF0E is before U+1F600 by byte and after it by unit; both are past the cut.
    const [fullStop, emoji] = [`${'m'.repeat(57)}.．`, `${'m'.repeat(57)}.😀`] as const;
    expect(rendered([emoji, fullStop])).toEqual({
      [emoji]: `${'m'.repeat(56)}2`,
      [fullStop]: 'm'.repeat(57),
    });
  });

  test('a repeated name keeps its place in the count', () => {
    const [long, next] = ['v'.repeat(70), `${'v'.repeat(70)}w`] as const;
    expect(rendered([long, next, long])).toEqual({
      [long]: 'v'.repeat(57),
      [next]: `${'v'.repeat(56)}3`,
    });
    expect(rendered(['z.z', 'z.z', 'z-z'])).toEqual({ 'z-z': null, 'z.z': 'z-z' });
  });

  test('the model costs time linear in a name, whatever its characters', () => {
    const distinct = Array.from({ length: 20_000 }, (_, index) =>
      String.fromCodePoint(0x4e00 + index),
    ).join('');
    const shapes: ((size: number) => string)[] = [
      (size) => `${'_'.repeat(size - 1)}.`,
      (size) => 'é.'.repeat(size / 2),
      (size) => '😀'.repeat(size / 2),
      (size) => distinct.repeat(Math.ceil(size / distinct.length)).slice(0, size),
    ];
    for (const shape of shapes) expectLinearCpuTime(shape, (name) => copilotToolRenames([name]));
  }, 0);

  test('the adapter carries the exported model as its rename hook', () => {
    expect(copilotAdapter.toolRenames).toBe(copilotToolRenames);
  });
});
