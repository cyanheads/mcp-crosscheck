/**
 * @file src/adapters/codex.test.ts
 * Codex adapter tests: the request-body parser against a real Codex CLI
 * 0.147.0 intercepted request captured 2026-08-09, what the adapter configures
 * and starts and how it reads a required server's failure, driven through a fake
 * `codex exec` that posts to the real loopback intercept, and the rename model
 * pinned to names measured against Codex 0.169.0. The flow around them is
 * covered in capture-adapter.test.ts and client-source.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  EXAMPLE_TOOLS,
  exampleGroundTruth,
  loadFixture,
} from '../../tests/helpers/captured-fixtures.js';
import { expectLinearCpuTime } from '../../tests/helpers/cpu-scaling.js';
import { fakeCodexClient } from '../../tests/helpers/fake-clients.js';
import {
  adapterHarness,
  type CaptureCall,
  managed,
  npxExec,
} from '../../tests/helpers/fake-exec.js';
import { compareSurface } from '../invariants.js';
import { renderedToolFromJsonSchema } from '../schema.js';
import type { AdapterContext, AdapterTarget, GroundTruthTool, ToolRenameMap } from '../types.js';
import { codexAdapter, codexToolRenames, surfaceFromCodexBody } from './codex.js';

const { context, workDir } = adapterHarness('crosscheck-codex-');

const ECHO_NAMESPACE = {
  name: 'mcp__target',
  tools: [{ name: 'echo', parameters: { type: 'object' } }],
  type: 'namespace',
};

describe('surfaceFromCodexBody', () => {
  const fixture = loadFixture('codex-request.json');
  const surface = surfaceFromCodexBody(fixture);

  test('the frozen request fixture retains only its parser-relevant tools payload', () => {
    expect(Object.keys(fixture as Record<string, unknown>)).toEqual(['tools']);
  });

  test('unwraps the mcp__ namespace and excludes codex-native tools', () => {
    expect(surface).not.toBeNull();
    expect(surface?.tools.map((tool) => tool.name).sort()).toEqual(EXAMPLE_TOOLS);
  });

  test('keeps types, descriptions, and enum; codex strips minimum/maximum', () => {
    const echo = surface?.tools.find((tool) => tool.name === 'template_echo_message');
    const message = echo?.properties.find((property) => property.name === 'message');
    const mode = echo?.properties.find((property) => property.name === 'mode');
    expect(message?.type).toBe('string');
    expect(message?.description).not.toBeNull();
    expect(mode?.constraints.enum).toBeDefined();

    const catFact = surface?.tools.find((tool) => tool.name === 'template_cat_fact');
    const maxLength = catFact?.properties.find((property) => property.name === 'maxLength');
    expect(maxLength?.constraints.minimum).toBeUndefined();
    expect(maxLength?.constraints.maximum).toBeUndefined();
  });

  test('diff against ground truth yields info-only findings', () => {
    const findings = compareSurface(exampleGroundTruth.tools, surface ?? { tools: [] });
    expect(findings.filter((finding) => finding.severity === 'fail')).toEqual([]);
    expect(findings.every((finding) => finding.rule === 'constraint-dropped')).toBe(true);
  });

  test('parses the older flat mcp__target__ function form', () => {
    const flat = {
      tools: [
        {
          name: 'mcp__target__echo',
          parameters: { properties: { m: { type: 'string' } }, type: 'object' },
          type: 'function',
        },
      ],
    };
    const parsed = surfaceFromCodexBody(flat);
    expect(parsed?.tools[0]?.name).toBe('echo');
  });

  test('codex renders no output surface — its tool entries carry input parameters only', () => {
    expect(surface?.tools.every((tool) => tool.outputProperties === undefined)).toBe(true);
    const findings = compareSurface(exampleGroundTruth.tools, surface ?? { tools: [] });
    expect(findings.some((finding) => finding.rule === 'output-schema-divergence')).toBe(false);
  });

  test('returns null for bodies without MCP tools', () => {
    expect(
      surfaceFromCodexBody({ tools: [{ name: 'exec_command', type: 'function' }] }),
    ).toBeNull();
    expect(surfaceFromCodexBody({})).toBeNull();
    expect(surfaceFromCodexBody('nope')).toBeNull();
  });

  test('keeps returning the readable tools of a body that also holds an unreadable one', () => {
    const parsed = surfaceFromCodexBody({
      tools: [{ ...ECHO_NAMESPACE, tools: [...ECHO_NAMESPACE.tools, { name: 7 }] }],
    });
    expect(parsed?.tools.map((tool) => tool.name)).toEqual(['echo']);
  });
});

/** Run the adapter with the fake `codex exec` posting `bodies`, over the default package-runner answers. */
async function runWithBodies(bodies: unknown[], overrides: Partial<AdapterContext> = {}) {
  const fake = fakeCodexClient(bodies);
  const result = await codexAdapter.run(context(npxExec(fake.spawn), overrides));
  return { fake, result };
}

