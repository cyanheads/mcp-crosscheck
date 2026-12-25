/**
 * @file src/adapters/goose.test.ts
 * Goose adapter tests: the request-body parser against a real Goose 1.64.0
 * request captured 2026-12-25 from the bundled fixture server, what the adapter
 * configures and starts, driven through a fake installed `goose` that posts to
 * the real loopback intercept, Goose's own reason for a server it left out, and
 * the rename model pinned to names measured against Goose 1.64.0. The flow
 * around them is covered in capture-adapter.test.ts and client-source.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURE_TOOLS } from '../../tests/fixture-server/tools.js';
import { FIXTURE_GROUND_TRUTH, loadFixture } from '../../tests/helpers/captured-fixtures.js';
import { type FakeClient, fakeCaptureClient, jsonPost } from '../../tests/helpers/fake-clients.js';
import {
  adapterHarness,
  type CaptureCall,
  installedExec,
  managed,
} from '../../tests/helpers/fake-exec.js';
import { compareSurface } from '../invariants.js';
import type { AdapterContext, ToolRename } from '../types.js';
import { type Exec, nodeExec } from '../util/exec.js';
import { gooseAdapter, gooseToolRenames, surfaceFromGooseBody } from './goose.js';

const { context, workDir } = adapterHarness('crosscheck-goose-');

/** One Chat Completions tool entry, as Goose sends it. */
const entry = (name: string, parameters: unknown = { type: 'object' }) => ({
  function: { description: null, name, parameters, strict: false },
  type: 'function',
});

describe('surfaceFromGooseBody', () => {
  const fixture = loadFixture('goose-request.json') as { tools: unknown[] };
  const surface = surfaceFromGooseBody(fixture);

  test("reads the target's tools and none of Goose's own, prefixed or bare", () => {
    expect(Object.keys(fixture)).toEqual(['tools']);
    expect(fixture.tools).toHaveLength(9);
    expect(surface?.tools.map((tool) => tool.name).sort()).toEqual(
      FIXTURE_TOOLS.map((tool) => tool.name).sort(),
    );
  });

  test('records only the observed collapse of a nullable type', () => {
    expect(compareSurface(FIXTURE_GROUND_TRUTH, surface ?? { tools: [] })).toEqual([
      expect.objectContaining({
        evidence: { from: 'null|string', kind: 'property-retyped', to: 'string' },
        path: 'typed_edges.nullable_note',
        rule: 'property-retyped',
        severity: 'fail',
      }),
    ]);
  });

  test("a server tool named like one of Goose's own, or like the prefix, is still told apart", () => {
    const parsed = surfaceFromGooseBody({
      tools: [entry('shell'), entry('target__shell'), entry('target__target__shell')],
    });
    expect(parsed?.tools.map((tool) => tool.name)).toEqual(['shell', 'target__shell']);
  });

  test('returns null without a target__ entry', () => {
    expect(surfaceFromGooseBody({ tools: [entry('shell'), entry('apps__target')] })).toBeNull();
    expect(surfaceFromGooseBody({ tools: [] })).toBeNull();
    expect(surfaceFromGooseBody({})).toBeNull();
    expect(surfaceFromGooseBody(null)).toBeNull();
  });

  test('keeps returning the readable tools of a body that also holds an unreadable one', () => {
    const parsed = surfaceFromGooseBody({
      tools: [entry('target__echo'), entry('target__broken', 'not a schema')],
    });
    expect(parsed?.tools.map((tool) => tool.name)).toEqual(['echo']);
  });
});

/** An installed `goose` reporting 1.64.0 as the real one does, whose launch is `spawn`. */
const gooseExec = (spawn: Exec['spawn'], calls: CaptureCall[] = []): Exec =>
  installedExec(spawn, { stdout: ' 1.64.0\n' }, calls);

/** Fake `goose run`: reads its configuration where Goose does, then sends its title request and `body`. */
function fakeGoose(body: unknown): FakeClient {
  return fakeCaptureClient(
    (_args, { env }) => ({
      config: readFileSync(join(env?.GOOSE_PATH_ROOT ?? '', 'config', 'config.yaml'), 'utf8'),
      origin: env?.OPENAI_HOST ?? '',
    }),
    (origin) =>
      [{ messages: [] }, body].map((sent) => [`${origin}/v1/chat/completions`, jsonPost(sent)]),
  );
}

async function runWithBody(body: unknown, overrides: Partial<AdapterContext> = {}) {
  const calls: CaptureCall[] = [];
  const fake = fakeGoose(body);
  const result = await gooseAdapter.run(context(gooseExec(fake.spawn, calls), overrides));
  return { calls, fake, result };
}

