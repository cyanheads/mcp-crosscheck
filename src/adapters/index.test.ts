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
import {
  ADAPTER_NAMES,
  ADAPTERS,
  CAPTURE_ARTIFACTS,
  DEFAULT_ADAPTERS,
  isAdapterName,
  unknownAdapterMessage,
} from './index.js';

/** Every adapter, in the order lists show them. */
const NAMES = [
  'inspector',
  'mcpo',
  'codex',
  'claude-code',
  'gemini',
  'opencode',
  'crush',
  'copilot',
  'goose',
];

describe('the registry', () => {
  test('lists every adapter under its own name, and only inspector and mcpo run by default', () => {
    expect(ADAPTER_NAMES as string[]).toEqual(NAMES);
    expect(Object.values(ADAPTERS).map((adapter) => adapter.name as string)).toEqual(NAMES);
    expect(DEFAULT_ADAPTERS).toEqual(['inspector', 'mcpo']);
  });

  test('names the raw capture of each adapter that saves one', () => {
    expect(CAPTURE_ARTIFACTS).toEqual([
      'mcpo.openapi.json',
      'codex.request.json',
      'claude-code.request.json',
      'gemini.request.json',
      'opencode.request.json',
      'crush.request.json',
      'copilot.request.json',
      'goose.request.json',
    ]);
  });

  test('the unknown-adapter message lists them all', () => {
    expect(unknownAdapterMessage('nope')).toBe(
      `unknown adapter "nope" — known adapters: ${NAMES.join(', ')}`,
    );
  });
});

describe('isAdapterName', () => {
  test('accepts exactly the registered adapter names', () => {
    for (const name of NAMES) expect(isAdapterName(name)).toBe(true);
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

  /**
   * Every child an adapter starts, by what it is for: one capture-only adapter
   * per client source, since the flow they share starts the rest alike. An
   * unpinned mcpo looks latest up without one.
   */
  const CHILDREN: Partial<Record<AdapterName, string[]>> = {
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
          const stdout =
            purpose === 'tools/list'
              ? '{"tools":[]}'
              : purpose === 'config'
                ? 'cache=/caller/.npm\n'
                : '2.1.0';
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
      expect(started.map(({ purpose }) => purpose)).toEqual(CHILDREN[name] as string[]);
      for (const child of started) expect(child.signal).toBe(signal);
    });
  }
});