describe('codex', () => {
  test('supports streamable-http targets', () => {
    expect(
      codexAdapter.supports({ headers: {}, kind: 'http', url: 'https://example.com/mcp' }),
    ).toBe(true);
  });

  test('an MCP namespace with no tools in it is an empty capture', async () => {
    const { result } = await runWithBodies([{ tools: [{ ...ECHO_NAMESPACE, tools: [] }] }]);
    expect([result.status, result.surface, result.emptyCapture]).toEqual([
      'ok',
      { tools: [] },
      {
        detail:
          'model request captured but it carried no MCP tools — the server may have failed to start under codex',
      },
    ]);
  });

  test('ok: the intercepted namespace becomes the rendered surface', async () => {
    const { fake, result } = await runWithBodies([
      {
        tools: [
          { name: 'shell', type: 'function' },
          {
            name: 'mcp__target',
            tools: [
              {
                description: 'Echo.',
                name: 'echo_message',
                parameters: { properties: { message: { type: 'string' } }, type: 'object' },
              },
            ],
            type: 'namespace',
          },
        ],
      },
    ]);
    expect(result.status).toBe('ok');
    expect(result.surface?.tools.map((tool) => tool.name)).toEqual(['echo_message']);
    expect(fake.config()).toBe(`model = "crosscheck-stub"
model_provider = "crosscheck"

[model_providers.crosscheck]
name = "mcp-crosscheck local intercept"
base_url = "http://127.0.0.1:${fake.port()}/v1"
wire_api = "responses"

[mcp_servers.target]
command = "node"
args = ["server.js"]
required = true
startup_timeout_sec = 5
`);
  });

  test('runs @openai/codex through npx, on one release, with CODEX_HOME as its HOME', async () => {
    const calls: CaptureCall[] = [];
    const fake = fakeCodexClient([{ tools: [ECHO_NAMESPACE] }]);
    await codexAdapter.run(context(npxExec(fake.spawn, {}, calls)));
    expect(calls[0]?.args).toEqual(['-y', '@openai/codex@0.147.0-alpha.6.5', '--version']);
    expect([fake.command(), ...fake.args()]).toEqual([
      'npx',
      '-y',
      '@openai/codex@0.147.0-alpha.6.5',
      'exec',
      '--skip-git-repo-check',
      'ping',
    ]);
    const { CODEX_HOME, HOME, HTTPS_PROXY, npm_config_offline } = fake.options().env ?? {};
    // Codex writes to its home even to print its version.
    expect(calls[0]?.options.env).toEqual({ CODEX_HOME: HOME as string });
    expect([CODEX_HOME, HTTPS_PROXY, npm_config_offline]).toEqual([
      HOME as string,
      `http://127.0.0.1:${fake.port()}`,
      'true',
    ]);
  });

  test('the intercept answers every request 200 with an empty JSON object, and the run closes it and kills codex once', async () => {
    const { fake, result } = await runWithBodies([
      { input: 'warm-up' },
      { tools: [ECHO_NAMESPACE] },
    ]);
    expect(result.status).toBe('ok');
    expect(fake.replies()[0]).toEqual({
      body: '{}',
      contentType: 'application/json',
      status: 200,
    });
    expect(fake.killed()).toBe(1);
    await expect(fetch(`http://127.0.0.1:${fake.port()}/v1/responses`)).rejects.toThrow();
  });

  test('a stdio config carries only the command line it was handed and how long to wait for it, as valid TOML', async () => {
    const args = ['/opt/launch target.js', '/tmp/dir with "quotes"/target-launch.json', 'ü\\n'];
    const { fake, result } = await runWithBodies([{ tools: [ECHO_NAMESPACE] }], {
      target: { args, command: '/usr/bin/node', kind: 'stdio' },
    });
    expect(result.status).toBe('ok');
    const parsed = Bun.TOML.parse(fake.config()) as { mcp_servers: Record<string, unknown> };
    expect(parsed.mcp_servers).toEqual({
      target: { args, command: '/usr/bin/node', required: true, startup_timeout_sec: 5 },
    });
  });

  const TARGETS: AdapterTarget[] = [
    { args: ['server.js'], command: 'node', kind: 'stdio' },
    { headers: {}, kind: 'http', url: 'http://127.0.0.1:9000/mcp' },
  ];
  for (const target of TARGETS) {
    test(`codex waits for a ${target.kind} server for as long as the run does, up to the longest timeout`, async () => {
      for (const [timeoutMs, seconds] of [
        [5_000, 5],
        [1_500, 1.5],
        [120_000, 120],
        [2_147_483_647, 2_147_483.647],
      ] as const) {
        const { fake } = await runWithBodies([{ tools: [ECHO_NAMESPACE] }], { target, timeoutMs });
        expect(Bun.TOML.parse(fake.config())).toMatchObject({
          mcp_servers: { target: { required: true, startup_timeout_sec: seconds } },
        });
      }
    });
  }

  test('streamable-http config uses url and environment-backed headers without secrets', async () => {
    const artifactsDir = await mkdtemp(join(workDir(), 'codex-http-artifacts-'));
    const fake = fakeCodexClient([{ tools: [ECHO_NAMESPACE] }]);
    const secret = 'dummy-secret-value';
    try {
      const result = await codexAdapter.run(
        context(npxExec(fake.spawn), {
          artifactsDir,
          target: {
            headers: { Authorization: `Bearer ${secret}`, 'X-Tenant': 'fixture' },
            kind: 'http',
            url: 'http://127.0.0.1:9000/mcp',
          },
        }),
      );
      expect(result.status).toBe('ok');
      expect(fake.config()).toContain('url = "http://127.0.0.1:9000/mcp"');
      expect(fake.config()).toContain(
        'env_http_headers = { "Authorization" = "MCP_CROSSCHECK_TARGET_HEADER_0", "X-Tenant" = "MCP_CROSSCHECK_TARGET_HEADER_1" }',
      );
      expect(fake.config()).not.toContain(secret);
      expect(fake.config()).not.toContain('\nhttp_headers =');
      expect(fake.args().join(' ')).not.toContain(secret);
      expect(fake.options().inheritEnv).toBe(false);
      const proxy = `http://127.0.0.1:${fake.port()}`;
      expect(fake.options().env).toEqual({
        ALL_PROXY: proxy,
        all_proxy: proxy,
        CODEX_HOME: expect.stringContaining(workDir()),
        HOME: expect.stringContaining(workDir()),
        HTTP_PROXY: proxy,
        http_proxy: proxy,
        HTTPS_PROXY: proxy,
        https_proxy: proxy,
        MCP_CROSSCHECK_TARGET_HEADER_0: `Bearer ${secret}`,
        MCP_CROSSCHECK_TARGET_HEADER_1: 'fixture',
        NO_PROXY: '127.0.0.1,localhost,::1',
        no_proxy: '127.0.0.1,localhost,::1',
        npm_config_cache: '/fake/caller/.npm',
        npm_config_offline: 'true',
        npm_config_registry: 'https://registry.npmjs.org/',
        PATH: process.env.PATH as string,
        TEMP: expect.stringContaining(workDir()),
        TMP: expect.stringContaining(workDir()),
        TMPDIR: expect.stringContaining(workDir()),
        USERPROFILE: expect.stringContaining(workDir()),
      });
      expect(await readFile(join(artifactsDir, 'codex.request.json'), 'utf8')).not.toContain(
        secret,
      );
    } finally {
      await rm(artifactsDir, { force: true, recursive: true });
    }
  });

  test('streamable-http without headers writes only the target URL', async () => {
    const { fake, result } = await runWithBodies([{ tools: [ECHO_NAMESPACE] }], {
      target: { headers: {}, kind: 'http', url: 'http://127.0.0.1:9000/mcp' },
    });
    expect(result.status).toBe('ok');
    expect(fake.config()).toContain('[mcp_servers.target]\nurl = "http://127.0.0.1:9000/mcp"\n');
    expect(fake.config()).not.toContain('env_http_headers');
  });
});

