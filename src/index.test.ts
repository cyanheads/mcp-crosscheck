/**
 * @file src/index.test.ts
 * What the package entry point promises for each capture-only adapter: the
 * rename model its adapter compares with, and its request parser.
 */
import { describe, expect, test } from 'bun:test';
import * as api from './index.js';

describe('the entry point', () => {
  test.each([
    ['codex', api.codexToolRenames, api.surfaceFromCodexBody],
    ['claude-code', api.claudeCodeToolRenames, api.surfaceFromClaudeCodeBody],
    ['gemini', api.geminiToolRenames, api.surfaceFromGeminiBody],
    ['opencode', api.opencodeToolRenames, api.surfaceFromOpencodeBody],
    ['crush', api.crushToolRenames, api.surfaceFromCrushBody],
    ['copilot', api.copilotToolRenames, api.surfaceFromCopilotBody],
    ['goose', api.gooseToolRenames, api.surfaceFromGooseBody],
  ] as const)(
    'exports the rename model %s compares with, and its parser',
    (name, toolRenames, surfaceFromBody) => {
      expect(toolRenames(['plain'])).toEqual(new Map());
      expect(api.ADAPTERS[name].toolRenames).toBe(toolRenames);
      expect(surfaceFromBody({ tools: [] })).toBeNull();
    },
  );
});
