import type z from '@frontmcp/lazy-zod';
import type { StandardSchemaV1 } from '@frontmcp/protocol';

export type { StandardSchemaV1 };

/** A plain JSON Schema object (draft 2020-12 or draft-07), as `tools/list` sends it. */
export type JsonSchemaObject = { readonly [keyword: string]: unknown };

declare const jsonSchemaValueType: unique symbol;

/** A JSON Schema object that carries the type of the value it accepts, made with {@link jsonSchema}. */
export type TypedJsonSchema<Value> = JsonSchemaObject & { readonly [jsonSchemaValueType]: Value };

/**
 * A TypeBox schema, which is JSON Schema: TypeBox 0.34 (`@sinclair/typebox`) carries its value type in `static`, and
 * TypeBox 1.x (`typebox`) marks it with `~kind` (type it with `jsonSchema<Static<typeof Schema>>(Schema)`).
 */
export type TypeBoxSchema = { readonly static: unknown; readonly params: unknown[] } | { readonly '~kind': string };

/**
 * A schema FrontMCP takes for an entry's input or output: a Zod raw shape (`{ city: z.string() }`), any
 * Standard Schema v1 (Zod, Valibot, ArkType, Effect Schema, ...), a TypeBox schema or a plain JSON Schema object.
 */
export type EntrySchema = z.ZodRawShape | StandardSchemaV1 | JsonSchemaObject | TypeBoxSchema;

/**
 * The value an {@link EntrySchema} gives the entry once it accepts it: a TypeBox 0.34 schema gives its `static` type,
 * and a plain JSON Schema a record.
 */
export type InferEntrySchema<Schema> = Schema extends StandardSchemaV1
  ? StandardSchemaV1.InferOutput<Schema>
  : Schema extends { readonly static: infer Value; readonly params: unknown[] }
    ? Value
    : Schema extends z.ZodRawShape
      ? z.output<z.ZodObject<Schema>>
      : Schema extends { readonly [jsonSchemaValueType]: infer Value }
        ? Value
        : Record<string, unknown>;
