/**
 * @file src/adapters/captured-tools.ts
 * Reading an MCP server's tools out of a captured model request. Every client
 * sends each tool as a name, a description, and a JSON Schema, and marks the
 * server's own with a name prefix among its built-ins; what differs is the
 * wrapper around that declaration and the key its schema sits under:
 *
 *   Anthropic Messages  `tools[]`                         `input_schema`
 *   OpenAI Responses    `tools[]`                         `parameters`
 *   Chat Completions    `tools[].function`                `parameters`
 *   Gemini              `tools[].functionDeclarations[]`  `parametersJsonSchema`
 *
 * A caller unwraps its format to declarations, and `readPrefixedTools` reads
 * those. A declaration selected by its name that does not parse is listed,
 * never skipped: a tool crosscheck could not read is not one the client dropped.
 */
import { z } from 'zod';

import { isRecord, renderedToolFromJsonSchema } from '../schema.js';
import type { RenderedSurface, RenderedTool } from '../types.js';

/** A captured request's MCP tools, plus a label for each MCP entry in it that could not be read. */
export interface CapturedTools {
  tools: RenderedTool[];
  unreadable: string[];
}

/** A null description or schema is how some serializers send one the server never gave. */
const Declaration = z.object({
  description: z.string().nullish(),
  name: z.string(),
  schema: z.record(z.string(), z.unknown()).nullish(),
});

/** The entries of a request body's `tools` array; none for a body without one. */
export function bodyTools(body: unknown): readonly unknown[] {
  return isRecord(body) && Array.isArray(body.tools) ? body.tools : [];
}

/**
 * Read one declaration, `{name, description, [schemaKey]}`, as a rendered tool
 * named without its first `prefixLength` characters. Null when it does not parse.
 */
export function readDeclaration(
  declaration: unknown,
  schemaKey: string,
  prefixLength = 0,
): RenderedTool | null {
  if (!isRecord(declaration)) return null;
  const { description, name } = declaration;
  const parsed = Declaration.safeParse({ description, name, schema: declaration[schemaKey] });
  return parsed.success
    ? renderedToolFromJsonSchema(
        parsed.data.name.slice(prefixLength),
        parsed.data.description ?? null,
        parsed.data.schema ?? {},
      )
    : null;
}

/**
 * Read the declarations whose name starts with `prefix`, each named without
 * it. The rest are the client's own tools or another server's, and are not
 * read at all.
 */
export function readPrefixedTools(
  declarations: readonly unknown[],
  { prefix, schemaKey }: { prefix: string; schemaKey: string },
): CapturedTools {
  const captured: CapturedTools = { tools: [], unreadable: [] };
  for (const declaration of declarations) {
    if (!isRecord(declaration) || typeof declaration.name !== 'string') continue;
    if (!declaration.name.startsWith(prefix)) continue;
    const tool = readDeclaration(declaration, schemaKey, prefix.length);
    if (tool === null) captured.unreadable.push(JSON.stringify(declaration.name));
    else captured.tools.push(tool);
  }
  return captured;
}

/** Read the tools named under `prefix` in a Chat Completions request, `tools: [{type: "function", function}]`. */
export function readChatCompletionsTools(body: unknown, prefix: string): CapturedTools {
  const declarations = bodyTools(body).map((entry) => (isRecord(entry) ? entry.function : null));
  return readPrefixedTools(declarations, { prefix, schemaKey: 'parameters' });
}

/** The readable tools as a surface, or null when there are none. */
export function capturedSurface({ tools }: CapturedTools): RenderedSurface | null {
  return tools.length === 0 ? null : { tools };
}
