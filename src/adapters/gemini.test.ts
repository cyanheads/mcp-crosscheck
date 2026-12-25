/**
 * @file src/adapters/gemini.test.ts
 * Gemini CLI adapter tests: the request-body parser against a real Gemini CLI
 * 0.74.1 request captured 2026-12-25 from the bundled fixture server, what the
 * adapter configures and starts, driven through a fake `gemini` that posts to
 * the real loopback intercept, and the rename model pinned to names measured
 * against Gemini CLI 0.74.1. The flow around them is covered in
 * capture-adapter.test.ts and client-source.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURE_TOOLS } from '../../tests/fixture-server/tools.js';
import { FIXTURE_GROUND_TRUTH, loadFixture } from '../../tests/helpers/captured-fixtures.js';
import { type FakeClient, fakeCaptureClient, jsonPost } from '../../tests/helpers/fake-clients.js';
import { adapterHarness, type CaptureCall, npxExec } from '../../tests/helpers/fake-exec.js';
import { compareSurface } from '../invariants.js';
import type { AdapterContext, GroundTruthTool, JsonSchema, ToolRenameMap } from '../types.js';
import type { Exec } from '../util/exec.js';
import { geminiAdapter, geminiToolRenames, surfaceFromGeminiBody } from './gemini.js';

const { context, workDir } = adapterHarness('crosscheck-gemini-');

/** What Gemini CLI 0.74.1 writes into every tool's properties. */
const INJECTED = {
  description:
    'Set to true to wait for all previously requested tools in this turn to complete before starting. Set to false (or omit) to run in parallel. Use true when this tool depends on the output of previous tools.',
  type: 'boolean',
};

/** One declaration as Gemini CLI sends it: under its full name, with its own parameter added. */
function sent(name: string, schema: JsonSchema = { type: 'object' }): Record<string, unknown> {
  const properties = { ...(schema.properties as object), wait_for_previous: INJECTED };
  return { description: '', name, parametersJsonSchema: { ...schema, properties } };
}

/** A request body carrying `declarations`. */
const body = (...declarations: unknown[]) => ({
  contents: [],
  tools: [{ functionDeclarations: declarations }],
});

const advertised = (name: string, inputSchema: JsonSchema): GroundTruthTool => ({
  description: null,
  inputSchema,
  name,
});

describe('surfaceFromGeminiBody', () => {
  const fixture = loadFixture('gemini-request.json') as {
    tools: { functionDeclarations: { name: string; parametersJsonSchema: JsonSchema }[] }[];
  };
  const declarations = fixture.tools.flatMap((entry) => entry.functionDeclarations);
  const surface = surfaceFromGeminiBody(fixture);

  test('the frozen request fixture retains only its parser-relevant tools payload', () => {
    expect(Object.keys(fixture)).toEqual(['tools']);
    expect(declarations.map(({ name }) => name).slice(0, 2)).toEqual([
      'google_web_search',
      'enter_plan_mode',
    ]);
  });

  test("reads the server's tools under their own names and leaves out the built-ins", () => {
    expect(surface?.tools.map((tool) => tool.name)).toEqual(FIXTURE_TOOLS.map(({ name }) => name));
  });

  test('the one divergence from ground truth is the nullable type Gemini CLI rewrites', () => {
    expect(compareSurface(FIXTURE_GROUND_TRUTH, surface ?? { tools: [] })).toEqual([
      {
        detail: 'property explicit type changed from null|string to string',
        evidence: { from: 'null|string', kind: 'property-retyped', to: 'string' },
        path: 'typed_edges.nullable_note',
        rule: 'property-retyped',
        severity: 'fail',
      },
    ]);
  });

  test('wait_for_previous, on all six tools of the request, is on none of the surface', () => {
    const mcp = declarations.filter(({ name }) => name.startsWith('mcp_target_'));
    expect(mcp.map(({ parametersJsonSchema: { properties } }) => properties)).toEqual(
      Array.from({ length: 6 }, () => expect.objectContaining({ wait_for_previous: INJECTED })),
    );
    for (const tool of surface?.tools ?? []) {
      expect(tool.properties.map(({ name }) => name)).not.toContain('wait_for_previous');
    }
    expect(surface?.tools.find((tool) => tool.name === 'no_args')?.properties).toEqual([]);
  });

  test('Gemini CLI renders no output surface', () => {
    expect(surface?.tools.every((tool) => tool.outputProperties === undefined)).toBe(true);
  });

  test('a request without MCP tools has no surface', () => {
    for (const value of [
      body({ name: 'read_file' }),
      { contents: [] },
      { tools: [{ googleSearch: {} }] },
      { tools: [{ functionDeclarations: 'none' }] },
      null,
    ]) {
      expect(surfaceFromGeminiBody(value)).toBeNull();
    }
  });
});

