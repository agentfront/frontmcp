// file: plugins/plugin-skilled-openapi/src/executor/schema-cache.ts
//
// Per-operation compiled-Zod cache for hidden-op input/output
// validation. Uses Zod 4's native `z.fromJSONSchema` (semi-experimental but
// stable for the JSON Schema subset OpenAPI bundles produce — type/properties/
// required/additionalProperties/enum/format/items/min,max), avoiding the
// `zod-from-json-schema` external dep entirely.
//
// Reuses the SDK's flow-style `parseInput` / `safeParseOutput` semantics:
//   - parseInput throws on invalid input (caller surfaces as ok:false)
//   - safeParseOutput returns { success, data, error } so the executor can
//     return a structured envelope instead of crashing.
//
// Cache invalidation: entries are keyed by the operation object, so a swapped
// bundle's operations compile afresh and the old entries are garbage collected.

import { schemaPicker, STEP_LIMIT_REACHED, withoutUnresolvedRefs } from '@frontmcp/adapters/openapi';
import { z } from '@frontmcp/lazy-zod';

export type CompiledSchema = z.ZodTypeAny;

export interface CompiledOpSchemas {
  input: CompiledSchema;
  output: CompiledSchema;
  /** The schema to check a value with: see `schemaPicker` of the OpenAPI adapter. */
  inputFor(value: unknown): CompiledSchema;
  outputFor(value: unknown): CompiledSchema;
  /** True when the JSON Schema couldn't be converted (we fall back to a permissive schema). */
  inputConversionFailed: boolean;
  outputConversionFailed: boolean;
}

/** The schemas an operation carries; the cache keys on this object, so each applied bundle gets its own. */
export interface OperationSchemas {
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

const compiled = new WeakMap<OperationSchemas, CompiledOpSchemas>();

function compileOne(jsonSchema: Record<string, unknown> | undefined): {
  schema: CompiledSchema;
  failed: boolean;
} {
  if (!jsonSchema || typeof jsonSchema !== 'object') {
    // Permissive — but the executor's mapper-derived path-param check will still
    // reject obvious garbage (forbidden chars). Same fallback the adapter uses
    // when JSON Schema is missing.
    return { schema: z.looseObject({}), failed: true };
  }
  try {
    // `z.fromJSONSchema` is exported from `zod/v4/classic/from-json-schema`
    // and re-exported on the top-level `z`. The lazy-zod proxy doesn't
    // intercept it (not a HEAVY_FACTORY) so this falls through to real zod.
    const zodSchema = z.fromJSONSchema(
      jsonSchema as Parameters<typeof z.fromJSONSchema>[0],
      {
        defaultTarget: 'draft-2020-12',
      } as Parameters<typeof z.fromJSONSchema>[1],
    );
    if (typeof (zodSchema as { parse?: unknown })?.parse !== 'function') {
      return { schema: z.looseObject({}), failed: true };
    }
    return { schema: zodSchema as CompiledSchema, failed: false };
  } catch {
    return { schema: z.looseObject({}), failed: true };
  }
}

/**
 * What the calls of an operation are not checked against: all of its input schema, or places in it as JSON Pointers.
 * The compiled schema is not kept, as an applied bundle can have far more operations than are ever called.
 */
export function uncheckedInputsOf({ inputSchema }: OperationSchemas): { all: boolean; places: string[] } {
  const { schema, unchecked } = withoutUnresolvedRefs(inputSchema);
  return { all: compileOne(schema as OperationSchemas['inputSchema']).failed, places: unchecked };
}

function compilePicker(jsonSchema: Record<string, unknown>, undecided: CompiledSchema) {
  const { schema, failed } = compileOne(jsonSchema);
  if (failed) return { schema, failed, schemaFor: () => schema };
  const compile = (rest: unknown) => compileOne(rest as Record<string, unknown>).schema;
  return { schema, failed, schemaFor: schemaPicker(jsonSchema, schema, { compile, undecided }) };
}

/**
 * Compiled input/output schemas of one operation, built on first access. The cache is keyed by the operation
 * object: an applied bundle brings new operation objects, so a bundle changed without a new version never
 * validates with the old schemas, and a workflow that holds the operations it started with keeps their schemas.
 */
export function getCompiledOpSchemas(operation: OperationSchemas): CompiledOpSchemas {
  const hit = compiled.get(operation);
  if (hit) return hit;

  const inputSchema = withoutUnresolvedRefs(operation.inputSchema).schema as OperationSchemas['inputSchema'];
  const input = compilePicker(inputSchema, z.never(STEP_LIMIT_REACHED));
  const output = compilePicker(operation.outputSchema, z.unknown());
  const value: CompiledOpSchemas = {
    input: input.schema,
    output: output.schema,
    inputFor: input.schemaFor,
    outputFor: output.schemaFor,
    inputConversionFailed: input.failed,
    outputConversionFailed: output.failed,
  };
  compiled.set(operation, value);
  return value;
}