describe('codex: a required server that failed', () => {
  /** What `codex exec` logs before it exits 1, around the reason it gives. */
  const exitLog = (opening: string, reason: string) =>
    `${opening}
2026-12-25T16:27:21.759626Z ERROR codex_core::session: Failed to create session: ${reason}
Error: thread/start: thread/start failed: error creating thread: Fatal error: Failed to initialize session: ${reason} (code -32603)
`;
  const FAILED = 'required MCP servers failed to initialize: target:';
  const REASONS: [string, string, string][] = [
    [
      '0.180.0, a server that exits',
      'Reading additional input from stdin. Close stdin to start the turn.',
      `${FAILED} handshaking with MCP server failed: connection closed: initialize response: connection closed: initialize response`,
    ],
    [
      '0.147.0, a server that exits',
      'Reading additional input from stdin...',
      `${FAILED} handshaking with MCP server failed: connection closed: initialize response`,
    ],
    [
      '0.180.0, a server past its startup limit',
      'Reading additional input from stdin. Close stdin to start the turn.',
      `${FAILED} timed out handshaking with MCP server after 499.998417ms: deadline has elapsed`,
    ],
    [
      '0.180.0, a command that does not exist',
      'Reading additional input from stdin. Close stdin to start the turn.',
      `${FAILED} No such file or directory (os error 2)`,
    ],
  ];
  for (const [name, opening, reason] of REASONS) {
    test(`handshake-failure with codex's reason: ${name}`, async () => {
      const result = await codexAdapter.run(
        context(npxExec(() => managed({ exited: true, stderr: exitLog(opening, reason) }))),
      );
      expect([result.status, result.statusDetail]).toEqual([
        'handshake-failure',
        `codex exited because it could not connect to the server — ${reason}`,
      ]);
    });
  }

  test('any other early exit stays adapter-broken', async () => {
    const stderr = 'Error loading config.toml: invalid type: string "x", expected a boolean';
    const result = await codexAdapter.run(
      context(npxExec(() => managed({ exited: true, stderr }))),
    );
    expect([result.status, result.statusDetail]).toEqual([
      'adapter-broken',
      `codex exited before issuing a tools-bearing model request — ${stderr}`,
    ]);
  });
});

