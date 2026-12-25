/**
 * @file tests/helpers/captured-fixtures.ts
 * Loader for the frozen live captures under `tests/fixtures/`, plus the ground
 * truth each was taken against: `example-mcp-server` and its six `template_*`
 * tools for the Codex and mcpo 0.0.20 captures, the bundled fixture server for
 * the Claude Code and mcpo 0.0.23 ones.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GroundTruth, GroundTruthTool } from '../../src/types.js';
import { FIXTURE_TOOLS } from '../fixture-server/tools.js';

const FIXTURES = join(import.meta.dir, '..', 'fixtures');

export function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
}

export const exampleGroundTruth = loadFixture('ground-truth.json') as GroundTruth;

/** What the bundled fixture server advertises, as ground truth captures it. */
export const FIXTURE_GROUND_TRUTH: GroundTruthTool[] = FIXTURE_TOOLS.map((tool) => ({
  description: tool.description ?? null,
  inputSchema: tool.inputSchema,
  name: tool.name,
  ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
}));

/** The example server's tool names, sorted. */
export const EXAMPLE_TOOLS = [
  'template_async_countdown',
  'template_cat_fact',
  'template_data_explorer',
  'template_echo_message',
  'template_image_test',
  'template_madlibs_elicitation',
];
