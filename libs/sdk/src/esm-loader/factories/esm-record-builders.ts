/**
 * @file esm-record-builders.ts
 * @description Functions that build standard records for ESM-loaded primitives.
 *
 * Unlike remote-mcp record-builders (which proxy to a remote server), these builders
 * create records for tools/resources/prompts that execute locally in-process.
 */

import type { Type } from '@frontmcp/di';
import { isOverLimits, safeParseInput, internalZ as z } from '@frontmcp/lazy-zod';
import type { CallToolResult } from '@frontmcp/protocol';
import { namespacedName, uncountedKeywordIn } from '@frontmcp/utils';

import {
  PromptKind,
  ResourceKind,
  ToolKind,
  type PromptClassTokenRecord,
  type PromptEntry,
  type PromptMetadata,
  type ResourceClassTokenRecord,
  type ResourceEntry,
  type ResourceMetadata,
  type ToolClassTokenRecord,
  type ToolContext,
  type ToolMetadata,
} from '../../common';
import { frontMcpPromptMetadataSchema } from '../../common/metadata/prompt.metadata';
import { frontMcpResourceMetadataSchema } from '../../common/metadata/resource.metadata';
import { parseSetToolKeys } from '../../common/metadata/set-tool-keys.parse';
import { EntryValidationError } from '../../errors/registry.errors';
import { isStandardSchema, isZodRawShape, isZodSchema, type JsonSchema } from '../../schema/entry-schema';
import type { StandardSchemaV1 } from '../../schema/entry-schema.types';
import { compileJsonSchemaSteps } from '../../schema/json-schema-check';
import {
  createEsmPromptContextClass,
  createEsmResourceContextClass,
  createEsmToolContextClass,
  type EsmPromptExecuteHandler,
  type EsmResourceReadHandler,
  type EsmToolExecuteHandler,
} from './esm-context-factories';

/** A tool a package exports as a plain object: any `@Tool` metadata, with only `name` required, and its `execute`. */
export interface EsmToolDefinition extends Omit<Partial<ToolMetadata>, 'name' | 'inputSchema' | 'outputSchema'> {
  name: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: unknown;
  execute: EsmToolExecuteHandler;
}

/** A resource a package exports as a plain object: its `@Resource` metadata and its `read`. */
export interface EsmResourceDefinition extends ResourceMetadata {
  read: EsmResourceReadHandler;
}

/** A prompt a package exports as a plain object: its `@Prompt` metadata and its `execute`. */
export interface EsmPromptDefinition extends PromptMetadata {
  execute: EsmPromptExecuteHandler;
}

/**
 * Build a ToolClassTokenRecord for an ESM-loaded tool, with every field the tool declares.
 *
 * @param tool - ESM tool definition with execute function
 * @param namespace - Optional namespace prefix for the tool name
 * @returns Standard ToolClassTokenRecord for use with ToolInstance
 */
export function buildEsmToolRecord(tool: EsmToolDefinition, namespace?: string): ToolClassTokenRecord {
  const toolName = namespace ? namespacedName(namespace, tool.name) : tool.name;
  const { execute: _execute, ...declared } = tool;

  return {
    kind: ToolKind.CLASS_TOKEN,
    provide: createEsmToolContextClass(esmToolHandler(tool), tool.name) as Type<ToolContext>,
    metadata: checkedMetadata<unknown>('Tool', toolName, () =>
      parseSetToolKeys({
        ...declared,
        name: toolName,
        id: toolName,
        description: tool.description ?? `ESM tool: ${tool.name}`,
        inputSchema: toolInputSchemaOf(tool.inputSchema),
        // Arguments of a tool with a raw schema are not parsed: a package's tool sets `inputSchema`
        rawInputSchema: undefined,
        annotations: { ...tool.annotations, 'frontmcp:esm': true, 'frontmcp:esmTool': tool.name },
      }),
    ) as ToolMetadata,
  };
}

/** The metadata as the entry's decorator parses it; what the decorator refuses, it refuses with the entry's name. */
function checkedMetadata<T>(entryType: 'Tool' | 'Resource' | 'Prompt', name: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    const problems = error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    throw new EntryValidationError(entryType, `"${name}" of a package: ${problems.join('; ')}`);
  }
}

/** The `inputSchema` a plain-object tool is registered with: its own, a JSON Schema as {@link packageJsonSchema}. */
function toolInputSchemaOf(schema: Record<string, unknown> | undefined): object {
  if (schema === undefined) return {};
  // Not a schema at all: left to the decorator's check, which refuses it
  if (typeof schema !== 'object' && typeof schema !== 'function') return schema;
  return isZodSchema(schema) || isStandardSchema(schema) || isZodRawShape(schema) ? schema : packageJsonSchema(schema);
}

