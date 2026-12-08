// file: libs/sdk/src/tool/tool.utils.ts
import { depsOfClass, depsOfFunc, getMetadata, isClass, type Token, type Type } from '@frontmcp/di';
import { hasTransform, internalZ as z, ZodBigInt, ZodBoolean, ZodDate, ZodNumber, ZodString } from '@frontmcp/lazy-zod';
import { type ContentBlock, type TextContent } from '@frontmcp/protocol';
import { findDroppedKeys } from '@frontmcp/utils';

import {
  AudioOutputSchema,
  extendedToolMetadata,
  FrontMcpToolTokens,
  ImageOutputSchema,
  ResourceLinkOutputSchema,
  ResourceOutputSchema,
  ToolKind,
  type AgentToolDefinition,
  type OutputParseOptions,
  type ParsedToolResult,
  type ToolContext,
  type ToolEntry,
  type ToolExternalRecord,
  type ToolMetadata,
  type ToolRecord,
  type ToolType,
} from '../common';
import { InvalidEntityError, InvalidOutputError } from '../errors';
import { isPackageSpecifier, parsePackageSpecifier } from '../esm-loader/package-specifier';
import {
  asObjectOutputSchema,
  bridgedSchemaSource,
  isZodRawShape as isEntryZodRawShape,
  isStandardSchema,
  isZodSchema,
  resolveEntrySchema,
} from '../schema/entry-schema';
import { toStructuredContent } from '../utils/content.utils';
import { resolveStructuredContentValidation } from './tool-output-policy';

// Import utilities from @frontmcp/utils

// MCP-specific naming utilities

// Lineage utilities

export function collectToolMetadata(cls: ToolType): ToolMetadata {
  const extended = getMetadata(extendedToolMetadata, cls);
  const seed = (extended ? { ...extended } : {}) as ToolMetadata;
  return Object.entries(FrontMcpToolTokens).reduce((metadata, [key, token]) => {
    const value = getMetadata(token, cls);
    if (value !== undefined) {
      return Object.assign(metadata, {
        [key]: value,
      });
    } else {
      return metadata;
    }
  }, seed);
}

export function normalizeTool(item: any): ToolRecord {
  // ESM/REMOTE record objects (from Tool.esm() / Tool.remote())
  if (item && typeof item === 'object' && (item.kind === ToolKind.ESM || item.kind === ToolKind.REMOTE)) {
    return item as ToolRecord;
  }

  // ESM package specifier string (e.g., '@acme/mcp-tools@^1.0.0')
  if (typeof item === 'string') {
    if (isPackageSpecifier(item)) {
      const specifier = parsePackageSpecifier(item);
      return {
        kind: ToolKind.ESM,
        provide: item,
        specifier,
        metadata: {
          name: specifier.fullName,
          description: `ESM tools from ${specifier.fullName}`,
          inputSchema: {},
        },
      };
    }
    throw new InvalidEntityError('tool', item, 'a class, a tool object, or a valid package specifier');
  }

  if (
    item &&
    typeof item === 'function' &&
    item[FrontMcpToolTokens.type] === 'function-tool' &&
    item[FrontMcpToolTokens.metadata]
  ) {
    return {
      kind: ToolKind.FUNCTION,
      provide: item(),
      metadata: item[FrontMcpToolTokens.metadata] as ToolMetadata,
    };
  }

  if (isClass(item)) {
    // read McpToolMetadata from class
    const metadata = collectToolMetadata(item);
    return { kind: ToolKind.CLASS_TOKEN, provide: item as Type<ToolContext>, metadata };
  }
  const name = (item as any)?.name ?? String(item);
  throw new InvalidEntityError('tool', name, 'a class or a tool object');
}

/** True for a record whose tools are loaded from a package or a remote server when its registry starts. */
export function isExternalToolRecord(record: ToolRecord): record is ToolExternalRecord {
  return record.kind === ToolKind.ESM || record.kind === ToolKind.REMOTE;
}

