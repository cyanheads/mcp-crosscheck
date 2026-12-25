/**
 * @file src/adapters/client-source.test.ts
 * Where a captured client comes from: the npx prime every package-backed
 * adapter shares (registry lookup, version prime, npm settings for an offline
 * launch) and the installed executable, with how each reports a client that
 * cannot run.
 */
import { describe, expect, test } from 'bun:test';
import {
  adapterHarness,
  type CaptureCall,
  EXEC_DEFAULT,
  installedExec,
  npxExec,
} from '../../tests/helpers/fake-exec.js';
import { createRedactor } from '../redact.js';
import type { AdapterContext } from '../types.js';
import type { Exec, ExecResult } from '../util/exec.js';
import { type ClientResolution, installedExecutable, npxPackage } from './client-source.js';

const { context, workDir } = adapterHarness('crosscheck-client-source-');

const never: Exec['spawn'] = () => {
  throw new Error('a client source never launches the client');
};
/** The detail of a source that found no usable client. */
const detailOf = (resolution: ClientResolution): string =>
  resolution.kind === 'unavailable' ? resolution.detail : `resolved: ${resolution.client.command}`;

describe('npxPackage', () => {
  type Answers = Parameters<typeof npxExec>[1];

  async function resolve(
    answers: Answers,
    overrides: Partial<AdapterContext> = {},
    pkg = '@openai/codex',
    options?: Parameters<typeof npxPackage>[1],
  ) {
    const calls: CaptureCall[] = [];
    const exec = npxExec(never, answers, calls);
    const resolution = await npxPackage(
      pkg,
      options,
    )({ ctx: context(exec, overrides), exec, home: '/run/home', name: 'codex' });
    return { calls, commands: calls.map(({ args, command }) => [command, ...args]), resolution };
  }

  test('pinned: one version prime, then the npm settings, all on the pin, in the caller environment', async () => {
    const { calls, commands, resolution } = await resolve({}, { pins: { codex: '1.2.3' } });
    expect(commands).toEqual([
      ['npx', '-y', '@openai/codex@1.2.3', '--version'],
      [
        'npm',
        'config',
        'get',
        'cache',
        'registry',
        'before',
        'min-release-age',
        '@openai:registry',
      ],
    ]);
    for (const { options } of calls) {
      expect([options.cwd, options.env, options.inheritEnv]).toEqual([
        workDir(),
        undefined,
        undefined,
      ]);
    }
    expect(resolution).toEqual({
      client: {
        args: ['-y', '@openai/codex@1.2.3'],
        command: 'npx',
        env: {
          npm_config_cache: '/fake/caller/.npm',
          npm_config_offline: 'true',
          npm_config_registry: 'https://registry.npmjs.org/',
        },
        missing: 'npx is not on PATH; it ships with npm, part of Node.js',
        version: '1.2.3',
      },
      kind: 'resolved',
    });
  });

  test('unpinned: resolves latest once and names that exact release in the prime and the launch', async () => {
    const { commands, resolution } = await resolve(
      { prime: { stdout: 'codex-cli 0.170.0\n' } },
      { pins: {} },
    );
    expect(commands.slice(0, 2)).toEqual([
      ['npm', 'view', '@openai/codex', 'version'],
      ['npx', '-y', '@openai/codex@0.169.0', '--version'],
    ]);
    // The registry's answer is the release both calls run; the prime's output is only a fallback.
    expect(resolution).toMatchObject({
      client: { args: ['-y', '@openai/codex@0.169.0'], version: '0.169.0' },
    });
  });

  test('unpinned with no registry answer: both calls name @latest and the prime reports the version', async () => {
    const { commands, resolution } = await resolve(
      { prime: { stdout: 'codex-cli 0.171.2\n' }, registry: { code: 1, stdout: '' } },
      { pins: {} },
    );
    expect(commands[1]).toEqual(['npx', '-y', '@openai/codex@latest', '--version']);
    expect(resolution).toMatchObject({
      client: { args: ['-y', '@openai/codex@latest'], version: '0.171.2' },
    });
  });

  test('a release-age limit that rules the latest release out: an unpinned run takes the newest one within it, a pinned run fails', async () => {
    const refused = {
      code: 1,
      stderr:
        'npm error code ETARGET\nnpm error notarget No matching version found for @openai/codex@0.169.0 with a date before 12/18/2026.\n',
      stdout: '',
    };
    const within = { stdout: 'codex-cli 0.165.2\n' };
    async function under(latest: Partial<ExecResult>, pins: AdapterContext['pins']) {
      const commands: string[] = [];
      const npm = npxExec(never);
      const exec: Exec = {
        capture: (command, args, options) => {
          commands.push([command, ...args].join(' '));
          if (command !== 'npx') return npm.capture(command, args, options);
          const answer = args.includes('@openai/codex@latest') ? latest : refused;
          return Promise.resolve({ ...EXEC_DEFAULT, ...answer });
        },
        spawn: never,
      };
      const request = { ctx: context(exec, { pins }), exec, home: '/run/home' };
      const resolution = await npxPackage('@openai/codex')({ ...request, name: 'codex' });
      return { primes: commands.filter((command) => command.startsWith('npx ')), resolution };
    }

    const unpinned = await under(within, {});
    expect(unpinned.primes).toEqual([
      'npx -y @openai/codex@0.169.0 --version',
      'npx -y @openai/codex@latest --version',
    ]);
    expect(unpinned.resolution).toMatchObject({
      client: { args: ['-y', '@openai/codex@latest'], version: '0.165.2' },
      kind: 'resolved',
    });

    const none = await under(refused, {});
    expect(none.resolution).toMatchObject({ kind: 'unavailable', version: null });
    expect(detailOf(none.resolution)).toStartWith(
      'codex could not be installed with npx -y @openai/codex@latest --version — npm error code ETARGET',
    );

    const pinned = await under(within, { codex: '0.169.0' });
    expect(pinned.primes).toEqual(['npx -y @openai/codex@0.169.0 --version']);
    expect(pinned.resolution).toMatchObject({ kind: 'unavailable', version: '0.169.0' });
  });

  test('an unpinned install that fails for any other reason is not tried again', async () => {
    const { commands, resolution } = await resolve(
      { prime: { code: 1, stderr: 'npm error code E404', stdout: '' } },
      { pins: {} },
    );
    expect(commands).toEqual([
      ['npm', 'view', '@openai/codex', 'version'],
      ['npx', '-y', '@openai/codex@0.169.0', '--version'],
    ]);
    expect(resolution).toMatchObject({ kind: 'unavailable', version: '0.169.0' });
  });

  test('the version a prime reports is a word of its own, not part of a download it names', async () => {
    // What Crush 1.2.1 prints when its binary is fetched at the first start.
    const stdout =
      'Downloading https://github.com/charmbracelet/crush/releases/download/v1.2.1/crush_1.2.1_Darwin_arm64.tar.gz...\ncrush version v1.2.1\n';
    for (const [printed, version] of [
      [stdout, '1.2.1'],
      ['1.0.129.\n', '1.0.129'],
      ['2.1.231 (Claude Code)\n', '2.1.231'],
      ['codex-cli 0.147.0-alpha.6.5\n', '0.147.0-alpha.6.5'],
      ['crush_1.2.1_Darwin_arm64.tar.gz\n', null],
    ] as const) {
      const { resolution } = await resolve(
        { prime: { stdout: printed }, registry: { code: 1, stdout: '' } },
        { pins: {} },
      );
      expect(resolution).toMatchObject({ client: { version } });
    }
  });

  test('unpinned with neither a registry answer nor a version in the prime output: version unresolved', async () => {
    const { resolution } = await resolve(
      { prime: { stdout: '' }, registry: { stdout: '' } },
      { pins: {} },
    );
    expect(resolution).toMatchObject({ client: { version: null }, kind: 'resolved' });
  });

  test("the offline launch looks the package up under the caller's own registry, a scope's own included", async () => {
    const config = {
      stdout:
        'cache=/srv/a=b/.npm\r\nregistry=https://npm.corp.example/\r\n@openai:registry=https://scoped.example/npm/\r\n',
    };
    const { resolution } = await resolve({ config });
    expect(resolution).toMatchObject({
      client: {
        env: {
          npm_config_cache: '/srv/a=b/.npm',
          'npm_config_@openai:registry': 'https://scoped.example/npm/',
          npm_config_registry: 'https://npm.corp.example/',
        },
      },
    });
    const unscoped = await resolve({}, {}, 'opencode-ai');
    expect(unscoped.commands.at(-1)).toEqual([
      'npm',
      'config',
      'get',
      'cache',
      'registry',
      'before',
      'min-release-age',
    ]);
  });

  test("the offline launch keeps the caller's release-age limits, which decide the document npm cached", async () => {
    const before = 'Mon Nov 30 2026 16:00:00 GMT-0800 (Pacific Standard Time)';
    for (const [printed, limits] of [
      ['before=null\nmin-release-age=3\n', { 'npm_config_min-release-age': '3' }],
      [`before=${before}\nmin-release-age=null\n`, { npm_config_before: before }],
      // An npm that predates `min-release-age`.
      ['before=null\nmin-release-age=undefined\n', {}],
    ] as const) {
      const stdout = `cache=/srv/.npm\nregistry=https://registry.npmjs.org/\n${printed}`;
      const { resolution } = await resolve({ config: { stdout } }, {}, 'opencode-ai');
      expect(resolution).toHaveProperty('client.env', {
        npm_config_cache: '/srv/.npm',
        npm_config_offline: 'true',
        npm_config_registry: 'https://registry.npmjs.org/',
        ...limits,
      });
    }
  });

  test('a registry URL npm refuses to print is read from what npm hands a script', async () => {
    const registry = 'https://user:pass@npm.corp.example/';
    for (const [pkg, rest, printed] of [
      [
        'opencode-ai',
        ['cache', 'before', 'min-release-age'],
        'cache=/srv/.npm\nbefore=null\nmin-release-age=3\n',
      ],
      [
        '@openai/codex',
        ['cache', 'before', 'min-release-age', '@openai:registry'],
        'cache=/srv/.npm\nbefore=null\nmin-release-age=3\n@openai:registry=undefined\n',
      ],
    ] as const) {
      const commands: string[][] = [];
      const exec: Exec = {
        capture: async (command, args) => {
          commands.push([command, ...args]);
          // npm 11: one value it would redact, credentials or a GUID, fails the whole call.
          if (args[0] === 'config' && args.includes('registry')) {
            return {
              ...EXEC_DEFAULT,
              code: 1,
              stderr: 'npm error The registry option is protected',
            };
          }
          const stdout = { config: printed, exec: `${registry}\n` }[args[0] ?? ''] ?? '';
          return { ...EXEC_DEFAULT, stdout };
        },
        spawn: never,
      };
      const resolution = await npxPackage(pkg)({
        ctx: context(exec),
        exec,
        home: '/run/home',
        name: 'codex',
      });
      expect(commands.slice(2)).toEqual([
        ['npm', 'config', 'get', ...rest],
        ['npm', 'exec', '-c', 'node -p process.env.npm_config_registry'],
      ]);
      expect(resolution).toHaveProperty('client.env', {
        npm_config_cache: '/srv/.npm',
        'npm_config_min-release-age': '3',
        npm_config_offline: 'true',
        npm_config_registry: registry,
      });
    }
  });

  test('primeEnv reaches the prime alone, layered over the inherited environment', async () => {
    const { calls, resolution } = await resolve({}, {}, 'opencode-ai', {
      primeEnv: (home) => ({
        npm_config_allow_scripts: 'opencode-ai',
        XDG_STATE_HOME: `${home}/state`,
      }),
    });
    expect(calls.map(({ options }) => [options.env, options.inheritEnv])).toEqual([
      [{ npm_config_allow_scripts: 'opencode-ai', XDG_STATE_HOME: '/run/home/state' }, undefined],
      [undefined, undefined],
    ]);
    expect(resolution).not.toHaveProperty('client.env.npm_config_allow_scripts');
  });

  test('the prime gets up to 180 s and the settings lookup up to 30 s of --timeout', async () => {
    for (const [timeoutMs, budgets] of [
      [5_000, [5_000, 5_000]],
      [600_000, [180_000, 30_000]],
    ] as const) {
      const { calls } = await resolve({}, { timeoutMs });
      expect(calls.map(({ options }) => options.timeoutMs)).toEqual([...budgets]);
    }
  });

  test("hands the run's signal to every command it runs", async () => {
    const { signal } = new AbortController();
    const { calls } = await resolve({}, { pins: {}, signal });
    expect(calls.map(({ options }) => options.signal)).toEqual([signal, signal, signal]);
  });

  const PRIME = 'npx -y @openai/codex@0.147.0-alpha.6.5 --version';
  const UNAVAILABLE: [string, Answers, string, number][] = [
    [
      'npx is not on PATH, named with what provides it',
      { prime: { code: null, spawnErrorCode: 'ENOENT', stderr: 'Error: spawn npx ENOENT' } },
      'codex could not start — npx is not on PATH; it ships with npm, part of Node.js (Error: spawn npx ENOENT)',
      1,
    ],
    [
      'the prime cannot start for another reason',
      { prime: { code: null, spawnErrorCode: 'EACCES', stderr: '' } },
      'codex could not start — spawn failed with EACCES',
      1,
    ],
    [
      'the install failed',
      { prime: { code: 1, stderr: 'npm ERR! code ETARGET', stdout: '' } },
      `codex could not be installed with ${PRIME} — npm ERR! code ETARGET`,
      1,
    ],
    [
      'the installed client cannot start, explained on stdout',
      { prime: { code: 1, stdout: 'binary was not installed' } },
      `codex could not be installed with ${PRIME} — binary was not installed`,
      1,
    ],
    [
      'the install failed without a word',
      { prime: { code: 7, stdout: '' } },
      `codex could not be installed with ${PRIME} — ${PRIME} exited with code 7 and printed nothing`,
      1,
    ],
    [
      'the install ran out of time',
      { prime: { code: null, stderr: 'npm http fetch', timedOut: true } },
      `codex could not be installed with ${PRIME} — ${PRIME} timed out after 5000ms`,
      1,
    ],
    [
      'the npm settings cannot be read',
      { config: { code: 1, stderr: 'npm ERR! config broken' } },
      "could not read npm's cache and registry settings — npm ERR! config broken",
      4,
    ],
    [
      'npm prints no settings',
      { config: { stdout: '\n' } },
      "could not read npm's cache and registry settings — npm config get exited with code 0 and printed nothing",
      2,
    ],
  ];
  for (const [name, answers, detail, count] of UNAVAILABLE) {
    test(`unavailable: ${name}`, async () => {
      const { commands, resolution } = await resolve(answers);
      expect(resolution).toEqual({ detail, kind: 'unavailable', version: '0.147.0-alpha.6.5' });
      expect(commands).toHaveLength(count);
    });
  }
});

