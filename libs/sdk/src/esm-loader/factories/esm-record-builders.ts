/**
 * @file esm-record-builders.ts
 * @description Functions that build standard records for ESM-loaded primitives.
 *
 * Unlike remote-mcp record-builders (which proxy to a remote server), these builders
 * create records for tools/resources/prompts that execute locally in-process.
 */

import type { Type } from '@frontmcp/di';
import { safeParseInput, internalZ as z } from '@frontmcp/lazy-zod';
import type { CallToolResult } from '@frontmcp/protocol';
import { loadMatchLimit, type MatchLimitCheck } from '@frontmcp/utils';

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
import { frontMcpToolMetadataSchema } from '../../common/metadata/tool.metadata';
import { InvalidInputError } from '../../errors/mcp.error';
import { EntryValidationError } from '../../errors/registry.errors';
import {
  createEsmPromptContextClass,
  createEsmResourceContextClass,
  createEsmToolContextClass,
  type EsmPromptExecuteHandler,
  type EsmResourceReadHandler,
  type EsmToolExecuteHandler,
} from './esm-context-factories';

/** How the plain-object entries of a package become entries of the server. */
export interface PackageEntryOptions {
  /** Whether they keep every field they declare: see `applyDeclaredFields` of `App.esm()` */
  applyDeclaredFields?: boolean;
  /** Gets what an entry is served without. */
  onLeftOut?(leftOut: string, entryName: string): void;
}

/** The fields that limit who gets an entry, or when: without them it is open to more than its author says. */
const LIMITING_FIELDS = [
  'authorities',
  'enabled',
  'availableWhen',
  'approval',
  'featureFlag',
  'rateLimit',
  'concurrency',
  'hideFromDiscovery',
  'visibility',
];

/**
 * Metadata for an ESM-loaded tool (simplified shape for tools loaded from packages).
 */
export interface EsmToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: unknown;
  execute: EsmToolExecuteHandler;
  /** Every field the export has, those above included */
  declared?: Record<string, unknown>;
}

/**
 * Metadata for an ESM-loaded resource.
 */
export interface EsmResourceDefinition {
  name: string;
  description?: string;
  uri: string;
  mimeType?: string;
  read: EsmResourceReadHandler;
  declared?: Record<string, unknown>;
}

/**
 * Metadata for an ESM-loaded prompt.
 */
export interface EsmPromptDefinition {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
  execute: EsmPromptExecuteHandler;
  declared?: Record<string, unknown>;
}

type Json = Record<string, unknown>;

const has = (value: unknown, key: string): value is Json =>
  ((typeof value === 'object' && value !== null) || typeof value === 'function') && key in value;

/**
 * Detect whether a schema object is a Zod raw shape (values are ZodType instances, of the package's own Zod too)
 * vs a JSON Schema object (plain data).
 */
function isZodShape(schema: Json): boolean {
  return Object.values(schema).some((value) => value instanceof z.ZodType || has(value, '_zod'));
}

interface StandardSchema {
  '~standard': {
    validate(value: unknown): StandardResult | Promise<StandardResult>;
    jsonSchema?: { input?(options: { target: string }): Json };
  };
}
type StandardResult =
  | { value: unknown; issues?: undefined }
  | { issues: readonly { path?: unknown; message: string }[] };

/** How a tool's `inputSchema` is listed, and how the arguments are checked with it. */
interface ToolInput {
  /** A Zod raw shape, which the tool's call checks itself */
  shape?: Json;
  /** The JSON Schema to list */
  json?: Json;
  check?(input: unknown): Promise<unknown>;
  /** Whether it is a whole schema, whose checked value the tool gets only with `applyDeclaredFields` */
  isWhole?: boolean;
  /** Whether nothing checks the arguments */
  isUnchecked?: boolean;
}

function toolInputOf(schema: Json | undefined): ToolInput {
  if (!schema) return { shape: {} };
  if (has(schema, '~standard')) return standardInputOf(schema as unknown as StandardSchema);
  if (typeof schema !== 'function' && isZodShape(schema)) return { shape: schema };
  // A shape of an older Zod is no JSON Schema, though Zod reads it as one that takes everything
  const isOtherShape = Object.values(schema).some((value) => has(value, '_def') || has(value, '~standard'));
  const parser = isOtherShape ? undefined : jsonSchemaParserOf(schema);
  if (!parser) return { json: isOtherShape ? { type: 'object' } : schema, isUnchecked: true };
  return { json: schema, check: jsonSchemaCheckOf(schema, parser) };
}