/**
 * For graph/cycle detection. Returns dependency tokens that should be graphed.
 * - FUNCTION: get function params without the first argument (the tool input)
 * - CLASS_TOKEN: deps come from the class constructor
 */
export function toolDiscoveryDeps(rec: ToolRecord): Token[] {
  switch (rec.kind) {
    case ToolKind.FUNCTION:
      return depsOfFunc(rec.provide, 'discovery');
    case ToolKind.CLASS_TOKEN:
      return depsOfClass(rec.provide, 'discovery');
    case ToolKind.ESM:
    case ToolKind.REMOTE:
      // External packages/services have no local DI dependencies at discovery time
      return [];
  }
}

/**
 * Check if a value is already a valid CallToolResult.
 * Remote tools return CallToolResult directly, so we should pass it through as-is.
 */
export function isCallToolResult(value: unknown): value is ParsedToolResult {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;

  // A CallToolResult must have a 'content' array with valid content blocks
  if (!Array.isArray(obj['content'])) return false;

  // Check if content array has valid content blocks (each has a 'type' field)
  // Empty content array is valid
  const content = obj['content'] as unknown[];
  if (content.length > 0) {
    const firstItem = content[0] as Record<string, unknown>;
    if (typeof firstItem !== 'object' || firstItem === null) return false;
    if (typeof firstItem['type'] !== 'string') return false;
    // Valid content types: 'text', 'image', 'audio', 'resource', 'resource_link'
    const validTypes = ['text', 'image', 'audio', 'resource', 'resource_link'];
    if (!validTypes.includes(firstItem['type'])) return false;
  }

  return true;
}

/** A schema parse an output step needs: the sync driver runs `safeParse`, the async one `safeParseAsync`. */
interface OutputParse {
  schema: z.ZodType;
  value: unknown;
}

type OutputParseResult = ReturnType<z.ZodType['safeParse']>;

type OutputSteps<Result> = Generator<OutputParse, Result, OutputParseResult>;

function* safeParseStep(schema: z.ZodType, value: unknown): OutputSteps<OutputParseResult> {
  return yield { schema, value };
}

/** Run the parses `steps` asks for; a validator that throws throws inside `steps`, where a step may catch it. */
function runOutputSteps<Result>(steps: OutputSteps<Result>): Result {
  let step = steps.next();
  while (!step.done) {
    let parsed: OutputParseResult;
    try {
      parsed = step.value.schema.safeParse(step.value.value);
    } catch (error) {
      step = steps.throw(error);
      continue;
    }
    step = steps.next(parsed);
  }
  return step.value;
}

async function runOutputStepsAsync<Result>(steps: OutputSteps<Result>): Promise<Result> {
  let step = steps.next();
  while (!step.done) {
    let parsed: OutputParseResult;
    try {
      parsed = await step.value.schema.safeParseAsync(step.value.value);
    } catch (error) {
      step = steps.throw(error);
      continue;
    }
    step = steps.next(parsed);
  }
  return step.value;
}

/** The CallToolResult for a tool's raw result; a schema whose validator is asynchronous needs {@link buildParsedToolResultAsync}. */
export function buildParsedToolResult(
  declaredDescriptor: any,
  raw: unknown,
  options: OutputParseOptions = {},
): ParsedToolResult {
  return runOutputSteps(parsedToolResultSteps(declaredDescriptor, raw, options));
}

/** {@link buildParsedToolResult}, awaiting a Standard Schema validator or a Zod refinement that is asynchronous. */
export function buildParsedToolResultAsync(
  declaredDescriptor: unknown,
  raw: unknown,
  options: OutputParseOptions = {},
): Promise<ParsedToolResult> {
  return runOutputStepsAsync(parsedToolResultSteps(declaredDescriptor, raw, options));
}