describe('installedExecutable', () => {
  const MISSING = 'claude is not on PATH; use the native installer';

  async function resolve(version: Partial<ExecResult>, overrides: Partial<AdapterContext> = {}) {
    const calls: CaptureCall[] = [];
    const exec = installedExec(never, version, calls);
    const ctx = context(exec, overrides);
    const source = installedExecutable('claude', MISSING);
    return {
      calls,
      resolution: await source({ ctx, exec, home: '/run/home', name: 'claude-code' }),
    };
  }

  test('reports the version it prints, wherever it prints it, and launches the bare command', async () => {
    for (const answer of [{ stdout: '2.1.231 (Claude Code)\n' }, { stderr: 'claude 2.1.231' }]) {
      const { calls, resolution } = await resolve(answer);
      expect(calls.map(({ args, command }) => [command, ...args])).toEqual([
        ['claude', '--version'],
      ]);
      expect(resolution).toEqual({
        client: { args: [], command: 'claude', env: {}, missing: MISSING, version: '2.1.231' },
        kind: 'resolved',
      });
    }
  });

  test('versionEnv is added to the version check, and not to the launch', async () => {
    const calls: CaptureCall[] = [];
    const exec = installedExec(never, { stdout: '1.64.0' }, calls);
    const source = installedExecutable('goose', 'goose is missing', {
      versionEnv: (home) => ({ STATE: `${home}/state` }),
    });
    const resolution = await source({
      ctx: context(exec),
      exec,
      home: '/run/home',
      name: 'goose',
    });
    expect(calls.map(({ options }) => [options.env, options.inheritEnv])).toEqual([
      [{ STATE: '/run/home/state' }, undefined],
    ]);
    expect(resolution).toMatchObject({ client: { env: {} }, kind: 'resolved' });
  });

  test('a pin is exact: another installed version is unavailable, under its own number', async () => {
    const { resolution } = await resolve(
      { stdout: '2.1.231 (Claude Code)' },
      { pins: { 'claude-code': '2.1.230' } },
    );
    expect(resolution).toEqual({
      detail: 'the installed claude 2.1.231 does not match requested pin 2.1.230',
      kind: 'unavailable',
      version: '2.1.231',
    });
    expect((await resolve({ stdout: '9.9.9' }, { pins: {} })).resolution.kind).toBe('resolved');
  });

  test("gets up to 30 s of --timeout, and the run's signal", async () => {
    const { signal } = new AbortController();
    const { calls } = await resolve({ stdout: '2.1.231' }, { signal, timeoutMs: 600_000 });
    expect(calls.map(({ options }) => [options.timeoutMs, options.signal])).toEqual([
      [30_000, signal],
    ]);
  });

  const NO_VERSION = 'the installed claude did not report a version — ';
  const UNAVAILABLE: [string, Partial<ExecResult>, string][] = [
    [
      'not on PATH',
      { code: null, spawnErrorCode: 'ENOENT', stderr: 'Error: spawn claude ENOENT' },
      `claude-code could not start — ${MISSING} (Error: spawn claude ENOENT)`,
    ],
    [
      'cannot start for another reason',
      { code: null, spawnErrorCode: 'EACCES', stderr: 'Error: spawn claude EACCES' },
      'claude-code could not start — Error: spawn claude EACCES',
    ],
    ['fails', { code: 1, stderr: 'unsupported platform' }, `${NO_VERSION}unsupported platform`],
    [
      'fails silently',
      { code: 3 },
      `${NO_VERSION}claude --version exited with code 3 and printed nothing`,
    ],
    [
      'runs out of time',
      { code: null, timedOut: true },
      `${NO_VERSION}claude --version timed out after 5000ms`,
    ],
    ['prints something else', { stdout: 'a different claude' }, `${NO_VERSION}a different claude`],
  ];
  for (const [name, answer, detail] of UNAVAILABLE) {
    test(`unavailable: the executable ${name}`, async () => {
      const { resolution } = await resolve(answer);
      expect(resolution).toEqual({ detail, kind: 'unavailable', version: null });
    });
  }
});