/** A whole schema that checks values itself: a `z.object()`, or one of another library (Standard Schema). */
function standardInputOf(schema: StandardSchema): ToolInput {
  const { '~standard': standard } = schema;
  return {
    json: listedSchemaOf(schema),
    isWhole: true,
    async check(input) {
      const result = await standard.validate(input);
      if (!result.issues) return result.value;
      throw new InvalidInputError('Invalid tool input', [...result.issues]);
    },
  };
}

function listedSchemaOf(schema: StandardSchema): Json {
  try {
    const listed = has(schema, '_zod')
      ? z.toJSONSchema(schema as unknown as z.ZodType, { io: 'input', unrepresentable: 'any' })
      : schema['~standard'].jsonSchema?.input?.({ target: 'draft-2020-12' });
    return { type: 'object', ...listed };
  } catch {
    return { type: 'object' };
  }
}

/** Refuses the arguments unmatched where a text is above the limit of `matchLimitCheck`. */
function jsonSchemaCheckOf(schema: Json, parser: z.ZodType): (input: unknown) => Promise<unknown> {
  let limit: { unmatchedIn?: MatchLimitCheck } | undefined;
  return async (input) => {
    const { matchLimitCheck } = await loadMatchLimit();
    limit ??= { unmatchedIn: matchLimitCheck(schema, 'zod') };
    const unmatched = limit.unmatchedIn?.(input);
    if (unmatched) {
      const { path, message } = unmatched;
      throw new InvalidInputError('Invalid tool input', [{ path, message }]);
    }
    const parsed = safeParseInput(parser, input);
    if (!parsed.success) throw new InvalidInputError('Invalid tool input', parsed.error.issues);
    return parsed.data;
  };
}

/**
 * The metadata of a plain-object entry: `own`, and with `applyDeclaredFields` all else that it declares, as the decorator
 * of its kind parses it. What the decorator refuses, stops the load.
 */
function metadataOf<Metadata extends { name: string }>(
  entry: { kind: 'Tool' | 'Resource' | 'Prompt'; own: Metadata; declared?: Json },
  parse: (metadata: Json) => unknown,
  options: PackageEntryOptions = {},
): Metadata {
  const { kind, own, declared = {} } = entry;
  if (!options.applyDeclaredFields) {
    const leftOut = LIMITING_FIELDS.filter((field) => declared[field] !== undefined);
    if (leftOut.length > 0)
      options.onLeftOut?.(`${leftOut.join(', ')} of the ${kind.toLowerCase()} "${own.name}"`, own.name);
    return own;
  }
  const { execute: _execute, read: _read, inputSchema: _inputSchema, ...rest } = declared;
  const metadata: Json = {
    ...rest,
    ...own,
    annotations: { ...(rest['annotations'] as Json), ...((own as Json)['annotations'] as Json) },
  };
  try {
    parse(metadata);
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    const problems = error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    throw new EntryValidationError(kind, `"${own.name}" of a package: ${problems.join('; ')}`);
  }
  return metadata as Metadata;
}

/**
 * Build a ToolClassTokenRecord for an ESM-loaded tool.
 *
 * A Zod raw shape as `inputSchema` is stored as such; for any other schema, its JSON Schema is stored in
 * `rawInputSchema`, and the arguments are checked before the tool runs.
 *
 * @param tool - ESM tool definition with execute function
 * @param namespace - Optional namespace prefix for the tool name
 * @returns Standard ToolClassTokenRecord for use with ToolInstance
 */
export function buildEsmToolRecord(
  tool: EsmToolDefinition,
  namespace?: string,
  options?: PackageEntryOptions,
): ToolClassTokenRecord {
  const toolName = namespace ? `${namespace}:${tool.name}` : tool.name;
  const input = toolInputOf(tool.inputSchema);
  if (input.isUnchecked && options?.applyDeclaredFields) {
    throw new EntryValidationError(
      'Tool',
      `"${toolName}" of a package: its inputSchema cannot be read. Write it as JSON Schema or with Zod 4.`,
    );
  }
  if (input.isUnchecked) options?.onLeftOut?.(`the check of the arguments of the tool "${toolName}"`, toolName);

  const own: ToolMetadata & Json = {
    name: toolName,
    id: toolName,
    description: tool.description ?? `ESM tool: ${tool.name}`,
    inputSchema: (input.shape ?? {}) as ToolMetadata['inputSchema'],
    rawInputSchema: input.json,
    outputSchema: tool.outputSchema as ToolMetadata['outputSchema'],
    annotations: {
      'frontmcp:esm': true,
      'frontmcp:esmTool': tool.name,
    },
  };

  return {
    kind: ToolKind.CLASS_TOKEN,
    provide: createEsmToolContextClass(
      esmToolHandler(tool, input, options?.applyDeclaredFields),
      tool.name,
    ) as Type<ToolContext>,
    // The schemas are the ones above, which the decorator would take for others
    metadata: metadataOf(
      { kind: 'Tool', own, declared: tool.declared },
      (metadata) => frontMcpToolMetadataSchema.parse({ ...metadata, inputSchema: {}, outputSchema: undefined }),
      options,
    ),
  };
}