/** A fake `goose` that has printed `stderr` by the time it sends a request without the target's tools. */
function runLeavingOut(stderr: string, overrides: Partial<AdapterContext> = {}) {
  const fake = fakeGoose({ tools: [entry('shell')] });
  const exec = gooseExec((command, args, options) => ({
    ...fake.spawn(command, args, options),
    stderrTail: () => stderr,
  }));
  return gooseAdapter.run(context(exec, overrides));
}

/** A variable as Goose's configuration refers to it. */
const reference = (variable: string) => `\${${variable}}`;

describe('goose', () => {
  const TARGET_TOOLS = { tools: [entry('shell'), entry('target__echo_message')] };

  test('ok: a stdio target is the one configured extension of an isolated, headless goose', async () => {
    const { calls, fake, result } = await runWithBody(TARGET_TOOLS);
    expect([result.status, result.resolvedVersion]).toEqual(['ok', '1.64.0']);
    expect(result.surface?.tools.map((tool) => tool.name)).toEqual(['echo_message']);
    expect([fake.command(), ...fake.args()]).toEqual([
      'goose',
      'run',
      '--no-session',
      '-t',
      'ping',
    ]);
    expect(JSON.parse(fake.config())).toEqual({
      extensions: {
        target: {
          args: ['server.js'],
          cmd: 'node',
          description: '',
          enabled: true,
          name: 'target',
          timeout: 5,
          type: 'stdio',
        },
      },
    });
    const { env, inheritEnv } = fake.options();
    const origin = `http://127.0.0.1:${fake.port()}`;
    expect(inheritEnv).toBe(false);
    expect(env).toEqual(
      expect.objectContaining({
        GOOSE_DISABLE_KEYRING: '1',
        GOOSE_MODEL: 'crosscheck-stub',
        GOOSE_PATH_ROOT: join(env?.HOME ?? '', 'goose'),
        GOOSE_PROVIDER: 'openai',
        GOOSE_TELEMETRY_ENABLED: 'false',
        HTTPS_PROXY: origin,
        OPENAI_API_KEY: 'mcp-crosscheck-dummy',
        OPENAI_HOST: origin,
      }),
    );
    expect(env?.HOME).toStartWith(workDir());
    // Asking for the version writes a log too, so it is asked from the same throwaway directory.
    expect(calls.map(({ args, command, options }) => [command, args, options.env])).toEqual([
      ['goose', ['--version'], { GOOSE_PATH_ROOT: env?.GOOSE_PATH_ROOT as string }],
    ]);
  });

  test("ok: an HTTP target's URL and header values reach goose only through variables", async () => {
    const url = `http://127.0.0.1:8901/mcp?a=$MCP_CROSSCHECK_TARGET_HEADER_0&b=${reference('HOME')}`;
    const { fake, result } = await runWithBody(TARGET_TOOLS, {
      target: { headers: { 'X-One': 'first$HOME', 'X-Two': 'second' }, kind: 'http', url },
    });
    expect(result.status).toBe('ok');
    expect(JSON.parse(fake.config())).toEqual({
      extensions: {
        target: {
          description: '',
          enabled: true,
          env_keys: ['MCP_CROSSCHECK_TARGET_HEADER_0', 'MCP_CROSSCHECK_TARGET_HEADER_1'],
          envs: { MCP_CROSSCHECK_TARGET_URL: url },
          headers: {
            'X-One': reference('MCP_CROSSCHECK_TARGET_HEADER_0'),
            'X-Two': reference('MCP_CROSSCHECK_TARGET_HEADER_1'),
          },
          name: 'target',
          timeout: 5,
          type: 'streamable_http',
          uri: reference('MCP_CROSSCHECK_TARGET_URL'),
        },
      },
    });
    expect(fake.options().env).toEqual(
      expect.objectContaining({
        MCP_CROSSCHECK_TARGET_HEADER_0: 'first$HOME',
        MCP_CROSSCHECK_TARGET_HEADER_1: 'second',
      }),
    );
    expect(fake.args().join(' ')).not.toContain('first');
  });

  test("the extension's timeout follows the run's, in whole seconds", async () => {
    for (const [timeoutMs, seconds] of [
      [5_000, 5],
      [5_000.5, 6],
      [2_147_483_647, 2_147_484],
    ] as const) {
      const { fake } = await runWithBody(TARGET_TOOLS, { timeoutMs });
      expect(JSON.parse(fake.config()).extensions.target.timeout).toBe(seconds);
    }
  });

  test('adapter-broken: a pin the installed goose does not match, without starting it', async () => {
    const result = await gooseAdapter.run(
      context(
        gooseExec(() => {
          throw new Error('a mismatched pin must not start goose');
        }),
        { pins: { goose: '1.63.0' } },
      ),
    );
    expect([result.status, result.resolvedVersion, result.statusDetail]).toEqual([
      'adapter-broken',
      '1.64.0',
      'the installed goose 1.64.0 does not match requested pin 1.63.0',
    ]);
  });

  test('adapter-broken: no goose on PATH names the program and what provides it', async () => {
    // Real spawning, with a PATH that holds no goose, so the runtime's own ENOENT is what classifies.
    const noGooseOnPath: Exec = {
      capture: (command, args, options) =>
        nodeExec.capture(command, args, {
          ...options,
          env: { PATH: workDir() },
          inheritEnv: false,
        }),
      spawn: () => {
        throw new Error('a missing executable must not spawn');
      },
    };
    const result = await gooseAdapter.run(context(noGooseOnPath));
    expect([result.status, result.resolvedVersion]).toEqual(['adapter-broken', null]);
    expect(result.statusDetail).toStartWith(
      'goose could not start — goose is not on PATH; it is the command-line program of the Goose agent (Homebrew: block-goose-cli)',
    );
  });

  test('adapter-broken: a goose too old for the command line, in its own words', async () => {
    // What the installed Goose 1.0.5 prints.
    const stderr =
      "error: unexpected argument '--no-session' found\n\nUsage: goose run [OPTIONS]\n\nFor more information, try '--help'.\n";
    const result = await gooseAdapter.run(
      context(installedExec(() => managed({ exited: true, stderr }), { stdout: '1.0.5\n' })),
    );
    expect([result.status, result.resolvedVersion, result.statusDetail]).toEqual([
      'adapter-broken',
      '1.0.5',
      "goose exited before issuing a tools-bearing model request — error: unexpected argument '--no-session' found Usage: goose run [OPTIONS] For more information, try '--help'.",
    ]);
  });

  test('capture-failure: a target__ entry that cannot be read, even beside a readable one', async () => {
    const { result } = await runWithBody({
      tools: [...TARGET_TOOLS.tools, entry('target__files_read', []), entry('apps__x', [])],
    });
    expect([result.status, result.surface, result.statusDetail]).toEqual([
      'capture-failure',
      null,
      'model request captured but 1 MCP tool entry in it could not be read: "target__files_read"',
    ]);
  });
});

