import { eagerZ, isLazy, toJSONSchema, ZodType, type ZodRawShape } from '@frontmcp/lazy-zod';

import { EntrySchemaError } from '../errors/entry-schema.errors';
import type { JsonSchemaObject, StandardSchemaV1 } from './entry-schema.types';
import { compileJsonSchemaCheck, type JsonSchemaCheck } from './json-schema-check';

export type SchemaIo = 'input' | 'output';
export type JsonSchema = Record<string, unknown>;

/** An entry's schema, whatever library declared it, as the Zod schema FrontMCP parses with and its JSON Schema. */
export interface ResolvedEntrySchema {
  /** `'zod'`, `'json-schema'`, `'typebox'`, or the vendor a Standard Schema names (`'valibot'`, `'arktype'`, ...). */
  readonly vendor: string;
  /** The schema itself for Zod, `z.object()` of a raw shape; any other schema validates inside it through its own validator. */
  readonly zod: ZodType;
  /** The keys the schema declares as a Zod object, `{}` for any other schema. */
  readonly shape: ZodRawShape;
  /** The JSON Schema of the values the schema takes (`'input'`) or gives (`'output'`); undefined when it has none. */
  jsonSchema(io: SchemaIo): JsonSchema | undefined;
}

const JSON_SCHEMA_TARGETS = ['draft-2020-12', 'draft-07'] as const;

/** The symbol TypeBox 0.34 marks its schemas with; TypeBox 1.x uses a non-enumerable `~kind` string instead. */
const TYPEBOX_KIND = Symbol.for('TypeBox.Kind');

const resolvedSchemas = new WeakMap<object, ResolvedEntrySchema>();
const bridgeSources = new WeakMap<ZodType, ResolvedEntrySchema>();

/** A Zod 4 schema, recognised by its `_zod` definition so a second copy of zod is recognised too. */
export function isZodSchema(value: unknown): value is ZodType {
  if (value instanceof ZodType) return true;
  const internals = (value as { _zod?: { def?: unknown } } | null | undefined)?._zod;
  return typeof internals?.def === 'object' && internals.def !== null;
}

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  const props = (value as { '~standard'?: { validate?: unknown } } | null | undefined)?.['~standard'];
  return typeof props?.validate === 'function';
}

/** A plain object whose values are all Zod schemas, `{}` included: FrontMCP's `{ city: z.string() }` shorthand. */
export function isZodRawShape(value: unknown): value is ZodRawShape {
  return isPlainObject(value) && Object.values(value).every(isZodSchema);
}

/** The schema an entry declared, resolved once per schema object. */
export function resolveEntrySchema(schema: unknown): ResolvedEntrySchema {
  // An ArkType schema is a function
  const isObjectLike = (typeof schema === 'object' && schema !== null) || typeof schema === 'function';
  if (!isObjectLike) throw unsupportedSchema(schema);
  let resolved = resolvedSchemas.get(schema);
  if (!resolved) {
    resolved = resolveUncached(schema);
    resolvedSchemas.set(schema, resolved);
  }
  return resolved;
}

/** The keys a schema declares as a Zod object (a raw shape or `z.object()`), `{}` for none or any other schema. */
export function declaredShapeOf(schema: unknown): ZodRawShape {
  return schema === undefined || schema === null ? {} : resolveEntrySchema(schema).shape;
}

/** The Zod schema a declared output is checked with; none for no schema, an output literal, a list or an empty raw shape. */
export function outputCheckOf(schema: unknown): ZodType | undefined {
  if (!schema || typeof schema === 'string' || Array.isArray(schema)) return undefined;
  if (isZodRawShape(schema) && Object.keys(schema).length === 0) return undefined;
  return resolveEntrySchema(schema).zod;
}

/**
 * The JSON Schema FrontMCP itself checks a declared schema's values with; none where the schema's own library does, or
 * where that library cannot convert it.
 */
export function checkedJsonSchemaOf(schema: unknown): object | undefined {
  // A lazy Zod schema is not built for this
  if (isLazy(schema) || isZodSchema(schema) || isZodRawShape(schema)) return undefined;
  if (!isStandardSchema(schema)) return isPlainObject(schema) ? schema : undefined;
  if (schema['~standard'].vendor !== 'json-schema') return undefined;
  try {
    return resolveEntrySchema(schema).jsonSchema('input');
  } catch {
    return undefined;
  }
}

/** The declared schema a Zod schema stands for when FrontMCP built it around a Standard Schema or a JSON Schema. */
export function bridgedSchemaSource(schema: unknown): ResolvedEntrySchema | undefined {
  return isZodSchema(schema) ? bridgeSources.get(schema) : undefined;
}

