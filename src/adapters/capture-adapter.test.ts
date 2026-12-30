/**
 * @file src/adapters/capture-adapter.test.ts
 * The flow every capture-only adapter runs through, driven by a stand-in
 * client: how each ending is classified and worded, what the client is started
 * with, what is saved, and that nothing outlives the run. An adapter's own tests
 * then prove only its configuration, command line, and reader.
 */
import { describe, expect, test } from 'bun:test';
import { spawn as spawnChild } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fakeCaptureClient, jsonPost } from '../../tests/helpers/fake-clients.js';
import { adapterHarness, managed, NPM_INSTALL_FAILURE } from '../../tests/helpers/fake-exec.js';
import { createRedactor } from '../redact.js';
import type { AdapterContext } from '../types.js';
import { createNodeExec, type Exec } from '../util/exec.js';
import { type CaptureClient, type CaptureSetup, captureAdapter } from './capture-adapter.js';
import { bodyTools, readPrefixedTools } from './captured-tools.js';

const { context, workDir } = adapterHarness('crosscheck-capture-adapter-');

/** A client named `goose` that reads flat `t_` tools and is told the intercept by `--url`. */
const CLIENT: CaptureClient = {
  launch: ({ origin }) => ({ args: ['run', '--url', origin] }),
  name: 'goose',
  read: (body) => readPrefixedTools(bodyTools(body), { prefix: 't_', schemaKey: 'parameters' }),
  source: () =>
    Promise.resolve({
      client: {
        args: ['-y', 'client@1.2.3'],
        command: 'runner',
        env: {},
        missing: 'runner is not on PATH; it ships with the client',
        version: '1.2.3',
      },
      kind: 'resolved',
    }),
};
const ECHO_BODY = { tools: [{ name: 'shell' }, { name: 't_echo', parameters: {} }] };
const CAPTURE_ONLY = { attempted: false, detail: 'goose adapter is capture-only', ok: null };

/** A fake of that client posting `bodies` to the intercept. */
const posting = (bodies: unknown[]) =>
  fakeCaptureClient(
    (args) => ({ config: '', origin: args[args.indexOf('--url') + 1] ?? '' }),
    (origin) => bodies.map((body) => [`${origin}/v1/x`, jsonPost(body)]),
  );

/** An exec seam that only starts the client: finding it is the source's part. */
const spawning = (spawn: Exec['spawn']): Exec => ({
  capture: () => {
    throw new Error('the flow itself runs no command');
  },
  spawn,
});

const run = (
  spawn: Exec['spawn'],
  client: Partial<CaptureClient> = {},
  overrides: Partial<AdapterContext> = {},
) => captureAdapter({ ...CLIENT, ...client }).run(context(spawning(spawn), overrides));

