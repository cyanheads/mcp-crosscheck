/**
 * @file src/adapters/index.ts
 * Adapter registry, and the one list of adapters: the CLI's help and errors, the
 * reserved artifact names, and the baseline parser all read theirs from here.
 * Default runs exercise every non-opt-in adapter; opt-in capture-only agent
 * adapters run only when explicitly selected via `--adapters`.
 */
import type { Adapter, AdapterName } from '../types.js';
import { claudeCodeAdapter } from './claude-code.js';
import { codexAdapter } from './codex.js';
import { copilotAdapter } from './copilot.js';
import { crushAdapter } from './crush.js';
import { geminiAdapter } from './gemini.js';
import { gooseAdapter } from './goose.js';
import { inspectorAdapter } from './inspector.js';
import { mcpoAdapter } from './mcpo.js';
import { opencodeAdapter } from './opencode.js';

/** Every known adapter, keyed by name, in the order lists show them; `--adapters` decides which run and in what order. */
export const ADAPTERS: Record<AdapterName, Adapter> = {
  inspector: inspectorAdapter,
  mcpo: mcpoAdapter,
  codex: codexAdapter,
  'claude-code': claudeCodeAdapter,
  gemini: geminiAdapter,
  opencode: opencodeAdapter,
  crush: crushAdapter,
  copilot: copilotAdapter,
  goose: gooseAdapter,
};

/** Every adapter name, in registry order. */
export const ADAPTER_NAMES = Object.keys(ADAPTERS) as AdapterName[];

/** Adapters exercised when `--adapters` is not given. */
export const DEFAULT_ADAPTERS: AdapterName[] = ADAPTER_NAMES.filter(
  (name) => !ADAPTERS[name].optIn,
);

/** The raw capture files adapters save in the artifacts directory, in registry order. */
export const CAPTURE_ARTIFACTS: string[] = ADAPTER_NAMES.flatMap(
  (name) => ADAPTERS[name].artifact ?? [],
);

/** True only for a registry's own key — inherited names such as `toString` never qualify. */
export function isAdapterName(value: string): value is AdapterName {
  return Object.hasOwn(ADAPTERS, value);
}

/** The usage error for a name no adapter has. */
export function unknownAdapterMessage(name: string): string {
  return `unknown adapter "${name}" — known adapters: ${ADAPTER_NAMES.join(', ')}`;
}