/**
 * A plain-object tool's `execute`, with the arguments checked first. A tool with a whole schema gets them as they were
 * sent, as it may parse them itself. Without an `outputSchema`, a string, number or boolean answer is sent as its text; an
 * object answer is sent as JSON.
 */
function esmToolHandler(
  tool: EsmToolDefinition,
  { check, isWhole }: ToolInput,
  applyDeclaredFields = false,
): EsmToolExecuteHandler {
  const keepsSent = isWhole && !applyDeclaredFields;
  return async (input, context) => {
    const checked = check ? await check(input) : input;
    const answer: unknown = await tool.execute((keepsSent ? input : checked) as Json, context);
    return (tool.outputSchema === undefined ? primitiveAnswerAsText(answer) : answer) as CallToolResult;
  };
}

/** A parser for a JSON Schema, or nothing for a schema Zod cannot read, whose arguments are then not checked. */
function jsonSchemaParserOf(jsonSchema: Json): z.ZodType | undefined {
  try {
    return z.fromJSONSchema(
      jsonSchema as Parameters<typeof z.fromJSONSchema>[0],
      { defaultTarget: 'draft-2020-12', registry: z.registry() } as Parameters<typeof z.fromJSONSchema>[1],
    );
  } catch {
    return undefined;
  }
}

function primitiveAnswerAsText(answer: unknown): unknown {
  if (answer === undefined || answer === null) return { content: [] };
  if (typeof answer === 'object') return answer;
  return { content: [{ type: 'text', text: String(answer) }] };
}

/**
 * Build a ResourceClassTokenRecord for an ESM-loaded resource.
 *
 * @param resource - ESM resource definition with read function
 * @param namespace - Optional namespace prefix
 * @returns Standard ResourceClassTokenRecord
 */
export function buildEsmResourceRecord(
  resource: EsmResourceDefinition,
  namespace?: string,
  options?: PackageEntryOptions,
): ResourceClassTokenRecord {
  const resourceName = namespace ? `${namespace}:${resource.name}` : resource.name;

  const ContextClass = createEsmResourceContextClass(resource.read, resource.name);

  const metadata: ResourceMetadata = {
    name: resourceName,
    description: resource.description ?? `ESM resource: ${resource.name}`,
    uri: resource.uri,
    mimeType: resource.mimeType,
  };

  return {
    kind: ResourceKind.CLASS_TOKEN,
    provide: ContextClass as unknown as Type<ResourceEntry>,
    metadata: metadataOf(
      { kind: 'Resource', own: metadata, declared: resource.declared },
      (all) => frontMcpResourceMetadataSchema.parse(all),
      options,
    ),
  };
}

/**
 * Build a PromptClassTokenRecord for an ESM-loaded prompt.
 *
 * @param prompt - ESM prompt definition with execute function
 * @param namespace - Optional namespace prefix
 * @returns Standard PromptClassTokenRecord
 */
export function buildEsmPromptRecord(
  prompt: EsmPromptDefinition,
  namespace?: string,
  options?: PackageEntryOptions,
): PromptClassTokenRecord {
  const promptName = namespace ? `${namespace}:${prompt.name}` : prompt.name;

  const ContextClass = createEsmPromptContextClass(prompt.execute, prompt.name);

  const metadata: PromptMetadata = {
    name: promptName,
    description: prompt.description ?? `ESM prompt: ${prompt.name}`,
    arguments:
      prompt.arguments?.map((arg) => ({
        name: arg.name,
        description: arg.description,
        required: arg.required,
      })) ?? [],
  };

  return {
    kind: PromptKind.CLASS_TOKEN,
    provide: ContextClass as unknown as Type<PromptEntry>,
    metadata: metadataOf(
      { kind: 'Prompt', own: metadata, declared: prompt.declared },
      (all) => frontMcpPromptMetadataSchema.parse(all),
      options,
    ),
  };
}