function* parsedToolResultSteps(
  declaredDescriptor: any,
  raw: unknown,
  options: OutputParseOptions,
): OutputSteps<ParsedToolResult> {
  const descriptor = withZodSchemas(declaredDescriptor);
  if (yield* returnedCallToolResultSteps(descriptor, raw, options)) {
    return yield* withDeclaredStructuredContent(descriptor, raw as ParsedToolResult, options);
  }

  const content: ContentBlock[] = [];
  let structuredData: Record<string, any> | undefined;

  // No outputSchema → the best effort: treat the result as structured JSON and text fallback
  if (!descriptor) {
    const structuredContent = toStructuredContent(raw);
    const sanitized = structuredContent ?? raw;
    content.push(makeJsonTextContent(sanitized));
    return { content, structuredContent };
  }

  if (Array.isArray(descriptor)) {
    // Multiple content items; expect raw to be an array of the same length.
    const values = Array.isArray(raw) ? raw : [raw];
    const parsedItems: Array<{ blocks: ContentBlock[]; parsedValue?: any; isPrimitive: boolean }> = [];

    // Parse all items first
    for (const [idx, singleDescriptor] of descriptor.entries()) {
      const value = values[idx];
      const { blocks, parsedValue, isPrimitive } = yield* parseSingleValue(
        singleDescriptor,
        value,
        options,
        String(idx),
      );
      parsedItems.push({ blocks, parsedValue, isPrimitive });
      content.push(...blocks);
    }

    // Check if we have at least one non-primitive item
    const hasNonPrimitive = parsedItems.some((item) => !item.isPrimitive);

    if (hasNonPrimitive && parsedItems.length > 1) {
      // Multiple items with at least one non-string/primitive: use numeric indices
      structuredData = {};
      parsedItems.forEach((item, idx) => {
        if (item.parsedValue !== undefined) {
          structuredData![idx] = item.parsedValue;
        }
      });
    } else if (parsedItems.length === 1 && parsedItems[0].parsedValue !== undefined) {
      // Single item: wrap primitives in {content: value}, use objects directly
      if (parsedItems[0].isPrimitive) {
        structuredData = { content: parsedItems[0].parsedValue };
      } else if (typeof parsedItems[0].parsedValue === 'object' && parsedItems[0].parsedValue !== null) {
        // Non-primitive object (date, json, etc.) - use directly
        structuredData = parsedItems[0].parsedValue;
      } else {
        // Non-primitive but not an object (shouldn't happen, but handle it)
        structuredData = { content: parsedItems[0].parsedValue };
      }
    } else if (hasNonPrimitive) {
      // Multiple items but only one has a value
      structuredData = {};
      parsedItems.forEach((item, idx) => {
        if (item.parsedValue !== undefined) {
          structuredData![idx] = item.parsedValue;
        }
      });
    }
  } else {
    const { blocks, parsedValue, isPrimitive } = yield* parseSingleValue(descriptor, raw, options);
    content.push(...blocks);

    // Single item: wrap primitives in {content: value}, use objects directly
    if (parsedValue !== undefined) {
      if (isPrimitive) {
        structuredData = { content: parsedValue };
      } else if (typeof parsedValue === 'object' && parsedValue !== null) {
        // Non-primitive object (date, json, etc.) - use directly
        structuredData = parsedValue;
      } else {
        // Non-primitive but not an object (number, boolean, etc.) - wrap it
        structuredData = { content: parsedValue };
      }
    }
  }

  const result: ParsedToolResult = { content };

  // Add structuredContent if we have structured data
  if (structuredData !== undefined) {
    result.structuredContent = structuredData;
  }

  return result;
}

/**
 * Whether `raw` is a `CallToolResult` the tool returned, not its own data: a value with an empty `content` list and no
 * `structuredContent` that the tool's object `outputSchema` accepts is the tool's data.
 */
export function isReturnedCallToolResult(
  descriptor: unknown,
  raw: unknown,
  options: Pick<OutputParseOptions, 'outputJsonSchema'> = {},
): raw is ParsedToolResult {
  return runOutputSteps(returnedCallToolResultSteps(withZodSchemas(descriptor), raw, options));
}