describe('a server goose left out', () => {
  const START_LIMIT =
    'goose gives a server 10 s to answer its first request, whatever --timeout says';
  const NO_NOTICE =
    "model request captured but it carried none of the server's tools — goose printed no notice that the server failed to start, so its tools/list may have failed";
  /** Goose's notice, between the lines it prints around it. */
  const notice = (extension: string, error: string) =>
    `    __( O)>  ● new session · openai crosscheck-stub\n     L L     goose is ready\n  ⚠ Failed to start extension '${extension}' (${error}), continuing without it\n    Hint: ask goose to help debug the '${extension}' extension\n`;

  test("the marker's detail is goose's own reason, on however many lines, and its start limit", async () => {
    // What Goose 1.64.0 prints for a server that exits 3 at once.
    const error =
      'MCP stdio discovery failed (MCP stdio handshake failed (connection closed: discover response), stderr = boom: no database\n). Restart with legacy initialize failed (MCP stdio handshake failed (connection closed: initialize response), stderr = boom: no database\n)';
    const result = await runLeavingOut(notice('target', error));
    expect([result.status, result.surface]).toEqual(['ok', { tools: [] }]);
    expect(result.emptyCapture?.detail).toBe(
      `goose could not start the server and went on without it — MCP stdio discovery failed (MCP stdio handshake failed (connection closed: discover response), stderr = boom: no database ). Restart with legacy initialize failed (MCP stdio handshake failed (connection closed: initialize response), stderr = boom: no database ); ${START_LIMIT}`,
    );
  });

  test('a header value a server echoed into its reason is redacted', async () => {
    const result = await runLeavingOut(notice('target', 'HTTP 401: rejected s3cret'), {
      redact: (text) => text.replaceAll('s3cret', '[redacted]'),
    });
    expect(result.emptyCapture?.detail).toBe(
      `goose could not start the server and went on without it — HTTP 401: rejected [redacted]; ${START_LIMIT}`,
    );
  });

  test("without a notice about the target, another extension's is not taken for its reason", async () => {
    for (const stderr of ['', notice('apps', 'broken'), "Failed to start extension 'target' ("]) {
      expect((await runLeavingOut(stderr)).emptyCapture?.detail).toBe(NO_NOTICE);
    }
  });

  test('a capture that holds the tools stays as it is, whatever goose printed', async () => {
    const fake = fakeGoose({ tools: [entry('target__echo')] });
    const result = await gooseAdapter.run(
      context(
        gooseExec((command, args, options) => ({
          ...fake.spawn(command, args, options),
          stderrTail: () => notice('target', 'broken'),
        })),
      ),
    );
    expect([result.status, result.statusDetail, result.emptyCapture]).toEqual([
      'ok',
      null,
      undefined,
    ]);
  });
});