/**
 * A package tool's JSON Schema as a schema that gives the arguments with the `default`s filled in, checked against the
 * whole schema, which decides: Zod's reading refuses some arguments it accepts (a `oneOf` of `required` lists). One the arguments cannot be checked against has no JSON Schema to list, which stops the tool's load.
 */
function packageJsonSchema(schema: JsonSchema): StandardSchemaV1 {
  let steps: ReturnType<typeof compileJsonSchemaSteps> | undefined;
  const stepsOf = () => (steps ??= compileJsonSchemaSteps(schema));
  const reader = zodReaderOf(schema);
  const listed = () => {
    stepsOf();
    return { ...schema };
  };
  const validate = (value: unknown): StandardSchemaV1.Result<unknown> => {
    // Zod matches the texts too, so they are counted before it does
    const { limit, check } = stepsOf();
    const unmatched = limit?.(value);
    if (unmatched) return { issues: unmatched };
    const read = reader && safeParseInput(reader, value);
    if (read && !read.success && isOverLimits(read.error)) return { issues: read.error.issues };
    const filled = read?.success ? read.data : value;
    const issues = check(filled);
    if (!issues) return { value: filled };
    return { issues: read && !read.success ? read.error.issues : issues };
  };
  return {
    '~standard': { version: 1, vendor: 'json-schema', validate, jsonSchema: { input: listed, output: listed } },
  } as StandardSchemaV1;
}

/**
 * Zod's reading of a JSON Schema, which fills in `default`s; none for a schema Zod cannot read. One with a `$ref` that it
 * reads otherwise than the check is none either, where a text has a limit.
 */
function zodReaderOf(jsonSchema: JsonSchema): z.ZodType | undefined {
  if (uncountedKeywordIn(jsonSchema)) return undefined;
  try {
    return z.fromJSONSchema(
      jsonSchema as Parameters<typeof z.fromJSONSchema>[0],
      { defaultTarget: 'draft-2020-12', registry: z.registry() } as Parameters<typeof z.fromJSONSchema>[1],
    );
  } catch {
    return undefined;
  }
}

/**
 * A plain-object tool's `execute`. Without an `outputSchema`, a string, number or boolean answer is sent as its text; an
 * object answer is sent as JSON.
 */
function esmToolHandler(tool: EsmToolDefinition): EsmToolExecuteHandler {
  return async (input, context) => {
    const answer: unknown = await tool.execute(input, context);
    return (tool.outputSchema === undefined ? primitiveAnswerAsText(answer) : answer) as CallToolResult;
  };
}

function primitiveAnswerAsText(answer: unknown): unknown {
  if (answer === undefined || answer === null) return { content: [] };
  if (typeof answer === 'object') return answer;
  return { content: [{ type: 'text', text: String(answer) }] };
}

/**
 * Build a ResourceClassTokenRecord for an ESM-loaded resource, with every field the resource declares.
 *
 * @param resource - ESM resource definition with read function
 * @param namespace - Optional namespace prefix
 * @returns Standard ResourceClassTokenRecord
 */
export function buildEsmResourceRecord(resource: EsmResourceDefinition, namespace?: string): ResourceClassTokenRecord {
  const resourceName = namespace ? namespacedName(namespace, resource.name) : resource.name;
  const { read, ...declared } = resource;

  return {
    kind: ResourceKind.CLASS_TOKEN,
    provide: createEsmResourceContextClass(read, resource.name) as unknown as Type<ResourceEntry>,
    metadata: checkedMetadata('Resource', resourceName, () =>
      frontMcpResourceMetadataSchema.parse({
        ...declared,
        name: resourceName,
        description: resource.description ?? `ESM resource: ${resource.name}`,
      }),
    ) as ResourceMetadata,
  };
}

/**
 * Build a PromptClassTokenRecord for an ESM-loaded prompt, with every field the prompt declares.
 *
 * @param prompt - ESM prompt definition with execute function
 * @param namespace - Optional namespace prefix
 * @returns Standard PromptClassTokenRecord
 */
export function buildEsmPromptRecord(prompt: EsmPromptDefinition, namespace?: string): PromptClassTokenRecord {
  const promptName = namespace ? namespacedName(namespace, prompt.name) : prompt.name;
  const { execute, ...declared } = prompt;

  return {
    kind: PromptKind.CLASS_TOKEN,
    provide: createEsmPromptContextClass(execute, prompt.name) as unknown as Type<PromptEntry>,
    metadata: checkedMetadata('Prompt', promptName, () =>
      frontMcpPromptMetadataSchema.parse({
        ...declared,
        name: promptName,
        description: prompt.description ?? `ESM prompt: ${prompt.name}`,
        // An `argsSchema` lists the arguments itself
        arguments: prompt.arguments ?? (prompt.argsSchema === undefined ? [] : undefined),
      }),
    ) as PromptMetadata,
  };
}