/** {@link isReturnedCallToolResult}, awaiting an asynchronous validator. */
export function isReturnedCallToolResultAsync(
  descriptor: unknown,
  raw: unknown,
  options: Pick<OutputParseOptions, 'outputJsonSchema'> = {},
): Promise<boolean> {
  return runOutputStepsAsync(returnedCallToolResultSteps(withZodSchemas(descriptor), raw, options));
}

function* returnedCallToolResultSteps(
  descriptor: unknown,
  raw: unknown,
  options: Pick<OutputParseOptions, 'outputJsonSchema'>,
): OutputSteps<boolean> {
  if (!isCallToolResult(raw)) return false;
  if (raw.content.length > 0 || raw.structuredContent !== undefined || raw.isError) return true;
  const schema = structuredOutputSchemaOf(descriptor, options.outputJsonSchema);
  return !schema || !(yield* safeParseStep(schema, raw)).success;
}

/** An output descriptor with each Standard Schema or JSON Schema object in it as the Zod schema that validates through it. */
function withZodSchemas(descriptor: unknown): unknown {
  if (Array.isArray(descriptor)) return descriptor.map(withZodSchemas);
  if (isZodSchema(descriptor) || isEntryZodRawShape(descriptor)) return descriptor;
  const isSchema = isStandardSchema(descriptor) || (typeof descriptor === 'object' && descriptor !== null);
  return isSchema ? resolveEntrySchema(descriptor).zod : descriptor;
}

/** The SDK's own answers that ask the model to collect an elicitation's input; they carry no `structuredContent`. */
const elicitationFallbacks = new WeakSet<object>();

/** Mark `answer` as the SDK's elicitation fallback, which `outputSchema` validation leaves as it is. */
export function asElicitationFallback<Answer extends object>(answer: Answer): Answer {
  elicitationFallbacks.add(answer);
  return answer;
}

/**
 * A CallToolResult the tool returned itself, its `structuredContent` parsed against the tool's object
 * `outputSchema` and undeclared-keys policy, and the text block that repeats it rebuilt to match.
 */
function* withDeclaredStructuredContent(
  descriptor: unknown,
  result: ParsedToolResult,
  options: OutputParseOptions,
): OutputSteps<ParsedToolResult> {
  const schema = structuredOutputSchemaOf(descriptor, options.outputJsonSchema);
  if (!schema || result.isError || elicitationFallbacks.has(result)) return result;
  const { structuredContent } = result;
  const parsed = yield* declaredStructuredContent(schema, structuredContent);
  if ('error' in parsed) {
    if (
      resolveStructuredContentValidation({ validateStructuredContent: options.validateStructuredContent }) === 'enforce'
    ) {
      throw parsed.error;
    }
    options.onInvalidStructuredContent?.();
    return result;
  }
  const declared = toStructuredContent(applyUndeclaredKeysPolicy(schema, structuredContent, parsed.declared, options));
  const sent: unknown = JSON.parse(JSON.stringify(structuredContent));
  if (isSameJson(declared, sent)) return result;
  const content = result.content.map((block) =>
    block.type === 'text' && repeatsJson(block.text, sent) ? { ...block, text: JSON.stringify(declared) } : block,
  );
  return { ...result, content, structuredContent: declared };
}

/** Whether `text` is JSON for `value`, however it is spaced or its keys are ordered. */
function repeatsJson(text: string, value: unknown): boolean {
  try {
    return isSameJson(JSON.parse(text), value);
  } catch {
    return false;
  }
}

function isSameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => isSameJson(item, right[index]))
    );
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left);
  return (
    leftKeys.length === Object.keys(right).length &&
    leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && isSameJson(left[key], right[key]))
  );
}