/**
 * The JSON Schema of an entry's declared schema: `declared` when given, otherwise the schema's own. A schema that gives
 * none, or fails to convert, throws an EntrySchemaError naming the entry and the field.
 */
export function requiredJsonSchema(
  entry: string,
  field: 'inputSchema' | 'outputSchema' | 'argsSchema',
  schema: unknown,
  io: SchemaIo,
  declared?: JsonSchemaObject,
): JsonSchema {
  if (declared) return { ...declared };
  const resolved = resolveEntrySchema(schema);
  let converted: JsonSchema | undefined;
  try {
    converted = resolved.jsonSchema(io);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new EntrySchemaError(`${entry}: its ${field} cannot be converted to JSON Schema (${reason}).`);
  }
  if (converted) return converted;
  const jsonField = field.replace(/Schema$/, 'JsonSchema');
  throw new EntrySchemaError(
    `${entry}: its ${field} (a ${resolved.vendor} schema) gives no JSON Schema, which MCP clients need. ` +
      `Use a schema that implements Standard JSON Schema (for Valibot, wrap it in toStandardJsonSchema() from ` +
      `@valibot/to-json-schema), or set ${jsonField} to its JSON Schema.`,
  );
}

/**
 * The Zod schema an elicitation form's answer is checked with (#1841): a Zod schema as it is, a raw shape as
 * `z.object()`, and a Standard Schema, TypeBox or JSON Schema object as the Zod schema FrontMCP builds around it.
 */
export function elicitFormSchemaOf(schema: unknown): ZodType {
  return isZodSchema(schema) ? schema : resolveEntrySchema(schema).zod;
}

/**
 * The `requestedSchema` an elicitation sends for a form schema: the declared schema's own JSON Schema when FrontMCP built
 * `schema` around one, else Zod's. A form is a flat object, as MCP asks: a root that is not an object, a nested object
 * field, or a schema that gives no JSON Schema throws an EntrySchemaError.
 */
export function elicitRequestedSchemaOf(schema: ZodType): JsonSchema {
  const source = bridgedSchemaSource(schema);
  const json = source ? source.jsonSchema('input') : (toJSONSchema(schema) as JsonSchema);
  if (!json) {
    throw new EntrySchemaError(
      `An elicitation form (a ${source?.vendor} schema) gives no JSON Schema, which the client needs: use a schema ` +
        `that implements Standard JSON Schema (for Valibot, wrap it in toStandardJsonSchema()).`,
    );
  }
  if (json['type'] !== 'object') {
    throw new EntrySchemaError('An elicitation form must describe an object, as MCP asks for named fields.');
  }
  const properties = (json['properties'] ?? {}) as Record<string, { type?: unknown }>;
  const nested = Object.keys(properties).filter((name) => properties[name]?.type === 'object');
  if (nested.length > 0) {
    throw new EntrySchemaError(`An elicitation form is flat, as MCP asks: ${nested.join(', ')} is an object.`);
  }
  return json;
}

/** A JSON Schema an entry's input must have: an object at the root, as MCP lists arguments. */
export function assertObjectInputJsonSchema(entry: string, json: JsonSchema, field = 'inputSchema'): JsonSchema {
  if (json['type'] === 'object') return json;
  throw new EntrySchemaError(
    `${entry}: its ${field} must describe an object, as MCP lists arguments, ` +
      `but its JSON Schema has type ${JSON.stringify(json['type'] ?? 'unset')}.`,
  );
}

/** How zod refers to a schema registered with an id, or to a reused one: `#/$defs/<name>`. */
const DEFINITION_REF_PREFIX = '#/$defs/';

/**
 * The JSON Schema MCP accepts as a tool's `outputSchema`: an object schema as is, or a union
 * (`anyOf` / `oneOf`) or `$ref` that resolves to object schemas only, typed `object` at the top level.
 */
export function asObjectOutputSchema(json: Record<string, unknown>): Record<string, unknown> | null {
  if (json['type'] === 'object') return json;
  return isObjectSchema(json, json['$defs'], new Set()) ? { type: 'object', ...json } : null;
}

/** True for an object schema, a `#/$defs/` reference to one, or a union of those. */
function isObjectSchema(schema: unknown, definitions: unknown, followedRefs: ReadonlySet<string>): boolean {
  if (typeof schema !== 'object' || schema === null) return false;
  const node = schema as Record<string, unknown>;
  if (node['type'] === 'object') return true;
  const ref = node['$ref'];
  if (typeof ref === 'string') {
    // Each `#/$defs/` reference is followed once: a recursive union can loop a validator forever
    if (!ref.startsWith(DEFINITION_REF_PREFIX) || followedRefs.has(ref)) return false;
    const definition = (definitions as Record<string, unknown> | undefined)?.[ref.slice(DEFINITION_REF_PREFIX.length)];
    return isObjectSchema(definition, definitions, new Set([...followedRefs, ref]));
  }
  const members = node['anyOf'] ?? node['oneOf'];
  return (
    Array.isArray(members) &&
    members.length > 0 &&
    members.every((member) => isObjectSchema(member, definitions, followedRefs))
  );
}