describe('codex: unreadable MCP entries', () => {
  const UNREADABLE: [string, unknown[]][] = [
    [
      'a namespaced tool with no string name, beside a readable one',
      [{ ...ECHO_NAMESPACE, tools: [...ECHO_NAMESPACE.tools, { parameters: {} }] }],
    ],
    [
      'a namespaced tool whose parameters are not an object',
      [{ ...ECHO_NAMESPACE, tools: [{ name: 'files_read', parameters: [] }] }],
    ],
    ['a namespace whose tools are not a list', [{ ...ECHO_NAMESPACE, tools: 'echo' }]],
    [
      'a flat mcp__target__ entry with a non-string description',
      [{ description: 3, name: 'mcp__target__echo', type: 'function' }],
    ],
  ];

  for (const [name, tools] of UNREADABLE) {
    test(`capture-failure: ${name}`, async () => {
      const { result } = await runWithBodies([
        { tools: [{ name: 'shell', type: 'function' }, ...tools] },
      ]);
      expect([result.status, result.surface, result.canary, result.emptyCapture]).toEqual([
        'capture-failure',
        null,
        null,
        undefined,
      ]);
      expect(result.statusDetail).toStartWith('model request captured but ');
      expect(result.statusDetail).toContain('could not be read');
    });
  }

  test('the detail names each unreadable entry', async () => {
    const { result } = await runWithBodies([
      {
        tools: [
          {
            ...ECHO_NAMESPACE,
            tools: [{ name: 'good', parameters: {} }, { name: 'bad', parameters: 1 }, 5],
          },
          { name: 'mcp__target__flat', parameters: 'x', type: 'function' },
        ],
      },
    ]);
    expect(result.statusDetail).toBe(
      'model request captured but 3 MCP tool entries in it could not be read: "mcp__target" tool "bad", "mcp__target" entry 2, "mcp__target__flat"',
    );
  });

  test('entries outside the MCP selection are not read at all', async () => {
    const { result } = await runWithBodies([
      {
        tools: [
          { description: 3, name: 'mcp__other__echo', type: 'function' },
          { name: 'shell', parameters: [] },
          ECHO_NAMESPACE,
        ],
      },
    ]);
    expect(result.status).toBe('ok');
    expect(result.surface?.tools.map((tool) => tool.name)).toEqual(['echo']);
  });
});