describe('captureAdapter', () => {
  test('is an opt-in adapter that saves <name>.request.json and takes any target unless the client says otherwise', () => {
    const adapter = captureAdapter(CLIENT);
    expect([adapter.name, adapter.optIn, adapter.artifact]).toEqual([
      'goose',
      true,
      'goose.request.json',
    ]);
    expect(adapter).not.toHaveProperty('toolRenames');
    const http = { kind: 'http', url: 'http://h/mcp' } as const;
    expect(adapter.supports(http)).toBe(true);

    const toolRenames = () => new Map();
    const limited = captureAdapter({ ...CLIENT, supports: () => 'stdio only', toolRenames });
    expect(limited.supports(http)).toBe('stdio only');
    expect(limited.toolRenames).toBe(toolRenames);
  });

  test('a capture is ok, with the tools the client read out of it', async () => {
    const fake = posting([{ model: 'no tools yet' }, ECHO_BODY]);
    expect(await run(fake.spawn)).toEqual({
      adapter: 'goose',
      canary: CAPTURE_ONLY,
      durationMs: expect.any(Number),
      resolvedVersion: '1.2.3',
      status: 'ok',
      statusDetail: null,
      surface: { tools: [expect.objectContaining({ name: 'echo' })] },
    });
    expect(fake.killed()).toBe(1);
  });

  test("a capture with no MCP tools is ok and empty, marked with the default wording or the client's own", async () => {
    const bodies = [{ tools: [{ name: 'shell' }] }];
    const result = await run(posting(bodies).spawn);
    expect([result.status, result.statusDetail, result.surface, result.canary]).toEqual([
      'ok',
      null,
      { tools: [] },
      CAPTURE_ONLY,
    ]);
    expect(result.emptyCapture).toEqual({
      detail:
        'model request captured but it carried no MCP tools — the server may have failed to start under goose',
    });
    const own = await run(posting(bodies).spawn, { emptyCapture: 'goose skipped the extension' });
    expect([own.status, own.emptyCapture]).toEqual([
      'ok',
      { detail: 'goose skipped the extension' },
    ]);
  });

  test("the client's own wording can quote what it had printed, with header values already redacted", async () => {
    const printing = (body: unknown): Exec['spawn'] => {
      const fake = posting([body]);
      return (command, args, options) => ({
        ...fake.spawn(command, args, options),
        stderrTail: () => 'skipped t: refused hush-1',
      });
    };
    const client = { emptyCapture: (stderr: string) => `goose says: ${stderr}` };
    const redacting = { redact: createRedactor(['hush-1']) };
    const empty = await run(printing({ tools: [{ name: 'shell' }] }), client, redacting);
    expect([empty.status, empty.emptyCapture?.detail]).toEqual([
      'ok',
      'goose says: skipped t: refused [REDACTED]',
    ]);
    expect(await run(printing(ECHO_BODY), client, redacting)).not.toHaveProperty('emptyCapture');
  });

  test('an unreadable MCP entry is a capture-failure naming each, even beside a readable one', async () => {
    const one = await run(posting([{ tools: [{ name: 't_a', parameters: 1 }] }]).spawn);
    expect([one.status, one.surface, one.canary, one.emptyCapture, one.statusDetail]).toEqual([
      'capture-failure',
      null,
      null,
      undefined,
      'model request captured but 1 MCP tool entry in it could not be read: "t_a"',
    ]);
    const bad = [
      { name: 't_a', parameters: 1 },
      { description: 1, name: 't_b' },
    ];
    const two = await run(posting([{ tools: [...ECHO_BODY.tools, ...bad] }]).spawn);
    expect([two.status, two.statusDetail]).toEqual([
      'capture-failure',
      'model request captured but 2 MCP tool entries in it could not be read: "t_a", "t_b"',
    ]);
  });

  test('no tools-bearing request within the budget is a handshake-failure', async () => {
    const fake = posting([{ model: 'never any tools' }]);
    const result = await run(fake.spawn, {}, { timeoutMs: 300 });
    expect([result.status, result.statusDetail, result.surface]).toEqual([
      'handshake-failure',
      'no tools-bearing model request captured within 300ms',
      null,
    ]);
    expect(fake.killed()).toBe(1);
  });

  const EXITED = 'goose exited before issuing a tools-bearing model request — ';
  const ENDINGS: [string, Parameters<typeof managed>[0], string][] = [
    [
      'what it printed on stderr',
      { exited: true, stderr: 'startup failed' },
      `${EXITED}startup failed`,
    ],
    [
      'stdout, when stderr is blank',
      { exited: true, stderr: ' \n', stdout: 'Not logged in' },
      `${EXITED}Not logged in`,
    ],
    [
      'stderr over stdout',
      { exited: true, stderr: 'the reason', stdout: 'a banner' },
      `${EXITED}the reason`,
    ],
    ['its exit code, when it printed nothing', { exited: true }, `${EXITED}exit code 1`],
    [
      'the last error in long output',
      { exited: true, stderr: NPM_INSTALL_FAILURE },
      expect.stringMatching(/^goose exited before .*npm ERR! code E404/),
    ],
    [
      'a missing command, with what provides it',
      { spawnErrorCode: 'ENOENT', stderr: 'Error: spawn runner ENOENT' },
      'goose could not start — runner is not on PATH; it ships with the client (Error: spawn runner ENOENT)',
    ],
    [
      'the spawn error code, when it carries no text',
      { spawnErrorCode: 'EACCES' },
      'goose could not start — spawn failed with EACCES',
    ],
  ];
  for (const [name, ending, detail] of ENDINGS) {
    test(`a client that exits first is adapter-broken, explained by ${name}`, async () => {
      let killed = 0;
      const result = await run(() => managed({ ...ending, onKill: () => (killed += 1) }));
      expect([result.status, result.statusDetail, result.surface, killed]).toEqual([
        'adapter-broken',
        detail,
        null,
        1,
      ]);
      expect(result.neverStarted).toBe(ending.spawnErrorCode === undefined ? undefined : true);
    });
  }

  test('a command missing from PATH, through the real seam, is named with what provides it', async () => {
    const missing = join(workDir(), 'no-such-runner');
    const real = createNodeExec({
      spawn: (_command, args, options) => spawnChild(missing, args, options),
    });
    const { status, statusDetail } = await run(real.spawn);
    expect(status).toBe('adapter-broken');
    expect(statusDetail).toStartWith(
      'goose could not start — runner is not on PATH; it ships with the client (',
    );
    expect(statusDetail).toContain('ENOENT');
  });

  test('a spawn the OS refuses outright, through the real seam, keeps the spawn error text', async () => {
    const real = createNodeExec({
      spawn: () => {
        throw Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG', syscall: 'spawn' });
      },
    });
    const { status, statusDetail } = await run(real.spawn);
    expect([status, statusDetail]).toEqual([
      'adapter-broken',
      'goose could not start — Error: spawn E2BIG',
    ]);
  });

  test('a client ended by a signal says which', async () => {
    const result = await run(() => ({
      ...managed({}),
      exited: Promise.resolve({ code: null, signal: 'SIGABRT' }),
    }));
    expect(result.statusDetail).toBe(`${EXITED}ended by SIGABRT`);
  });

  test('an exit the client explains as a failed server connection is a handshake-failure in its words', async () => {
    const seen: string[] = [];
    const handshakeFailure = (stderr: string) => {
      seen.push(stderr);
      return /server failed: .*/.exec(stderr)?.[0] ?? null;
    };
    const refused = await run(
      () => managed({ exited: true, stderr: 'banner\nserver failed: no database\ntrace' }),
      { handshakeFailure },
    );
    expect([refused.status, refused.statusDetail, refused.surface, refused.canary]).toEqual([
      'handshake-failure',
      'goose exited because it could not connect to the server — server failed: no database',
      null,
      null,
    ]);
    const other = await run(() => managed({ exited: true, stderr: 'bad flag' }), {
      handshakeFailure,
    });
    expect([other.status, other.statusDetail]).toEqual(['adapter-broken', `${EXITED}bad flag`]);
    expect(seen).toEqual(['banner\nserver failed: no database\ntrace', 'bad flag']);
    // A command that never started did not try the server.
    const missing = await run(
      () => managed({ spawnErrorCode: 'ENOENT', stderr: 'server failed: x' }),
      { handshakeFailure },
    );
    expect(missing.status).toBe('adapter-broken');
  });

  test('a client its source cannot find is adapter-broken without a launch', async () => {
    const result = await run(
      () => {
        throw new Error('an unavailable client must not start');
      },
      {
        source: () =>
          Promise.resolve({ detail: 'no such release', kind: 'unavailable', version: '9.9.9' }),
      },
    );
    expect([result.status, result.statusDetail, result.resolvedVersion]).toEqual([
      'adapter-broken',
      'no such release',
      '9.9.9',
    ]);
    expect(result.neverStarted).toBe(true);
  });
});