/** The declared part of a returned `structuredContent`, or why it misses the `outputSchema` (a missing one does). */
function* declaredStructuredContent(
  schema: z.ZodType,
  structuredContent: unknown,
): OutputSteps<{ declared: unknown } | { error: InvalidOutputError }> {
  if (structuredContent === undefined)
    return { error: new InvalidOutputError({ reason: 'missing structuredContent' }) };
  try {
    return { declared: yield* parseDeclaredOutput(schema, structuredContent) };
  } catch (error) {
    return { error: error instanceof InvalidOutputError ? error : new InvalidOutputError() };
  }
}

/** Zod wrappers whose answer has the shape of the schema they wrap. */
const SHAPE_KEEPING_WRAPPERS: ReadonlySet<string> = new Set([
  'readonly',
  'optional',
  'nullable',
  'default',
  'prefault',
  'nonoptional',
  'catch',
]);

/**
 * Whether a schema answers a JSON object, as a `CallToolResult`'s `structuredContent` is: an object or a record, a
 * union or an intersection of nothing else, a pipe from one, or one of them behind `z.lazy()` or a shape-keeping wrapper.
 */
function answersObject(
  schema: unknown,
  outputJsonSchema?: Record<string, unknown>,
  lazies: ReadonlySet<object> = new Set(),
): boolean {
  const bridgeSource = bridgedSchemaSource(schema);
  if (bridgeSource) return describesObject(bridgeSource, outputJsonSchema);
  const def = (schema as { _zod?: { def?: Record<string, unknown> } } | null | undefined)?._zod?.def;
  if (!def) return false;
  const type = String(def['type']);
  if (type === 'object' || type === 'record') return true;
  if (type === 'lazy') {
    const inner = (def['getter'] as () => unknown)();
    return !lazies.has(def) && answersObject(inner, undefined, new Set([...lazies, def]));
  }
  if (type === 'pipe') return answersObject(def['in'], undefined, lazies);
  if (type === 'union') {
    return (def['options'] as unknown[]).every((option) => answersObject(option, undefined, lazies));
  }
  if (type === 'intersection') {
    return answersObject(def['left'], undefined, lazies) && answersObject(def['right'], undefined, lazies);
  }
  return SHAPE_KEEPING_WRAPPERS.has(type) && answersObject(def['innerType'], undefined, lazies);
}

/**
 * Whether a Standard Schema or JSON Schema output describes a JSON object, as tools/list decides it: by the tool's
 * `outputJsonSchema` when set, else the schema's own, an object or a union or `$ref` of objects only.
 */
function describesObject(
  source: NonNullable<ReturnType<typeof bridgedSchemaSource>>,
  outputJsonSchema: Record<string, unknown> | undefined,
): boolean {
  try {
    const json = outputJsonSchema ?? source.jsonSchema('output');
    return json !== undefined && asObjectOutputSchema(json) !== null;
  } catch {
    return false;
  }
}

/** The schema an output descriptor gives `structuredContent` as a whole; none for a scalar, a list or a literal. */
function structuredOutputSchemaOf(
  descriptor: unknown,
  outputJsonSchema?: Record<string, unknown>,
): z.ZodType | undefined {
  if (descriptor instanceof z.ZodType) return answersObject(descriptor, outputJsonSchema) ? descriptor : undefined;
  return !Array.isArray(descriptor) && isZodRawShape(descriptor) ? z.object(descriptor) : undefined;
}

/**
 * Parse a single schema descriptor + value into one or more ContentBlocks.
 *
 * Returns:
 *   - blocks: content blocks to append
 *   - parsedValue: the parsed/validated value (for structuredContent)
 *   - isPrimitive: whether this is a primitive string type
 */