function resolveUncached(schema: object): ResolvedEntrySchema {
  if (isZodSchema(schema)) return zodSchema(schema);
  if (isStandardSchema(schema)) return standardSchema(schema);
  if (isZodRawShape(schema)) return zodSchema(eagerZ.object(schema), schema);
  if (isTypeBoxSchema(schema)) return jsonSchemaObject(JSON.parse(JSON.stringify(schema)), 'typebox');
  if (isPlainObject(schema)) return jsonSchemaObject(schema);
  throw unsupportedSchema(schema);
}

function zodSchema(schema: ZodType, shape?: ZodRawShape): ResolvedEntrySchema {
  return {
    vendor: 'zod',
    zod: schema,
    shape: shape ?? zodObjectShape(schema),
    jsonSchema: (io) => toJSONSchema(schema, { io, unrepresentable: 'any' }) as JsonSchema,
  };
}

function standardSchema(schema: StandardSchemaV1): ResolvedEntrySchema {
  const props = schema['~standard'];
  const converter = (props as { jsonSchema?: StandardJsonSchemaConverter }).jsonSchema;
  return bridged(
    props.vendor,
    (value) => props.validate(value),
    (io) => convertWith(converter, io),
  );
}

/** A TypeBox schema, of 0.34 or 1.x: JSON Schema with TypeBox's markers, which the listed copy leaves out. */
export function isTypeBoxSchema(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (TYPEBOX_KIND in value) return true;
  const kind = Object.getOwnPropertyDescriptor(value, '~kind');
  return typeof kind?.value === 'string' && kind.enumerable === false;
}

function jsonSchemaObject(schema: JsonSchemaObject, vendor = 'json-schema'): ResolvedEntrySchema {
  let check: JsonSchemaCheck | undefined;
  const validate = (value: unknown): StandardSchemaV1.Result<unknown> => {
    check ??= compileJsonSchemaCheck(schema);
    const issues = check(value);
    return issues ? { issues } : { value };
  };
  return bridged(vendor, validate, () => ({ ...schema }));
}

type Validate = (value: unknown) => StandardSchemaV1.Result<unknown> | Promise<StandardSchemaV1.Result<unknown>>;

function bridged(vendor: string, validate: Validate, jsonSchema: (io: SchemaIo) => JsonSchema | undefined) {
  const zod = eagerZ.unknown().transform((value, ctx) => {
    const result = validate(value);
    return result instanceof Promise ? result.then((settled) => settle(settled, ctx)) : settle(result, ctx);
  });
  const resolved: ResolvedEntrySchema = { vendor, zod, shape: {}, jsonSchema };
  bridgeSources.set(zod, resolved);
  return resolved;
}

type IssueSink = { addIssue(issue: { code: 'custom'; message: string; path: (string | number)[] }): void };

function settle(result: StandardSchemaV1.Result<unknown>, ctx: IssueSink): unknown {
  if (!result.issues) return result.value;
  for (const issue of result.issues) ctx.addIssue({ code: 'custom', message: issue.message, path: issuePath(issue) });
  return eagerZ.NEVER;
}

/** A Standard Schema issue's path as plain keys: `{ key }` segments unwrapped, symbols as their description. */
export function issuePath(issue: StandardSchemaV1.Issue): (string | number)[] {
  return (issue.path ?? []).map((segment) => {
    const key = typeof segment === 'object' && segment !== null ? segment.key : segment;
    return typeof key === 'symbol' ? String(key.description ?? '') : key;
  });
}

interface StandardJsonSchemaConverter {
  input(options: { target: string }): JsonSchema;
  output(options: { target: string }): JsonSchema;
}

function convertWith(converter: StandardJsonSchemaConverter | undefined, io: SchemaIo): JsonSchema | undefined {
  if (!converter) return undefined;
  let lastError: unknown;
  for (const target of JSON_SCHEMA_TARGETS) {
    try {
      return converter[io]({ target });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function zodObjectShape(schema: ZodType): ZodRawShape {
  const def = (schema as { _zod?: { def?: { type?: string } } })._zod?.def;
  return def?.type === 'object' ? (schema as unknown as { shape: ZodRawShape }).shape : {};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function unsupportedSchema(schema: unknown): EntrySchemaError {
  const kind = schema === null ? 'null' : Array.isArray(schema) ? 'an array' : typeof schema;
  return new EntrySchemaError(
    `A schema must be a Zod schema or raw shape, a Standard Schema or a JSON Schema object; got ${kind}.`,
  );
}