describe('surfaceFromGeminiBody: a server that declares wait_for_previous itself', () => {
  const OWN = { description: 'The job to wait for.', type: 'string' };
  const findings = (truth: GroundTruthTool, capture: unknown) =>
    compareSurface([truth], surfaceFromGeminiBody(capture) ?? { tools: [] }).map(
      ({ path, rule, severity }) => [severity, rule, path],
    );

  test('fails the run, because Gemini CLI wrote over the declaration', () => {
    const queue = advertised('queue.run', {
      properties: { job: { type: 'string' }, wait_for_previous: OWN },
      type: 'object',
    });
    expect(findings(queue, body(sent('mcp_target_queue.run', queue.inputSchema)))).toEqual([
      ['fail', 'property-missing', 'queue.run.wait_for_previous'],
    ]);
  });

  test('has no finding when it is in a root anyOf branch, which Gemini CLI leaves alone', () => {
    const branched = advertised('either', {
      anyOf: [{ properties: { wait_for_previous: OWN } }, { required: ['job'] }],
      properties: { job: { type: 'string' } },
      type: 'object',
    });
    expect(findings(branched, body(sent('mcp_target_either', branched.inputSchema)))).toEqual([]);
  });
});

/** Where the fake finds the settings the adapter wrote, as Gemini CLI does. */
function geminiDirectory(fake: FakeClient): string {
  return join(fake.options().env?.GEMINI_CLI_HOME ?? '', '.gemini');
}

/** Fake `gemini -p`: a routing request without tools, then `request`. */
function fakeGemini(request: unknown): FakeClient {
  return fakeCaptureClient(
    (_args, opts) => ({
      config: readFileSync(
        join(opts.env?.GEMINI_CLI_HOME ?? '', '.gemini', 'settings.json'),
        'utf8',
      ),
      origin: opts.env?.GOOGLE_GEMINI_BASE_URL ?? '',
    }),
    (origin) => [
      [`${origin}/v1beta/models/flash-lite:generateContent`, jsonPost({ contents: [] })],
      [`${origin}/v1beta/models/pro:streamGenerateContent?alt=sse`, jsonPost(request)],
    ],
  );
}

const PING = body({ name: 'read_file' }, sent('mcp_target_ping'));

async function runGemini(overrides: Partial<AdapterContext> = {}, request: unknown = PING) {
  const calls: CaptureCall[] = [];
  const fake = fakeGemini(request);
  const result = await geminiAdapter.run(
    context(npxExec(fake.spawn, {}, calls), { pins: { gemini: '0.74.1' }, ...overrides }),
  );
  return { calls, fake, result, settings: JSON.parse(fake.config()) };
}