describe('header values are redacted before a detail is shortened', () => {
  const straddling = 'tok_9f8e7d6c5b4a39281706';
  const tabbed = 'Bearer\tabc123';
  const redact = createRedactor([straddling, tabbed]);
  /** Text whose 400-character excerpt cuts the straddling value in half. */
  const cutText = `${'x'.repeat(390)} ${straddling} tail`;
  const tabText = `error: upstream rejected Authorization ${tabbed}`;

  const npx = (answers: Parameters<typeof npxExec>[1]) => {
    const exec = npxExec(never, answers);
    const ctx = context(exec, { redact });
    return npxPackage('@openai/codex')({ ctx, exec, home: '/run/home', name: 'codex' });
  };
  const installed = (answer: Partial<ExecResult>) => {
    const exec = installedExec(never, answer);
    const ctx = context(exec, { redact });
    return installedExecutable(
      'claude',
      'claude is missing',
    )({
      ctx,
      exec,
      home: '/run/home',
      name: 'claude-code',
    });
  };

  /** Each excerpt site, driven to report `stderr`. */
  const SITES: [string, (stderr: string) => Promise<ClientResolution>][] = [
    [
      'a prime that cannot start',
      (stderr) => npx({ prime: { code: null, spawnErrorCode: 'ENOENT', stderr } }),
    ],
    ['a prime that fails', (stderr) => npx({ prime: { code: 1, stderr } })],
    ['the npm settings lookup', (stderr) => npx({ config: { code: 1, stderr } })],
    [
      'a missing executable',
      (stderr) => installed({ code: null, spawnErrorCode: 'ENOENT', stderr }),
    ],
    ['an executable that fails', (stderr) => installed({ code: 1, stderr })],
  ];
  for (const [site, resolve] of SITES) {
    test(`${site}: a value cut by the excerpt leaves no prefix`, async () => {
      const detail = detailOf(await resolve(cutText));
      expect(detail).toContain(' [REDACTED');
      expect(detail).not.toContain(straddling.slice(0, 5));
    });

    test(`${site}: a value holding a tab is redacted before whitespace is normalized`, async () => {
      const detail = detailOf(await resolve(tabText));
      expect(detail).toContain('Authorization [REDACTED]');
      expect(detail).not.toContain('abc123');
    });
  }
});