describe('captureAdapter: what the client is started with', () => {
  test("the source's command line, then the adapter's arguments, in the scratch directory with nothing inherited", async () => {
    const { signal } = new AbortController();
    const fake = posting([ECHO_BODY]);
    await run(fake.spawn, {}, { signal });
    expect(fake.command()).toBe('runner');
    expect(fake.args()).toEqual([
      '-y',
      'client@1.2.3',
      'run',
      '--url',
      `http://127.0.0.1:${fake.port()}`,
    ]);
    const { cwd, inheritEnv, signal: handed } = fake.options();
    expect([cwd, inheritEnv, handed]).toEqual([workDir(), false, signal]);
  });

  test("none of the caller's own proxies, npm settings, or keys reach it", async () => {
    const ambient = {
      HTTP_PROXY: 'http://proxy.invalid:3128',
      HTTPS_PROXY: 'http://proxy.invalid:3128',
      // Keeps the fake client's own loopback requests off the ambient proxy.
      NO_PROXY: '127.0.0.1',
      npm_config_userconfig: '/caller/.npmrc',
      OPENAI_API_KEY: 'sk-ambient',
    };
    const saved = Object.fromEntries(Object.keys(ambient).map((key) => [key, process.env[key]]));
    Object.assign(process.env, ambient);
    try {
      const fake = posting([ECHO_BODY]);
      await run(fake.spawn);
      expect(Object.keys(fake.options().env ?? {}).sort()).toEqual([
        'ALL_PROXY',
        'HOME',
        'HTTPS_PROXY',
        'HTTP_PROXY',
        'NO_PROXY',
        'PATH',
        'TEMP',
        'TMP',
        'TMPDIR',
        'USERPROFILE',
        'all_proxy',
        'http_proxy',
        'https_proxy',
        'no_proxy',
      ]);
      expect(JSON.stringify(fake.options().env)).not.toContain('proxy.invalid');
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('the adapter and the source add names, and neither can open the fence', async () => {
    const fake = posting([ECHO_BODY]);
    const source: CaptureClient['source'] = async (request) => {
      const resolution = await CLIENT.source(request);
      if (resolution.kind === 'unavailable') return resolution;
      const env = { FROM_SOURCE: '1', HTTP_PROXY: 'http://elsewhere', SHARED: 'source' };
      return { ...resolution, client: { ...resolution.client, env } };
    };
    await run(fake.spawn, {
      launch: ({ home, origin }) => ({
        args: ['--url', origin],
        env: { CLIENT_HOME: home, HOME: '/elsewhere', NO_PROXY: '*', SHARED: 'adapter' },
      }),
      source,
    });
    const env = fake.options().env ?? {};
    const origin = `http://127.0.0.1:${fake.port()}`;
    expect(env).toMatchObject({
      FROM_SOURCE: '1',
      HTTPS_PROXY: origin,
      HTTP_PROXY: origin,
      NO_PROXY: '127.0.0.1,localhost,::1',
      PATH: process.env.PATH as string,
      SHARED: 'adapter',
    });
    expect(env.HOME).toBe(env.CLIENT_HOME as string);
    expect(env.HOME).toStartWith(workDir());
  });

  test('its HOME and TMPDIR exist inside the scratch directory, and the source gets the same HOME', async () => {
    const homes: string[] = [];
    let found: [string, boolean][] = [];
    const fake = posting([ECHO_BODY]);
    await run(
      (command, args, options) => {
        const { HOME = '', TMPDIR = '' } = options.env ?? {};
        found = [HOME, TMPDIR].map((path) => [dirname(path), existsSync(path)]);
        homes.push(HOME);
        return fake.spawn(command, args, options);
      },
      {
        source: (request) => {
          homes.push(request.home);
          return CLIENT.source(request);
        },
      },
    );
    expect(found).toEqual([
      [workDir(), true],
      [workDir(), true],
    ]);
    expect(homes[0]).toBe(homes[1] as string);
    // Clients put Unix sockets here, whose whole path some platforms cap at 104 bytes.
    const { TMPDIR = '' } = fake.options().env ?? {};
    expect(TMPDIR.length - workDir().length).toBeLessThanOrEqual('/t-XXXXXX'.length);
  });

  test("the adapter configures it from the target, the headers' variables, and the run's timeout", async () => {
    const setups: CaptureSetup[] = [];
    const fake = posting([ECHO_BODY]);
    const target = {
      headers: { 'X-Key': 'secret-value' },
      kind: 'http',
      url: 'https://mcp.example.com/mcp',
    } as const;
    await run(
      fake.spawn,
      {
        launch: (setup) => {
          setups.push(setup);
          return CLIENT.launch(setup);
        },
      },
      { target, timeoutMs: 7_000 },
    );
    expect(setups).toEqual([
      {
        headers: [{ name: 'X-Key', variable: 'MCP_CROSSCHECK_TARGET_HEADER_0' }],
        home: fake.options().env?.HOME as string,
        origin: `http://127.0.0.1:${fake.port()}`,
        target,
        timeoutMs: 7_000,
      },
    ]);
    expect(fake.options().env).toMatchObject({
      MCP_CROSSCHECK_TARGET_HEADER_0: 'secret-value',
      NO_PROXY: '127.0.0.1,localhost,::1,mcp.example.com',
    });
  });

  test("the caller's certificate settings reach it for an HTTPS target alone", async () => {
    const saved = process.env.SSL_CERT_FILE;
    process.env.SSL_CERT_FILE = '/caller/bundle.pem';
    try {
      for (const [url, expected] of [
        ['https://mcp.example.com/mcp', '/caller/bundle.pem'],
        ['http://mcp.example.com/mcp', undefined],
      ] as const) {
        const fake = posting([ECHO_BODY]);
        await run(fake.spawn, {}, { target: { kind: 'http', url } });
        expect(fake.options().env?.SSL_CERT_FILE).toBe(expected);
      }
    } finally {
      if (saved === undefined) delete process.env.SSL_CERT_FILE;
      else process.env.SSL_CERT_FILE = saved;
    }
  });

  test('without a PATH there is nothing to start it from', async () => {
    const saved = process.env.PATH;
    process.env.PATH = '';
    try {
      const result = await run(() => {
        throw new Error('nothing to start');
      });
      expect([result.status, result.statusDetail]).toEqual([
        'adapter-broken',
        'PATH is required to launch goose',
      ]);
    } finally {
      process.env.PATH = saved;
    }
  });
});

describe('captureAdapter: replies, artifacts, and teardown', () => {
  test('a model request is refused with a 401 unless the client needs another answer', async () => {
    const bodies = [{ model: 'no tools yet' }, ECHO_BODY];
    const refused = posting(bodies);
    await run(refused.spawn);
    expect(refused.replies()[0]).toEqual({
      body: '{"error":{"message":"mcp-crosscheck capture complete","type":"auth_error"}}',
      contentType: 'application/json',
      status: 401,
    });
    const answered = posting(bodies);
    await run(answered.spawn, {
      reply: ({ url }) => ({ body: JSON.stringify({ url }), status: 200 }),
    });
    expect(answered.replies()[0]).toEqual({
      body: '{"url":"/v1/x"}',
      contentType: 'application/json',
      status: 200,
    });
  });

  test('the raw request is saved when artifacts are on, readable or not, and only then', async () => {
    const artifactsDir = await mkdtemp(join(workDir(), 'artifacts-'));
    const unreadable = { extra: 'kept', tools: [{ name: 't_a', parameters: 1 }] };
    await run(posting([unreadable]).spawn, {}, { artifactsDir });
    expect(await readdir(artifactsDir)).toEqual(['goose.request.json']);
    expect(JSON.parse(await readFile(join(artifactsDir, 'goose.request.json'), 'utf8'))).toEqual(
      unreadable,
    );

    const unused = await mkdtemp(join(workDir(), 'artifacts-'));
    await run(() => managed({ exited: true }), {}, { artifactsDir: unused });
    expect(await readdir(unused)).toEqual([]);
  });

  test('after a capture the client is killed once, the intercept is closed, and no budget timer is left', async () => {
    const fake = posting([ECHO_BODY]);
    const timeoutMs = 33_333;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const pending = new Set<ReturnType<typeof setTimeout>>();
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const handle = realSetTimeout(...args);
      if (args[1] === timeoutMs) pending.add(handle);
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
      pending.delete(handle as ReturnType<typeof setTimeout>);
      realClearTimeout(handle);
    }) as typeof clearTimeout;
    let pendingAfterCapture = -1;
    await run(fake.spawn, {}, { timeoutMs }).finally(() => {
      pendingAfterCapture = pending.size;
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      for (const handle of pending) realClearTimeout(handle);
    });
    expect(pendingAfterCapture).toBe(0);
    expect(fake.killed()).toBe(1);
    await expect(fetch(`http://127.0.0.1:${fake.port()}/`)).rejects.toThrow();
  });

  test('a configuration that throws, or a spawn that does, propagates with the intercept closed behind it', async () => {
    let origin = '';
    const configuration = run(
      () => {
        throw new Error('never reached');
      },
      {
        launch: (setup) => {
          origin = setup.origin;
          throw new Error('could not write the configuration');
        },
      },
    );
    await expect(configuration).rejects.toThrow('could not write the configuration');
    await expect(fetch(origin)).rejects.toThrow();

    const spawn = run((_command, args) => {
      origin = args.at(-1) ?? '';
      throw new Error('spawn exploded before the child existed');
    });
    await expect(spawn).rejects.toThrow('spawn exploded before the child existed');
    await expect(fetch(origin)).rejects.toThrow();
  });
});

describe('captureAdapter: header values are redacted before a detail is shortened', () => {
  const straddling = 'tok_9f8e7d6c5b4a39281706';
  const tabbed = 'Bearer\tabc123';
  const redact = createRedactor([straddling, tabbed]);
  /** Text whose 400-character excerpt cuts the straddling value in half. */
  const cutText = `${'x'.repeat(390)} ${straddling} tail`;
  const tabText = `error: upstream rejected Authorization ${tabbed}`;

  /** Each excerpt site, driven to report its text. */
  const SITES: [string, (text: string) => ReturnType<typeof run>][] = [
    [
      'an exit explained on stderr',
      (stderr) => run(() => managed({ exited: true, stderr }), {}, { redact }),
    ],
    [
      'an exit explained on stdout',
      (stdout) => run(() => managed({ exited: true, stdout }), {}, { redact }),
    ],
    [
      'a launch that cannot start',
      (stderr) => run(() => managed({ spawnErrorCode: 'EACCES', stderr }), {}, { redact }),
    ],
    [
      'a failed server connection',
      (stderr) =>
        run(
          () => managed({ exited: true, stderr }),
          { handshakeFailure: (text) => text },
          { redact },
        ),
    ],
  ];
  for (const [site, report] of SITES) {
    test(`${site}: a value cut by the excerpt leaves no prefix`, async () => {
      const { statusDetail } = await report(cutText);
      expect(statusDetail).toContain(' [REDACTED');
      expect(statusDetail).not.toContain(straddling.slice(0, 5));
    });

    test(`${site}: a value holding a tab is redacted before whitespace is normalized`, async () => {
      const { statusDetail } = await report(tabText);
      expect(statusDetail).toContain('Authorization [REDACTED]');
      expect(statusDetail).not.toContain('abc123');
    });
  }
});
