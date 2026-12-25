/**
 * @file src/adapters/captured-tools.test.ts
 * The readers every capture-only adapter picks its server's tools out of a
 * request with, tabled over the declaration wrappers clients send. The shapes
 * are the ones observed 2026-12-25 from Claude Code 2.1.358, Codex 0.180.0,
 * OpenCode, Crush, Copilot CLI, Goose, and Gemini CLI against the bundled
 * fixture server.
 */
import { describe, expect, test } from 'bun:test';
import {
  bodyTools,
  capturedSurface,
  readChatCompletionsTools,
  readDeclaration,
  readPrefixedTools,
} from './captured-tools.js';

const SCHEMA = {
  properties: { message: { description: 'Message.', maxLength: 9, type: 'string' } },
  required: ['message'],
  type: 'object',
};

/** The rendered tool `SCHEMA` reads as, whatever wrapper it came in. */
const ECHO = {
  description: 'Echo.',
  hasRootUnion: false,
  name: 'echo',
  properties: [
    expect.objectContaining({
      constraints: { maxLength: 9 },
      description: 'Message.',
      name: 'message',
      required: true,
      type: 'string',
    }),
  ],
  requiredNames: ['message'],
};

describe('readPrefixedTools', () => {
  test('reads the entries under the prefix, named without it, and leaves the rest alone', () => {
    const captured = readPrefixedTools(
      [
        { input_schema: {}, name: 'Bash' },
        { description: 'Echo.', input_schema: SCHEMA, name: 'mcp__target__echo' },
        { description: 3, input_schema: 'x', name: 'mcp__other__echo' },
      ],
      { prefix: 'mcp__target__', schemaKey: 'input_schema' },
    );
    expect(captured).toEqual({ tools: [ECHO], unreadable: [] });
  });

  for (const [schemaKey, prefix] of [
    ['input_schema', 'mcp__target__'],
    ['parameters', 'target-'],
    ['parametersJsonSchema', 'mcp_target_'],
  ] as const) {
    test(`takes the schema from ${schemaKey}, and only from there`, () => {
      const declaration = { description: 'Echo.', name: `${prefix}echo`, [schemaKey]: SCHEMA };
      expect(readPrefixedTools([declaration], { prefix, schemaKey }).tools).toEqual([ECHO]);
      const elsewhere = readPrefixedTools([declaration], { prefix, schemaKey: 'schema' });
      expect(elsewhere.tools.map((tool) => tool.properties)).toEqual([[]]);
    });
  }

  test('lists each selected entry it cannot read, beside the readable ones, in order', () => {
    const captured = readPrefixedTools(
      [
        { name: 't_list', parameters: [] },
        { name: 't_text', parameters: 'x' },
        { name: 't_ok', parameters: {} },
        { description: 4, name: 't_"quoted"' },
      ],
      { prefix: 't_', schemaKey: 'parameters' },
    );
    expect(captured.tools.map((tool) => tool.name)).toEqual(['ok']);
    expect(captured.unreadable).toEqual(['"t_list"', '"t_text"', '"t_\\"quoted\\""']);
  });

  test('a description or schema that is absent or null reads as a tool without one', () => {
    const { tools, unreadable } = readPrefixedTools(
      [{ name: 't_absent' }, { description: null, name: 't_null', parameters: null }],
      { prefix: 't_', schemaKey: 'parameters' },
    );
    expect(unreadable).toEqual([]);
    expect(tools.map((tool) => [tool.name, tool.description, tool.properties])).toEqual([
      ['absent', null, []],
      ['null', null, []],
    ]);
  });

  test('a name equal to the prefix is a tool named with the empty string; only the first prefix is cut', () => {
    const { tools } = readPrefixedTools([{ name: 't_' }, { name: 't_t_x' }], {
      prefix: 't_',
      schemaKey: 'parameters',
    });
    expect(tools.map((tool) => tool.name)).toEqual(['', 't_x']);
  });

  test('entries that name nothing are not selected: null, text, a list, a numeric name', () => {
    expect(
      readPrefixedTools([null, 't_x', ['t_x'], { name: 7 }, {}], {
        prefix: 't_',
        schemaKey: 'parameters',
      }),
    ).toEqual({ tools: [], unreadable: [] });
  });
});

describe('readChatCompletionsTools', () => {
  test('unwraps each function and reads the ones under the prefix', () => {
    const body = {
      model: 'stub',
      tools: [
        { function: { name: 'bash', parameters: {} }, type: 'function' },
        {
          function: {
            description: 'Echo.',
            name: 'target_echo',
            parameters: SCHEMA,
            strict: false,
          },
          type: 'function',
        },
        { function: { name: 'target_bad', parameters: 1 }, type: 'function' },
      ],
    };
    expect(readChatCompletionsTools(body, 'target_')).toEqual({
      tools: [ECHO],
      unreadable: ['"target_bad"'],
    });
  });

  test('an entry with no function, or a flat one, selects nothing', () => {
    const tools = [{ type: 'function' }, { name: 'target_echo', parameters: {} }, null, 'x'];
    expect(readChatCompletionsTools({ tools }, 'target_')).toEqual({ tools: [], unreadable: [] });
  });
});

describe('the pieces under them', () => {
  test('bodyTools is empty for a body without a tools list', () => {
    expect(bodyTools({ tools: [1, 2] })).toEqual([1, 2]);
    for (const body of [{}, { tools: 'x' }, null, 'nope', []]) expect(bodyTools(body)).toEqual([]);
  });

  test('readDeclaration is null for anything that is not a named declaration', () => {
    for (const declaration of [5, null, {}, { name: 7 }, { name: 'x', parameters: [] }]) {
      expect(readDeclaration(declaration, 'parameters')).toBeNull();
    }
    expect(readDeclaration({ name: 'x' }, 'parameters')?.name).toBe('x');
  });

  test('capturedSurface is null when nothing was readable, however much was not', () => {
    expect(capturedSurface({ tools: [], unreadable: ['"t_x"'] })).toBeNull();
    const { tools } = readPrefixedTools([{ name: 't_x' }], {
      prefix: 't_',
      schemaKey: 'parameters',
    });
    expect(capturedSurface({ tools, unreadable: [] })).toEqual({ tools });
  });
});