describe('goose rename model', () => {
  const hashed = (rendered: string): ToolRename => ({
    change: 'hashed',
    kind: 'renamed',
    rendered,
  });

  test('Goose 1.64.0: names outside [a-zA-Z0-9_-] or past 64 characters once prefixed carry a hash; the rest render as they are', () => {
    // Each pair is an advertised name and what Goose 1.64.0 sent for it, less `target__`.
    const measured: [string, string][] = [
      ['a.b', 'a_b_87079f80'],
      ['ns/tool', 'ns_tool_70ea65c8'],
      ['with space', 'with_space_f665ac1d'],
      ['colon:x', 'colon_x_6b379bb6'],
      ['日本', '___92c83b16'],
      ['😀x', '_x_3da99329'],
      ['tool.', 'tool__d8912cc0'],
      ['x'.repeat(57), `${'x'.repeat(47)}_df042d32`],
      [`${'z'.repeat(64)}A`, `${'z'.repeat(47)}_db03174d`],
      [`${'z'.repeat(64)}B`, `${'z'.repeat(47)}_0d62e20d`],
      // Past one 1,024-byte BLAKE3 chunk: two chunks, then two of `é`'s two bytes each, then five.
      ['q'.repeat(1100), `${'q'.repeat(47)}_3a31be39`],
      ['é'.repeat(600), `${'_'.repeat(47)}_f4ddc149`],
      ['r'.repeat(5000), `${'r'.repeat(47)}_60a54dea`],
    ];
    const verbatim = [
      'plain',
      'a_b',
      'a-b',
      'double__underscore',
      'UPPER',
      '_lead',
      'trail_',
      '9start',
      '__proto__',
      'target__shell',
      'x'.repeat(56),
    ];
    const names = measured.map(([name]) => name);
    expect([...gooseToolRenames([...names, ...verbatim])]).toEqual(
      measured.map(([name, rendered]) => [name, hashed(rendered)]),
    );
  });

  test('two names that differ only in the replaced character stay two tools', () => {
    const renames = gooseToolRenames(['db.query', 'db/query', 'db_query']);
    const rendered = ['db.query', 'db/query'].map((name) => renames.get(name));
    expect(rendered.map((rename) => rename?.kind)).toEqual(['renamed', 'renamed']);
    expect(rendered[0]).not.toEqual(rendered[1] as ToolRename);
    expect(renames.has('db_query')).toBe(false);
  });

  test("Goose 1.64.0: a tool advertised under another's hashed name collides with it, and the first listed wins", () => {
    expect([...gooseToolRenames(['a.b', 'a_b_87079f80'])]).toEqual([
      ['a.b', hashed('a_b_87079f80')],
      [
        'a_b_87079f80',
        {
          kind: 'dropped',
          reason:
            '"a.b", listed before it, also renders as "a_b_87079f80", and Goose keeps only the first',
        },
      ],
    ]);
    expect([...gooseToolRenames(['a_b_87079f80', 'a.b'])]).toEqual([
      [
        'a.b',
        {
          kind: 'dropped',
          reason:
            '"a_b_87079f80", listed before it, also renders as "a_b_87079f80", and Goose keeps only the first',
        },
      ],
    ]);
  });

  test('Goose 1.64.0: a name holding a Unicode Tag character is dropped; its neighbors in Unicode are not', () => {
    const reason = 'its name holds an invisible Unicode Tag character, and Goose skips such a tool';
    for (const tag of ['\u{E0000}', '\u{E0041}', '\u{E007F}']) {
      expect([...gooseToolRenames([`ta${tag}g`])]).toEqual([
        [`ta${tag}g`, { kind: 'dropped', reason }],
      ]);
    }
    for (const other of ['\u{DFFFF}', '\u{E0080}']) {
      expect(gooseToolRenames([`ta${other}g`]).get(`ta${other}g`)?.kind).toBe('renamed');
    }
  });

  test('a repeated name is one tool, not a collision, and an empty list renames nothing', () => {
    expect([...gooseToolRenames(['a.b', 'plain', 'a.b'])]).toEqual([
      ['a.b', hashed('a_b_87079f80')],
    ]);
    expect(gooseToolRenames([]).size).toBe(0);
  });

  test('the adapter carries the exported model as its rename hook', () => {
    expect(gooseAdapter.toolRenames).toBe(gooseToolRenames);
  });
});