function* parseSingleValue(
  descriptor: any,
  value: unknown,
  options: OutputParseOptions,
  path?: string,
): OutputSteps<{ blocks: ContentBlock[]; parsedValue?: any; isPrimitive: boolean }> {
  // Literal primitives + special content types
  if (typeof descriptor === 'string') {
    switch (descriptor) {
      case 'string':
        if (typeof value !== 'string') throw literalMismatch(descriptor, path);
        return {
          blocks: [makePrimitiveTextContent(value)],
          parsedValue: value,
          isPrimitive: true,
        };

      // A non-finite number is left to the `output.allowNonFinite` policy, applied when the call finalizes
      case 'number':
        if (typeof value !== 'number') throw literalMismatch(descriptor, path);
        return {
          blocks: [makePrimitiveTextContent(value)],
          parsedValue: value,
          isPrimitive: false,
        };

      case 'boolean':
        if (typeof value !== 'boolean') throw literalMismatch(descriptor, path);
        return {
          blocks: [makePrimitiveTextContent(value)],
          parsedValue: value,
          isPrimitive: false,
        };

      case 'date': {
        const dateValue = toValidDate(value);
        if (!dateValue) throw literalMismatch(descriptor, path);
        return makeDateResult(dateValue);
      }

      case 'image':
        return { blocks: toContentBlocks(ImageOutputSchema, descriptor, value, path), isPrimitive: false };

      case 'audio':
        return { blocks: toContentBlocks(AudioOutputSchema, descriptor, value, path), isPrimitive: false };

      case 'resource':
        return { blocks: toContentBlocks(ResourceOutputSchema, descriptor, value, path), isPrimitive: false };

      case 'resource_link':
        return { blocks: toContentBlocks(ResourceLinkOutputSchema, descriptor, value, path), isPrimitive: false };

      default:
        // Unknown literal: just stringify as text
        return {
          blocks: [makePrimitiveTextContent(value)],
          parsedValue: value,
          isPrimitive: true,
        };
    }
  }

  // Zod primitives
  if (descriptor instanceof ZodString) {
    const stringValue = yield* parseAgainstOutputSchema(descriptor, value);
    return {
      blocks: [makePrimitiveTextContent(stringValue)],
      parsedValue: stringValue,
      isPrimitive: true,
    };
  }

  if (descriptor instanceof ZodNumber || descriptor instanceof ZodBoolean) {
    return {
      blocks: [makePrimitiveTextContent(value)],
      parsedValue: yield* parseAgainstOutputSchema(descriptor, value),
      isPrimitive: false,
    };
  }

  if (descriptor instanceof ZodBigInt) {
    return {
      blocks: [makePrimitiveTextContent(value)],
      parsedValue: String(yield* parseAgainstOutputSchema(descriptor, value)),
      isPrimitive: false,
    };
  }

  if (descriptor instanceof ZodDate) {
    return makeDateResult((yield* parseAgainstOutputSchema(descriptor, value)) as Date);
  }

  // Anything else (Zod object/array/union, ZodRawShape, plain object) → JSON/structured
  let parsedValue: any;

  if (descriptor instanceof z.ZodType) {
    parsedValue = toStructuredContent(yield* parseAgainstOutputSchema(descriptor, value, options));
  } else if (isZodRawShape(descriptor)) {
    parsedValue = toStructuredContent(yield* parseAgainstOutputSchema(z.object(descriptor), value, options));
  } else {
    parsedValue = toStructuredContent(value);
  }

  return {
    blocks: [makeJsonTextContent(parsedValue)],
    parsedValue,
    isPrimitive: false,
  };
}

/**
 * The value an output schema accepts, with undeclared keys handled per `options.undeclaredKeys`,
 * or an InvalidOutputError naming the first mismatch, the undeclared keys `'fail'` refuses, or those `'keep'` cannot
 * put back because the schema replaced the object holding them (a coercion to a primitive).
 * A schema with a transform is always stripped: its output cannot be compared with the answer key by key.
 */
function* parseAgainstOutputSchema(
  schema: z.ZodType,
  value: unknown,
  options: OutputParseOptions = {},
): OutputSteps<unknown> {
  return applyUndeclaredKeysPolicy(schema, value, yield* parseDeclaredOutput(schema, value), options);
}

