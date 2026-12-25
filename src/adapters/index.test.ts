/**
 * @file src/adapters/index.test.ts
 * The adapter registry: which adapters exist, which run by default, the name
 * guard that keeps prototype keys out of adapter lookup, and the abort signal
 * every adapter owes each child process it starts.
 */
import { describe, expect, test } from 'bun:test';
import { adapterHarness, EXEC_DEFAULT, managed } from '../../tests/helpers/fake-exec.js';
import type { AdapterName } from '../types.js';
import type { Exec, SpawnOptions } from '../util/exec.js';
import { ADAPTERS, DEFAULT_ADAPTERS, isAdapterName } from './index.js';

test('claude-code is registered as opt-in without changing hermetic defaults', () => {
  expect(Object.keys(ADAPTERS).sort()).toEqual(['claude-code', 'codex', 'inspector', 'mcpo']);
  expect(ADAPTERS['claude-code'].optIn).toBe(true);
  expect(DEFAULT_ADAPTERS).toEqual(['inspector', 'mcpo']);
});

describe('isAdapterName', () => {
  test('accepts exactly the four registered adapter names', () => {
    for (const name of ['claude-code', 'codex', 'inspector', 'mcpo']) {
      expect(isAdapterName(name)).toBe(true);
    }
  });

  test('rejects every inherited Object.prototype key and unknown names', () => {
    const inherited = Object.getOwnPropertyNames(Object.prototype);
    expect(inherited).toContain('__proto__');
    expect(inherited).toContain('constructor');
    expect([...inherited, 'nope', ''].filter((name) => isAdapterName(name))).toEqual([]);
  });
});

describe('abort signal', () => {
  const { context } = adapterHarness('crosscheck-adapter-signal-');

  /** Every child an adapter starts, by what it is for. An unpinned mcpo looks latest up without one. */
  const CHILDREN: Record<AdapterName, string[]> = {
    'claude-code': ['--version', 'spawn claude'],
    codex: ['view', '--version', 'config', 'spawn npx'],
    inspector: ['view', 'tools/list', 'tools/call'],
    mcpo: ['spawn uvx'],
  };
  const PURPOSES = ['view', 'config', '--version', 'tools/list', 'tools/call'];

  for (const name of Object.keys(CHILDREN).filter(isAdapterName)) {
    test(`${name} hands the run's signal to every child it starts`, async () => {
      const { signal } = new AbortController();
      const started: { purpose: string; signal: SpawnOptions['signal'] }[] = [];
      const exec: Exec = {
        capture: (_command, args, options) => {
          const purpose = PURPOSES.find((candidate) => args.includes(candidate)) ?? args.join(' ');
          started.push({ purpose, signal: options.signal });
          const stdout = purpose === 'tools/list' ? '{"tools":[]}' : '2.1.0';
          return Promise.resolve({ ...EXEC_DEFAULT, stdout });
        },
        spawn: (command, _args, options) => {
          started.push({ purpose: `spawn ${command}`, signal: options.signal });
          return managed({ exited: true });
        },
      };
      await ADAPTERS[name].run(
        context(exec, {
          canary: { args: { message: 'probe' }, tool: 'echo_message' },
          pins: name === 'mcpo' ? { mcpo: '0.0.23' } : {},
          signal,
        }),
      );
      expect(started.map(({ purpose }) => purpose)).toEqual(CHILDREN[name]);
      for (const child of started) expect(child.signal).toBe(signal);
    });
  }
});
