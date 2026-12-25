/**
 * @file src/adapters/claude-code.test.ts
 * Claude Code adapter tests: the request-body parser against a real Claude
 * Code 2.1.231 request captured 2026-08-13 from the bundled fixture server,
 * what the adapter configures and starts, driven through a fake installed
 * `claude` that probes and posts to the real loopback intercept, and the rename
 * model pinned to names measured against Claude Code 2.1.325. The flow around
 * them is covered in capture-adapter.test.ts and client-source.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { FIXTURE_TOOLS } from '../../tests/fixture-server/tools.js';
import { FIXTURE_GROUND_TRUTH, loadFixture } from '../../tests/helpers/captured-fixtures.js';
import { expectLinearCpuTime } from '../../tests/helpers/cpu-scaling.js';
import { fakeClaudeCodeClient } from '../../tests/helpers/fake-clients.js';
import {
  adapterHarness,
  type CaptureCall,
  installedExec,
  managed,
} from '../../tests/helpers/fake-exec.js';
import { compareSurface } from '../invariants.js';
import type { AdapterContext, ToolRenameMap } from '../types.js';
import { type Exec, nodeExec } from '../util/exec.js';
import {
  claudeCodeAdapter,
  claudeCodeToolRenames,
  surfaceFromClaudeCodeBody,
} from './claude-code.js';

const { context, workDir } = adapterHarness('crosscheck-claude-code-');

const FIXTURE_TOOL_NAMES = FIXTURE_TOOLS.map((tool) => tool.name).sort();

describe('surfaceFromClaudeCodeBody', () => {
  const fixture = loadFixture('claude-code-request.json');
  const surface = surfaceFromClaudeCodeBody(fixture, 'fixture');

  test('retains only tools while exercising native-tool filtering', () => {
    expect(Object.keys(fixture as Record<string, unknown>)).toEqual(['tools']);
    expect((fixture as { tools: unknown[] }).tools).toHaveLength(9);
    expect(surface?.tools.map((tool) => tool.name).sort()).toEqual(FIXTURE_TOOL_NAMES);
  });

  test('normalizes descriptions, nested input schemas, and constraints', () => {
    const nested = surface?.tools.find((tool) => tool.name === 'nested_config');
    const config = nested?.properties.find((property) => property.name === 'config');
    const transport = config?.children?.find((property) => property.name === 'transport');
    const timeout = transport?.children?.find((property) => property.name === 'timeoutMs');
    expect(nested?.description).not.toBeNull();
    expect(config?.required).toBe(true);
    expect(transport?.requiredNames).toEqual(['timeoutMs']);
    expect(timeout?.type).toBe('integer');
    expect(timeout?.constraints.minimum).toBe(1);
  });

  test('records only the observed root-union flattening and its replaced descriptions', () => {
    const findings = compareSurface(FIXTURE_GROUND_TRUTH, surface ?? { tools: [] });
    const rewritten = { change: 'rewritten', kind: 'description-altered', subject: 'tool' };
    expect(findings).toEqual([
      expect.objectContaining({
        evidence: rewritten,
        path: 'union_modes',
        rule: 'description-altered',
        severity: 'info',
      }),
      expect.objectContaining({ path: 'union_modes', rule: 'anyof-ignored', severity: 'info' }),
      expect.objectContaining({
        evidence: rewritten,
        path: 'branch_only_fields',
        rule: 'description-altered',
        severity: 'info',
      }),
      expect.objectContaining({
        path: 'branch_only_fields',
        rule: 'anyof-ignored',
        severity: 'info',
      }),
    ]);
  });

  test('exposes no rendered output surface', () => {
    expect(surface?.tools.every((tool) => tool.outputProperties === undefined)).toBe(true);
  });

  test('returns null without exact mcp__target__ tool entries', () => {
    expect(surfaceFromClaudeCodeBody({ tools: [{ name: 'Bash', input_schema: {} }] })).toBeNull();
    expect(
      surfaceFromClaudeCodeBody({
        tools: [{ name: 'mcp__other__echo', input_schema: { type: 'object' } }],
      }),
    ).toBeNull();
    expect(surfaceFromClaudeCodeBody({})).toBeNull();
  });

  test('keeps returning the readable tools of a body that also holds an unreadable one', () => {
    const parsed = surfaceFromClaudeCodeBody({
      tools: [
        { input_schema: {}, name: 'mcp__target__echo' },
        { input_schema: [], name: 'mcp__target__broken' },
      ],
    });
    expect(parsed?.tools.map((tool) => tool.name)).toEqual(['echo']);
  });
});

/** An installed `claude` reporting 2.1.231, whose launch is `spawn`. */
const claudeCodeExec = (spawn: Exec['spawn'], calls: CaptureCall[] = []): Exec =>
  installedExec(spawn, { stdout: '2.1.231 (Claude Code)\n' }, calls);