/** `declared`, what the schema accepts of `value`, with the undeclared keys of `value` handled per the policy. */
function applyUndeclaredKeysPolicy(
  schema: z.ZodType,
  value: unknown,
  declared: unknown,
  options: OutputParseOptions,
): unknown {
  const policy = options.undeclaredKeys ?? 'strip';
  if (policy === 'strip' || hasTransform(schema)) return declared;
  const undeclaredKeys = findDroppedKeys(value, declared);
  if (undeclaredKeys.length === 0) return declared;
  switch (policy) {
    case 'keep': {
      const kept = withUndeclaredKeys(value, declared);
      const unkeptKeys = findDroppedKeys(value, kept);
      if (unkeptKeys.length > 0) {
        throw new InvalidOutputError({
          reason: 'undeclared keys the outputSchema cannot keep',
          value: unkeptKeys.join(', '),
        });
      }
      return kept;
    }
    case 'fail':
      throw new InvalidOutputError({ reason: 'undeclared keys', value: undeclaredKeys.join(', ') });
    case 'warn':
      options.onUndeclaredKeys?.(undeclaredKeys);
      return declared;
  }
}

/** `declared` with the keys of `original` its schema dropped put back, at every level. */
function withUndeclaredKeys(original: unknown, declared: unknown): unknown {
  if (original === declared) return declared;
  if (Array.isArray(original) && Array.isArray(declared)) {
    return declared.map((item, index) => withUndeclaredKeys(original[index], item));
  }
  if (!isRecord(original) || !isRecord(declared)) return declared;
  const declaredEntries = Object.entries(declared).map(([key, item]) => [key, withUndeclaredKeys(original[key], item)]);
  const undeclaredEntries = Object.entries(original).filter(
    ([key, item]) => item !== undefined && !Object.prototype.hasOwnProperty.call(declared, key),
  );
  return Object.fromEntries([...declaredEntries, ...undeclaredEntries]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The value an output schema accepts, undeclared keys stripped, or an InvalidOutputError naming the first mismatch. */
function* parseDeclaredOutput(schema: z.ZodType, value: unknown): OutputSteps<unknown> {
  const parseResult = yield* safeParseStep(schema, value);
  if (parseResult.success) {
    return parseResult.data;
  }
  const { issues } = parseResult.error;
  // A non-finite number is left to the `output.allowNonFinite` policy, applied when the call finalizes:
  // parse with finite stand-ins so undeclared fields are still stripped, then put the original numbers back.
  if (issues.every((issue) => isNonFiniteNumberIssue(issue, value))) {
    const withStandIns = issues.reduce(
      (current, issue) => withValueAt(current, issue.path, finiteStandIn(valueAt(value, issue.path) as number)),
      value,
    );
    const retry = yield* safeParseStep(schema, withStandIns);
    if (retry.success) {
      return issues.reduce((parsed, issue) => withValueAt(parsed, issue.path, valueAt(value, issue.path)), retry.data);
    }
  }
  const firstIssue = issues[0];
  throw new InvalidOutputError({
    reason: 'output does not match outputSchema',
    path: firstIssue?.path.length ? firstIssue.path.join('.') : undefined,
  });
}

function isNonFiniteNumberIssue(issue: z.ZodError['issues'][number], root: unknown): boolean {
  if (issue.code !== 'invalid_type' || issue.expected !== 'number') {
    return false;
  }
  const valueAtPath = valueAt(root, issue.path);
  return typeof valueAtPath === 'number' && !Number.isFinite(valueAtPath);
}

/** A finite number on the same side of zero, so range checks still see the value's sign. */
function finiteStandIn(value: number): number {
  return Number.isNaN(value) ? 0 : Math.sign(value) * Number.MAX_VALUE;
}

function valueAt(root: unknown, path: readonly PropertyKey[]): unknown {
  return path.reduce<unknown>(
    (node, key) =>
      typeof node === 'object' && node !== null ? (node as Record<PropertyKey, unknown>)[key] : undefined,
    root,
  );
}

/** A copy of `root` with `replacement` at `path`; the containers along the path are copied, not changed. */
function withValueAt(root: unknown, path: readonly PropertyKey[], replacement: unknown): unknown {
  if (path.length === 0) {
    return replacement;
  }
  const [key, ...rest] = path;
  const container = (Array.isArray(root) ? [...root] : { ...(root as object) }) as Record<PropertyKey, unknown>;
  container[key] = withValueAt(container[key], rest, replacement);
  return container;
}

function isZodRawShape(descriptor: unknown): descriptor is Record<string, z.ZodType> {
  return (
    typeof descriptor === 'object' &&
    descriptor !== null &&
    Object.values(descriptor).every((field) => field instanceof z.ZodType)
  );
}

function makePrimitiveTextContent(value: unknown): TextContent {
  return {
    type: 'text',
    text: value == null ? '' : String(value),
  };
}

function makeJsonTextContent(jsonValue: unknown): TextContent {
  let text: string;
  try {
    text = JSON.stringify(jsonValue);
  } catch {
    text = jsonValue == null ? '' : String(jsonValue);
  }
  return { type: 'text', text };
}

/** The INVALID_OUTPUT error for a value that is not what its `outputSchema` literal declares. */
function literalMismatch(literal: string, path?: string): InvalidOutputError {
  return new InvalidOutputError({ reason: `output does not match outputSchema '${literal}'`, path });
}

/** A valid `Date` from a `Date`, or from a string or number it parses from; undefined otherwise. */
function toValidDate(value: unknown): Date | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value;
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/** A date as ISO 8601 text, so it does not depend on the server's time zone, and as `{ iso, timeInMilli }`. */
function makeDateResult(date: Date): {
  blocks: ContentBlock[];
  parsedValue: Record<string, unknown>;
  isPrimitive: false;
} {
  const iso = date.toISOString();
  return {
    blocks: [makePrimitiveTextContent(iso)],
    parsedValue: { iso, timeInMilli: date.getTime() },
    isPrimitive: false,
  };
}

/**
 * The content blocks a media literal declares: one block, or an array of them, each a valid MCP
 * content block of that type; anything else fails the call with INVALID_OUTPUT.
 */
function toContentBlocks(schema: z.ZodType, literal: string, value: unknown, path?: string): ContentBlock[] {
  const items = Array.isArray(value) ? value : [value];
  return items.map((item, index) => {
    const itemPath = Array.isArray(value) ? [path, index].filter((part) => part !== undefined).join('.') : path;
    if (!schema.safeParse(item).success) throw literalMismatch(literal, itemPath);
    return item as ContentBlock;
  });
}

// ============================================================================
// Tool Definition Utilities for Agents
// ============================================================================

/**
 * Build agent tool definitions from tool entries.
 *
 * Converts `ToolEntry[]` to `AgentToolDefinition[]` format suitable for
 * passing to an LLM adapter. This is a simpler format than full MCP Tool
 * definitions, containing only the information needed by the LLM.
 *
 * @param tools - Array of tool entries from the tool registry
 * @returns Array of agent tool definitions
 *
 * @example
 * ```typescript
 * const tools = scope.tools.getTools(true);
 * const definitions = buildAgentToolDefinitions(tools);
 * ```
 */
export function buildAgentToolDefinitions(tools: ToolEntry[]): AgentToolDefinition[] {
  return tools.map(buildAgentToolDefinition);
}

/** The {@link AgentToolDefinition} of one tool entry: see {@link buildAgentToolDefinitions}. */
export function buildAgentToolDefinition(tool: ToolEntry): AgentToolDefinition {
  const parameters = tool.getInputJsonSchema() ?? { type: 'object', properties: {} };

  return {
    name: tool.metadata.id ?? tool.metadata.name,
    description: tool.metadata.description ?? '',
    parameters,
  };
}