describe('codex rename model', () => {
  const renames = (names: string[]): ToolRenameMap =>
    codexAdapter.toolRenames?.(names) ?? new Map();
  const IDENTITY = (name: string) => `target\0target\0\0${name}\0${name}`;
  const sha12 = (input: string) => createHash('sha1').update(input).digest('hex').slice(0, 12);

  test('Codex 0.169.0: dotted and kebab-case names are sanitized; a plain name renders as it is', () => {
    expect([...renames(['files.read', 'get-weather', 'plain_tool'])]).toEqual([
      ['files.read', { change: 'sanitized', kind: 'renamed', rendered: 'files_read' }],
      ['get-weather', { change: 'sanitized', kind: 'renamed', rendered: 'get_weather' }],
    ]);
  });

  test('Codex 0.169.0: every tool of a collision group is hashed, the unsanitized one included', () => {
    expect(renames(['files.read', 'files_read'])).toEqual(
      new Map([
        ['files.read', { change: 'hashed', kind: 'renamed', rendered: 'files_read_a5853431b20f' }],
        ['files_read', { change: 'hashed', kind: 'renamed', rendered: 'files_read_2505a6bf744b' }],
      ]),
    );
    const triple = renames(['a-b', 'a.b', 'a_b']);
    expect([...triple.keys()].sort()).toEqual(['a-b', 'a.b', 'a_b']);
    const rendered = [...triple.values()].map((rename) =>
      rename.kind === 'renamed' ? [rename.change, rename.rendered] : [],
    );
    for (const [change, name] of rendered) {
      expect(change).toBe('hashed');
      expect(name).toMatch(/^a_b_[0-9a-f]{12}$/);
    }
    expect(new Set(rendered.map(([, name]) => name)).size).toBe(3);
  });

  test('a repeated name is one tool, not a collision', () => {
    expect([...renames(['files.read', 'files.read'])]).toEqual([
      ['files.read', { change: 'sanitized', kind: 'renamed', rendered: 'files_read' }],
    ]);
  });

  test('Codex 0.169.0: 115 characters fit beside mcp__target; 116 are cut to 102 plus a hash', () => {
    const fits = 'a'.repeat(115);
    const long = `${'b'.repeat(100)}.${'c'.repeat(15)}`;
    const result = renames([fits, long]);
    expect(result.has(fits)).toBe(false);
    const rename = result.get(long);
    expect(rename).toEqual({
      change: 'hashed',
      kind: 'renamed',
      rendered: `${'b'.repeat(100)}_c_${sha12(IDENTITY(long))}`,
    });
    expect(rename?.kind === 'renamed' ? rename.rendered.length : 0).toBe(115);
  });

  test('a hashed name already taken retries with the attempt counter in the hash input', () => {
    const long = 'z'.repeat(116);
    // Sorts before `long` (`_` < `z`) and is exactly what attempt 0 would render it as.
    const taken = `${'z'.repeat(102)}_${sha12(IDENTITY(long))}`;
    expect([...renames([long, taken])]).toEqual([
      [
        long,
        {
          change: 'hashed',
          kind: 'renamed',
          rendered: `${'z'.repeat(102)}_${sha12(`${IDENTITY(long)}\u00001`)}`,
        },
      ],
    ]);
  });

  test('non-ASCII: each Unicode scalar outside [A-Za-z0-9_] becomes one underscore; an empty name becomes one', () => {
    expect(renames(['é.x', '😀x', ''])).toEqual(
      new Map([
        ['é.x', { change: 'sanitized', kind: 'renamed', rendered: '__x' }],
        ['😀x', { change: 'sanitized', kind: 'renamed', rendered: '_x' }],
        ['', { change: 'sanitized', kind: 'renamed', rendered: '_' }],
      ]),
    );
  });

  test('names are claimed in code-point order of their raw identity, not UTF-16 order', () => {
    // U+FF0E sorts before U+1F600 by code point (Rust's byte order) and after it by UTF-16 unit.
    const long = `x．${'z'.repeat(114)}`;
    const claimed = `x_${'z'.repeat(100)}_${sha12(IDENTITY(long))}`;
    // Sanitizes to exactly the name `long` is cut to, so whichever sorts first takes it.
    const rival = `x😀${claimed.slice(2)}`;
    const result = renames([rival, long]);
    expect(result.get(long)).toEqual({ change: 'hashed', kind: 'renamed', rendered: claimed });
    expect(result.get(rival)).toEqual({
      change: 'hashed',
      kind: 'renamed',
      rendered: `${claimed.slice(0, 102)}_${sha12(IDENTITY(rival))}`,
    });
  });

  test('the model costs time linear in a name, whatever its characters', () => {
    // Both scans are one pass over the name with no regex: no input shape can make them backtrack.
    const shapes: ((size: number) => string)[] = [
      (size) => `${'_'.repeat(size - 1)}x`,
      (size) => 'é.'.repeat(size / 2),
      (size) => '😀'.repeat(size / 2),
    ];
    for (const shape of shapes) expectLinearCpuTime(shape, (name) => codexToolRenames([name]));
  }, 0);

  test('the adapter carries the exported model as its rename hook', () => {
    expect(codexAdapter.toolRenames).toBe(codexToolRenames);
  });

  test('a constraint dropped on a renamed tool is reported against its ground-truth path', () => {
    const files: GroundTruthTool = {
      description: 'Read.',
      inputSchema: {
        properties: { path: { maxLength: 9, type: 'string' } },
        type: 'object',
      },
      name: 'files.read',
    };
    const rendered = renderedToolFromJsonSchema('files_read', 'Read.', {
      properties: { path: { type: 'string' } },
      type: 'object',
    });
    const findings = compareSurface([files], { tools: [rendered] }, renames(['files.read']));
    expect(findings.map((finding) => [finding.rule, finding.path, finding.severity])).toEqual([
      ['tool-renamed', 'files.read', 'info'],
      ['constraint-dropped', 'files.read.path', 'info'],
    ]);
  });
});