/** Run the adapter with the fake `claude` posting `bodies` after its HEAD probe. */
async function runWithBodies(bodies: unknown[], overrides: Partial<AdapterContext> = {}) {
  const fake = fakeClaudeCodeClient(bodies);
  const result = await claudeCodeAdapter.run(context(claudeCodeExec(fake.spawn), overrides));
  return { fake, result };
}

describe('claude-code', () => {
  const TARGET_TOOL = {
    description: 'Echo.',
    input_schema: {
      properties: { message: { description: 'Message.', type: 'string' } },
      required: ['message'],
      type: 'object',
    },
    name: 'mcp__target__echo_message',
  };

  /** Claude Code's configuration syntax for the value of an environment variable. */
  const reference = (expression: string) => `\${${expression}}`;

  test('supports both transports, and refuses a header value Claude Code would rewrite, without repeating it', () => {
    const http = (headers?: Record<string, string>) =>
      claudeCodeAdapter.supports({
        kind: 'http',
        url: `https://example.com/mcp?a=${reference('HOME')}`,
        ...(headers === undefined ? {} : { headers }),
      });
    expect(claudeCodeAdapter.supports({ args: [], command: 'node', env: {}, kind: 'stdio' })).toBe(
      true,
    );
    expect(http()).toBe(true);
    expect(
      http({ Authorization: `Bearer a$b ${reference('')} ${reference('a b')} $(x) {z}` }),
    ).toBe(true);
    for (const expression of ['HOME', 'UNSET:-d', '_a1']) {
      const value = `hush ${reference(expression)}`;
      const refusal = http({ 'X-Plain': 'plain', 'X-Secret': value });
      expect(refusal).toContain('the value of header "X-Secret"');
      expect(refusal).not.toContain('hush');
    }
  });

  test('an HTTP target is configured by reference: its URL and header values are only in the environment', async () => {
    const url = `https://mcp.example.com/mcp?a=${reference('HOME')}&b={x}`;
    const { fake, result } = await runWithBodies([{ tools: [TARGET_TOOL] }], {
      target: {
        headers: { Authorization: 'Bearer hush-1', 'X-Tenant': 'hush-2' },
        kind: 'http',
        url,
      },
    });
    expect([result.status, result.surface?.tools.map((tool) => tool.name)]).toEqual([
      'ok',
      ['echo_message'],
    ]);
    expect(JSON.parse(fake.config())).toEqual({
      mcpServers: {
        target: {
          headers: {
            Authorization: reference('MCP_CROSSCHECK_TARGET_HEADER_0'),
            'X-Tenant': reference('MCP_CROSSCHECK_TARGET_HEADER_1'),
          },
          type: 'http',
          url: reference('MCP_CROSSCHECK_TARGET_URL'),
        },
      },
    });
    expect(fake.options().env).toMatchObject({
      MCP_CROSSCHECK_TARGET_HEADER_0: 'Bearer hush-1',
      MCP_CROSSCHECK_TARGET_HEADER_1: 'hush-2',
      MCP_CROSSCHECK_TARGET_URL: url,
      NO_PROXY: '127.0.0.1,localhost,::1,mcp.example.com',
    });
    expect(`${fake.config()}${fake.args().join(' ')}`).not.toMatch(/hush/);
  });

  test('adapter-broken: the installed version does not satisfy --pin', async () => {
    const result = await claudeCodeAdapter.run(
      context(
        claudeCodeExec(() => {
          throw new Error('a mismatched pin must not spawn Claude Code');
        }),
        { pins: { 'claude-code': '2.1.230' } },
      ),
    );
    expect(result.status).toBe('adapter-broken');
    expect(result.resolvedVersion).toBe('2.1.231');
    expect(result.statusDetail).toContain('does not match requested pin 2.1.230');
  });

  test('adapter-broken: no claude on PATH names the executable the adapter needs', async () => {
    // Real spawning, with a PATH that holds no claude, so the runtime's own ENOENT is what classifies.
    const noClaudeOnPath: Exec = {
      capture: (command, args, opts) =>
        nodeExec.capture(command, args, { ...opts, env: { PATH: workDir() }, inheritEnv: false }),
      spawn: () => {
        throw new Error('a missing executable must not spawn');
      },
    };
    const result = await claudeCodeAdapter.run(context(noClaudeOnPath));
    expect(result.status).toBe('adapter-broken');
    expect(result.resolvedVersion).toBeNull();
    expect(result.statusDetail).toStartWith('claude-code could not start — claude is not on PATH');
    expect(result.statusDetail).toContain('an npm global install provides only claude.cmd');
  });

  test("adapter-broken: claude's own reason for exiting first, which it prints on stdout", async () => {
    const stdout = 'Not logged in · Please run /login\n';
    const result = await claudeCodeAdapter.run(
      context(claudeCodeExec(() => managed({ exited: true, stdout }))),
    );
    expect([result.status, result.statusDetail]).toEqual([
      'adapter-broken',
      'claude-code exited before issuing a tools-bearing model request — Not logged in · Please run /login',
    ]);
  });

  test('capture-failure: an mcp__target__ entry that cannot be read, even beside a readable one', async () => {
    const { result } = await runWithBodies([
      {
        tools: [
          { input_schema: {}, name: 'Bash' },
          TARGET_TOOL,
          { input_schema: [], name: 'mcp__target__files_read' },
          { description: 4, name: 'mcp__target__get-weather' },
          { input_schema: 'x', name: 'mcp__other__ignored' },
        ],
      },
    ]);
    expect([result.status, result.surface, result.canary, result.emptyCapture]).toEqual([
      'capture-failure',
      null,
      null,
      undefined,
    ]);
    expect(result.statusDetail).toBe(
      'model request captured but 2 MCP tool entries in it could not be read: "mcp__target__files_read", "mcp__target__get-weather"',
    );
  });

  test('claude waits for the server as long as the run does, in whole milliseconds, up to the longest timeout', async () => {
    for (const [timeoutMs, limit] of [
      [5_000, '5000'],
      [1_500.5, '1501'],
      [2_147_483_647, '2147483647'],
    ] as const) {
      const { fake } = await runWithBodies([{ tools: [TARGET_TOOL] }], { timeoutMs });
      expect(fake.options().env?.MCP_TIMEOUT).toBe(limit);
    }
  });

  test('ok: isolated installed-client capture preserves config, artifacts, and teardown', async () => {
    const artifactsDir = await mkdtemp(join(workDir(), 'claude-artifacts-'));
    const body = {
      metadata: { session_id: 'local-sensitive' },
      tools: [{ input_schema: {}, name: 'Bash' }, TARGET_TOOL],
    };
    const calls: CaptureCall[] = [];
    const fake = fakeClaudeCodeClient([{ model: 'first request has no tools' }, body]);
    try {
      const result = await claudeCodeAdapter.run(
        context(claudeCodeExec(fake.spawn, calls), {
          artifactsDir,
          target: { args: ['server.js'], command: 'node', kind: 'stdio' },
        }),
      );
      expect(result.status).toBe('ok');
      expect(result.resolvedVersion).toBe('2.1.231');
      expect(result.surface?.tools.map((tool) => tool.name)).toEqual(['echo_message']);
      expect(result.canary).toEqual({
        attempted: false,
        detail: 'claude-code adapter is capture-only',
        ok: null,
      });
      expect(calls.map(({ args, command }) => [command, ...args])).toEqual([
        ['claude', '--version'],
      ]);
      expect(fake.command()).toBe('claude');
      expect(fake.args()).toEqual([
        '--bare',
        '--strict-mcp-config',
        '--mcp-config',
        expect.any(String),
        '--print',
        'ping',
      ]);
      // The command line it was handed, and no env block: the launcher carries the environment.
      expect(JSON.parse(fake.config())).toEqual({
        mcpServers: {
          target: {
            args: ['server.js'],
            command: 'node',
            type: 'stdio',
          },
        },
      });
      const origin = `http://127.0.0.1:${fake.port()}`;
      expect(fake.options().inheritEnv).toBe(false);
      expect(fake.options().env).toEqual({
        ALL_PROXY: origin,
        all_proxy: origin,
        ANTHROPIC_API_KEY: 'sk-ant-api03-mcp-crosscheck-dummy',
        ANTHROPIC_BASE_URL: origin,
        CLAUDE_CONFIG_DIR: expect.stringContaining(workDir()),
        HOME: expect.stringContaining(workDir()),
        HTTP_PROXY: origin,
        http_proxy: origin,
        HTTPS_PROXY: origin,
        https_proxy: origin,
        MCP_TIMEOUT: '5000',
        NO_PROXY: '127.0.0.1,localhost,::1',
        no_proxy: '127.0.0.1,localhost,::1',
        PATH: process.env.PATH as string,
        TEMP: expect.stringContaining(workDir()),
        TMP: expect.stringContaining(workDir()),
        TMPDIR: expect.stringContaining(workDir()),
        USERPROFILE: expect.stringContaining(workDir()),
      });
      const { CLAUDE_CONFIG_DIR = '' } = fake.options().env ?? {};
      expect(JSON.parse(await readFile(join(CLAUDE_CONFIG_DIR, '.claude.json'), 'utf8'))).toEqual({
        cachedGrowthBookFeatures: {
          tengu_mcp_drop_invalid_tool_schemas: ['*'],
          tengu_mcp_normalize_root_combinators: ['*'],
        },
      });
      expect(fake.killed()).toBe(1);
      expect(
        JSON.parse(await readFile(join(artifactsDir, 'claude-code.request.json'), 'utf8')),
      ).toEqual(body);
      await expect(fetch(`http://127.0.0.1:${fake.port()}/api/hello`)).rejects.toThrow();
    } finally {
      await rm(artifactsDir, { force: true, recursive: true });
    }
  });

  test('the intercept answers its HEAD probe 200 and every model request 401, before the capture', async () => {
    const { fake, result } = await runWithBodies([
      { model: 'first request has no tools' },
      { tools: [TARGET_TOOL] },
    ]);
    expect(result.status).toBe('ok');
    expect(fake.replies().slice(0, 2)).toEqual([
      { body: '', contentType: null, status: 200 },
      {
        body: '{"error":{"message":"mcp-crosscheck capture complete","type":"auth_error"}}',
        contentType: 'application/json',
        status: 401,
      },
    ]);
  });
});