describe('gemini', () => {
  test('captures the request after the routing one, over either transport', async () => {
    const { fake, result } = await runGemini();
    expect([result.status, result.resolvedVersion]).toEqual(['ok', '0.74.1']);
    expect(result.surface?.tools.map((tool) => tool.name)).toEqual(['ping']);
    expect(fake.replies()[0]?.status).toBe(401);
    expect([geminiAdapter.optIn, geminiAdapter.artifact]).toEqual([true, 'gemini.request.json']);
    expect(
      geminiAdapter.supports({ headers: {}, kind: 'http', url: 'https://example.com/mcp' }),
    ).toBe(true);
  });

  test('a stdio target: the exact settings, with the launcher command line and nothing else of the server', async () => {
    const { settings } = await runGemini({
      target: { args: ['/opt/launch-target.js', '/tmp/spec.json'], command: 'node', kind: 'stdio' },
    });
    expect(settings).toEqual({
      general: { enableAutoUpdate: false, enableAutoUpdateNotification: false },
      mcpServers: {
        target: {
          args: ['/opt/launch-target.js', '/tmp/spec.json'],
          command: 'node',
          timeout: 5_000,
        },
      },
      privacy: { usageStatisticsEnabled: false },
      security: { auth: { selectedType: 'gemini-api-key' } },
      telemetry: { enabled: false },
    });
  });

  test('runs @google/gemini-cli headless through npx, on one release, allowing every tool', async () => {
    const { fake } = await runGemini();
    expect([fake.command(), ...fake.args()]).toEqual([
      'npx',
      '-y',
      '@google/gemini-cli@0.74.1',
      '--skip-trust',
      '--debug',
      '-p',
      'ping',
    ]);
    const policies = join(geminiDirectory(fake), 'policies');
    expect(readdirSync(policies)).toEqual(['crosscheck.toml']);
    expect(Bun.TOML.parse(readFileSync(join(policies, 'crosscheck.toml'), 'utf8'))).toEqual({
      rule: [{ decision: 'allow', priority: 999, toolName: '*' }],
    });
  });

  test("the version check and the run both keep Gemini CLI's state, and the machine's settings, out of reach", async () => {
    const { calls, fake } = await runGemini();
    const home = fake.options().env?.HOME ?? '';
    expect(home).toStartWith(workDir());
    const state = {
      GEMINI_CLI_HOME: home,
      GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(home, 'system-defaults.json'),
      GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(home, 'system-settings.json'),
    };
    const prime = calls.find(({ args }) => args.at(-1) === '--version');
    expect(prime?.args).toEqual(['-y', '@google/gemini-cli@0.74.1', '--version']);
    // Added to the caller's environment: without HOME, which npm needs to stay the caller's.
    expect(prime?.options.env).toEqual(state);
    expect(fake.options().env).toMatchObject(state);
    expect(existsSync(state.GEMINI_CLI_SYSTEM_SETTINGS_PATH)).toBe(false);
    expect(existsSync(state.GEMINI_CLI_SYSTEM_DEFAULTS_PATH)).toBe(false);
  });

  test("Gemini CLI's own limit follows the run's, in whole milliseconds", async () => {
    for (const [timeoutMs, timeout] of [
      [1_500.25, 1_501],
      [90_000, 90_000],
      [2_147_483_647, 2_147_483_647],
    ] as const) {
      const { settings } = await runGemini({ timeoutMs });
      expect(settings.mcpServers.target.timeout).toBe(timeout);
    }
  });

  test('a percent sign in a header value is passed as a reference on Windows alone, where Gemini CLI expands %NAME%', async () => {
    const run = async () => {
      const { fake } = await runGemini({
        target: {
          headers: { 'X-Test': '100% of %PATH% for $5' },
          kind: 'http',
          url: 'http://127.0.0.1:9000/mcp',
        },
      });
      const env = fake.options().env ?? {};
      return [env.MCP_CROSSCHECK_TARGET_HEADER_0_ESCAPED, env.MCP_CROSSCHECK_PERCENT];
    };
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      expect(await run()).toEqual([
        '100%MCP_CROSSCHECK_PERCENT% of %MCP_CROSSCHECK_PERCENT%PATH%MCP_CROSSCHECK_PERCENT% for \\$5',
        '%',
      ]);
      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
      expect(await run()).toEqual(['100% of %PATH% for \\$5', undefined]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  test('an http target: header values are in the environment and in nothing written or passed', async () => {
    const secret = 'dummy-secret-value';
    const { fake, result, settings } = await runGemini({
      target: {
        headers: { Authorization: `Bearer ${secret}`, 'X-Tenant': 'fixture' },
        kind: 'http',
        url: 'http://127.0.0.1:9000/mcp',
      },
    });
    expect(result.status).toBe('ok');
    expect(settings.mcpServers).toEqual({
      target: {
        headers: {
          Authorization: '$MCP_CROSSCHECK_TARGET_HEADER_0_ESCAPED',
          'X-Tenant': '$MCP_CROSSCHECK_TARGET_HEADER_1_ESCAPED',
        },
        timeout: 5_000,
        type: 'http',
        url: 'http://127.0.0.1:9000/mcp',
      },
    });
    expect(`${fake.config()}${fake.args().join(' ')}${JSON.stringify(result)}`).not.toContain(
      secret,
    );
    const proxy = `http://127.0.0.1:${fake.port()}`;
    const direct = '127.0.0.1,localhost,::1';
    expect(fake.options().inheritEnv).toBe(false);
    expect(fake.options().env).toEqual({
      ALL_PROXY: proxy,
      all_proxy: proxy,
      GEMINI_API_KEY: 'mcp-crosscheck',
      GEMINI_CLI_HOME: expect.stringContaining(workDir()),
      GEMINI_CLI_SYSTEM_DEFAULTS_PATH: expect.stringContaining(workDir()),
      GEMINI_CLI_SYSTEM_SETTINGS_PATH: expect.stringContaining(workDir()),
      GOOGLE_GEMINI_BASE_URL: proxy,
      HOME: expect.stringContaining(workDir()),
      HTTP_PROXY: proxy,
      http_proxy: proxy,
      HTTPS_PROXY: proxy,
      https_proxy: proxy,
      MCP_CROSSCHECK_DOLLAR: '$',
      MCP_CROSSCHECK_TARGET_HEADER_0: `Bearer ${secret}`,
      MCP_CROSSCHECK_TARGET_HEADER_0_ESCAPED: `Bearer ${secret}`,
      MCP_CROSSCHECK_TARGET_HEADER_1: 'fixture',
      MCP_CROSSCHECK_TARGET_HEADER_1_ESCAPED: 'fixture',
      NO_PROXY: direct,
      no_proxy: direct,
      npm_config_cache: '/fake/caller/.npm',
      npm_config_offline: 'true',
      npm_config_registry: 'https://registry.npmjs.org/',
      PATH: process.env.PATH as string,
      TEMP: expect.stringContaining(workDir()),
      TMP: expect.stringContaining(workDir()),
      TMPDIR: expect.stringContaining(workDir()),
      USERPROFILE: expect.stringContaining(workDir()),
    });
  });

  test('an http target without headers has none in its settings', async () => {
    const { settings } = await runGemini({
      target: { kind: 'http', url: 'http://127.0.0.1:9000/mcp' },
    });
    expect(settings.mcpServers.target.headers).toEqual({});
  });

  /** What Gemini CLI prints with `--debug` around the line that says why it got no tools. */
  const failureLog = (line: string) => `[DEBUG] [MCP STDERR (target)]:  boom: no database
[MCP error] Error during discovery for MCP server 'target': ${line}
    at McpError.fromError (file:///npx/gemini-cli/bundle/chunk-PG6NRKGF.js:301:12)
MCP issues detected. Run /mcp list for status.
`;
  const NO_TOOLS = 'model request captured but it carried no MCP tools';
  const EMPTY: [string, string, string][] = [
    [
      '0.74.1, a server that exits',
      failureLog(
        'MCP error -32000: Connection closed _McpError: MCP error -32000: Connection closed',
      ),
      `${NO_TOOLS} — gemini could not use the server: MCP error -32000: Connection closed`,
    ],
    [
      '0.74.1, a command that does not exist',
      failureLog('spawn /nope/none ENOENT Error: spawn /nope/none ENOENT'),
      `${NO_TOOLS} — gemini could not use the server: spawn /nope/none ENOENT`,
    ],
    [
      '0.66.0 on Node 26, any http server',
      failureLog(
        'Streamable HTTP error: Unexpected content type: null StreamableHTTPError: Streamable HTTP error: Unexpected content type: null',
      ),
      `${NO_TOOLS} — gemini could not use the server: Streamable HTTP error: Unexpected content type: null (on Node 26, Gemini CLI before 0.70.0 fails this way on every HTTP server, whatever the server does)`,
    ],
    [
      'a reason not repeated as an error',
      failureLog('timed out'),
      `${NO_TOOLS} — gemini could not use the server: timed out`,
    ],
    [
      'nothing about the server',
      'YOLO mode is off\n',
      `${NO_TOOLS}, and gemini reported no error from the server`,
    ],
  ];
  for (const [name, stderr, detail] of EMPTY) {
    test(`a request with only built-in tools says what gemini said: ${name}`, async () => {
      const fake = fakeGemini(body({ name: 'read_file' }));
      const spawn: Exec['spawn'] = (...call) => ({
        ...fake.spawn(...call),
        stderrTail: () => stderr,
      });
      const result = await geminiAdapter.run(
        context(npxExec(spawn), { pins: { gemini: '0.74.1' } }),
      );
      expect([result.status, result.surface, result.emptyCapture]).toEqual([
        'ok',
        { tools: [] },
        { detail },
      ]);
    });
  }

  test('capture-failure: an MCP declaration that does not parse is named, and one of a built-in is not read', async () => {
    const { result } = await runGemini(
      {},
      body(
        { name: 'read_file', parametersJsonSchema: 3 },
        sent('mcp_target_good'),
        { name: 'mcp_target_bad', parametersJsonSchema: [] },
        5,
      ),
    );
    expect([result.status, result.surface, result.statusDetail]).toEqual([
      'capture-failure',
      null,
      'model request captured but 1 MCP tool entry in it could not be read: "mcp_target_bad"',
    ]);
  });
});

/**
 * The first of Gemini CLI's two expansions, applied once to every setting:
 * `resolveEnvVarsInString`, packages/cli/src/utils/envVarResolver.ts, v0.74.1.
 */
function expandSetting(value: string, env: Record<string, string>): string {
  return value.replace(
    /\$(?:(\w+)|{([^}]+?)(?::-([^}]*))?})/g,
    (match, plain?: string, braced?: string, fallback?: string) => {
      const found = env[plain ?? braced ?? ''];
      return found !== undefined && (found !== '' || fallback === undefined)
        ? found
        : (fallback ?? match);
    },
  );
}

/** The second, applied to header values alone, as dotenv-expand 12 does it: again after every replacement. */
function expandHeader(value: string, env: Record<string, string>): string {
  const pattern = /(?<!\\)\${([^{}]+)}|(?<!\\)\$([A-Za-z_][A-Za-z0-9_]*)/;
  let result = value;
  for (let match = pattern.exec(result); match !== null; match = pattern.exec(result)) {
    const [template, braced, plain] = match;
    result = result.replace(template, () => env[braced ?? plain ?? ''] ?? '');
  }
  return result.replace(/\\\$/g, () => '$');
}

describe('gemini: a `$` in what the settings carry', () => {
  /** Each holds what Gemini CLI would expand: a variable the run sets, one it does not, and a default. */
  const TEXTS = [
    '$HOME',
    `\${HOME}`,
    `\${UNSET:-other}`,
    '$UNSET',
    'a$$HOME$',
    '\\$HOME',
    `\\\\\${GEMINI_API_KEY}`,
    "$&$1$'$`",
    '$MCP_CROSSCHECK_DOLLAR{HOME}',
    'plain',
  ];

  for (const text of TEXTS) {
    test(`reaches the server as given: ${text}`, async () => {
      const url = `http://127.0.0.1:9000/${text}/mcp?key=${text}`;
      const { fake, settings } = await runGemini({
        target: { headers: { 'X-Key': `k-${text}-k` }, kind: 'http', url },
      });
      const env = fake.options().env ?? {};
      const { target } = settings.mcpServers;
      expect(expandSetting(target.url, env)).toBe(url);
      expect(expandHeader(expandSetting(target.headers['X-Key'], env), env)).toBe(`k-${text}-k`);
      const args = [`/tmp/${text}/launch-target.js`];
      const stdio = await runGemini({ target: { args, command: `/opt/${text}`, kind: 'stdio' } });
      const { mcpServers } = stdio.settings;
      expect(mcpServers.target.args.map((arg: string) => expandSetting(arg, env))).toEqual(args);
      expect(expandSetting(mcpServers.target.command, env)).toBe(`/opt/${text}`);
    });
  }

  test('the two expansions these tests apply do change such a value left as it is', () => {
    const env = { HOME: '/h', TOKEN: 'a$HOME$UNSET' };
    expect(expandSetting(`$HOME \${UNSET:-x} $UNSET`, env)).toBe('/h x $UNSET');
    expect(expandHeader(expandSetting('$TOKEN', env), env)).toBe('a/h');
  });
});

describe('gemini rename model', () => {
  const renamed = (names: string[]) =>
    [...geminiToolRenames(names)].map(([name, rename]) => [
      name,
      rename.kind === 'renamed' ? `${rename.change} ${rename.rendered}` : 'dropped',
    ]);
  const reasonFor = (renames: ToolRenameMap, name: string) => {
    const rename = renames.get(name);
    return rename?.kind === 'dropped' ? rename.reason : null;
  };

  test('is the rule the adapter hands the engine', () => {
    expect(geminiAdapter.toolRenames).toBe(geminiToolRenames);
  });

  test('Gemini CLI 0.74.1: the 21 measured names', () => {
    const verbatim = [
      'plain',
      'a.b',
      'a_b',
      'double__underscore',
      'UPPER',
      'mcp_foo',
      '_lead',
      'trail_',
      'a-b',
      'colon:x',
      'x'.repeat(40),
      'tool',
      'tool.',
      '9start',
    ];
    const rewritten: [string, string][] = [
      ['ns/tool', 'sanitized ns_tool'],
      ['with space', 'sanitized with_space'],
      ['日本', 'sanitized __'],
      ['y'.repeat(58), `shortened ${'y'.repeat(19)}...${'y'.repeat(30)}`],
      [`${'z'.repeat(64)}A`, `shortened ${'z'.repeat(19)}...${'z'.repeat(29)}A`],
      [`${'z'.repeat(64)}B`, `shortened ${'z'.repeat(19)}...${'z'.repeat(29)}B`],
      ['w'.repeat(120), `shortened ${'w'.repeat(19)}...${'w'.repeat(30)}`],
    ];
    expect(renamed([...verbatim, ...rewritten.map(([name]) => name)])).toEqual(rewritten);
  });

  test('52 characters fit beside mcp_target_; 53 are cut', () => {
    expect(renamed(['n'.repeat(52)])).toEqual([]);
    expect(renamed([`${'n'.repeat(52)}Z`])).toEqual([
      [`${'n'.repeat(52)}Z`, `shortened ${'n'.repeat(19)}...${'n'.repeat(29)}Z`],
    ]);
  });

  test('a name with characters replaced is sanitized up to the limit, and shortened past it', () => {
    expect(renamed([`/${'n'.repeat(51)}`, `/${'n'.repeat(52)}`])).toEqual([
      [`/${'n'.repeat(51)}`, `sanitized _${'n'.repeat(51)}`],
      [`/${'n'.repeat(52)}`, `shortened _${'n'.repeat(18)}...${'n'.repeat(30)}`],
    ]);
  });

  test('a character outside the BMP becomes two underscores, one for each UTF-16 unit', () => {
    expect(renamed(['go😀'])).toEqual([['go😀', 'sanitized go__']]);
  });

  test('of names that render alike the last listed is sent, in either order', () => {
    expect(renamed(['x/y', 'x_y'])).toEqual([['x/y', 'dropped']]);
    expect(renamed(['x_y', 'x/y'])).toEqual([
      ['x_y', 'dropped'],
      ['x/y', 'sanitized x_y'],
    ]);
    expect(renamed(['x y', 'x_y', 'x/y'])).toEqual([
      ['x y', 'dropped'],
      ['x_y', 'dropped'],
      ['x/y', 'sanitized x_y'],
    ]);
    expect(reasonFor(geminiToolRenames(['x/y', 'x_y']), 'x/y')).toBe(
      '"x_y", listed after it, also renders as "x_y", and Gemini CLI keeps only the last',
    );
  });

  test('two long names that differ only in the part cut out are a collision', () => {
    const long = (middle: string) => `${'a'.repeat(19)}${middle}${'b'.repeat(30)}`;
    expect(renamed([long('first'), long('other')])).toEqual([
      [long('first'), 'dropped'],
      [long('other'), `shortened ${'a'.repeat(19)}...${'b'.repeat(30)}`],
    ]);
  });

  test('a repeated name is one tool, and listed again last it takes the name back', () => {
    expect(renamed(['x/y', 'x/y'])).toEqual([['x/y', 'sanitized x_y']]);
    expect(renamed(['x/y', 'x_y', 'x/y'])).toEqual([
      ['x/y', 'sanitized x_y'],
      ['x_y', 'dropped'],
    ]);
  });

  test('a tool rendered as ask_user is one the headless run leaves out, and says so', () => {
    const renames = geminiToolRenames(['ask_user', 'ask_users', 'write_file']);
    expect([...renames.keys()]).toEqual(['ask_user']);
    expect(reasonFor(renames, 'ask_user')).toContain('outside an interactive session');
    expect(renamed(['ask user'])).toEqual([['ask user', 'dropped']]);
  });

  test('names of object internals are names like any other', () => {
    expect(renamed(['__proto__', 'constructor', 'to string'])).toEqual([
      ['to string', 'sanitized to_string'],
    ]);
  });
});