describe('claude-code rename model', () => {
  const renames = (names: string[]): ToolRenameMap =>
    claudeCodeAdapter.toolRenames?.(names) ?? new Map();
  const SPECIAL = 'claude.ai ';

  test('Claude Code 2.1.325: a dotted name is sanitized; kebab-case and plain names render as they are', () => {
    expect([...renames(['files.read', 'get-weather', 'plain_tool'])]).toEqual([
      ['files.read', { change: 'sanitized', kind: 'renamed', rendered: 'files_read' }],
    ]);
  });

  test('Claude Code 2.1.325: of names that collide once sanitized, the first listed wins', () => {
    const dottedFirst = renames(['files.read', 'files_read']);
    expect(dottedFirst.get('files.read')).toEqual({
      change: 'sanitized',
      kind: 'renamed',
      rendered: 'files_read',
    });
    expect(dottedFirst.get('files_read')?.kind).toBe('dropped');

    const plainFirst = renames(['files_read', 'files.read']);
    expect(plainFirst.has('files_read')).toBe(false);
    expect(plainFirst.get('files.read')).toEqual({
      kind: 'dropped',
      reason:
        '"files_read", listed before it, also renders as "files_read", and Claude Code keeps only the first',
    });
  });

  test('a repeated name is one tool, not a collision', () => {
    expect([...renames(['files.read', 'plain', 'files.read'])]).toEqual([
      ['files.read', { change: 'sanitized', kind: 'renamed', rendered: 'files_read' }],
    ]);
  });

  test('Claude Code 2.1.325: mcp__target__ plus 115 characters is sent; plus 116 is dropped', () => {
    const fits = 'a'.repeat(115);
    const long = 'b'.repeat(116);
    const result = renames([fits, long]);
    expect(result.has(fits)).toBe(false);
    expect(result.get(long)).toEqual({
      kind: 'dropped',
      reason: `its rendered name "mcp__target__${long}" is 129 characters, and Claude Code sends none longer than 128`,
    });
  });

  test('non-ASCII: each UTF-16 code unit outside [a-zA-Z0-9_-] becomes one underscore', () => {
    for (const name of ['é.x', '😀x']) {
      expect([...renames([name])]).toEqual([
        [name, { change: 'sanitized', kind: 'renamed', rendered: '__x' }],
      ]);
    }
  });

  test('the model costs time linear in a name, whatever its characters', () => {
    // One pass over the name with no regex: no input shape can make it backtrack.
    const shapes: ((size: number) => string)[] = [
      (size) => `${SPECIAL}${'_'.repeat(size - SPECIAL.length - 1)}x`,
      (size) => `${SPECIAL}${'.'.repeat(size - SPECIAL.length)}`,
      (size) => `${'_'.repeat(size - 1)}x`,
      (size) => '😀'.repeat(size / 2),
    ];
    for (const shape of shapes) {
      expectLinearCpuTime(shape, (name) => claudeCodeToolRenames([name]));
    }
  }, 0);

  test('the adapter carries the exported model as its rename hook', () => {
    expect(claudeCodeAdapter.toolRenames).toBe(claudeCodeToolRenames);
  });

  test('Claude Code 2.1.325: a name beginning "claude.ai " also collapses underscore runs and trims its edges', () => {
    expect(renames(['claude.ai  x__', 'claude.ai__x__']).get('claude.ai  x__')).toEqual({
      change: 'sanitized',
      kind: 'renamed',
      rendered: 'claude_ai_x',
    });
    // Without the leading "claude.ai " only the plain per-unit rule applies.
    expect(renames(['claude.ai__x__']).get('claude.ai__x__')).toEqual({
      change: 'sanitized',
      kind: 'renamed',
      rendered: 'claude_ai__x__',
    });
  });
});
