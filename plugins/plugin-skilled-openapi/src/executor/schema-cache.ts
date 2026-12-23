// file: plugins/plugin-skilled-openapi/src/executor/schema-cache.ts
//
// Per-operation cache of the compiled input and output schemas. `compileSchemaCheck` of the OpenAPI adapter turns the
// JSON Schemas into Zod schemas and leaves out only the keywords it can't check, which `uncheckedKeywordsOf` names.
//
// Cache invalidation: entries are keyed by the operation object, so a swapped
// bundle's operations compile afresh and the old entries are garbage collected.

import { compileSchemaCheck, uncheckedSchemaKeywords } from '@frontmcp/adapters/openapi';
import { z } from '@frontmcp/lazy-zod';

export type CompiledSchema = z.ZodTypeAny;

export interface CompiledOpSchemas {
  input: CompiledSchema;
  output: CompiledSchema;
  /** True when there is no JSON Schema, and any object passes, or when it can't be read, and no value does. */
  inputConversionFailed: boolean;
  outputConversionFailed: boolean;
  /** Why the operation can't be called: a schema of it that can't be read. */
  unreadable?: string;
}

/** The schemas an operation carries; the cache keys on this object, so each applied bundle gets its own. */
export interface OperationSchemas {
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

const compiled = new WeakMap<OperationSchemas, CompiledOpSchemas>();

interface CompiledOne {
  schema: CompiledSchema;
  failed: boolean;
  unreadable?: string;
}

function compileOne(jsonSchema: Record<string, unknown> | undefined): CompiledOne {
  if (!isSchema(jsonSchema)) return { schema: z.looseObject({}), failed: true };
  try {
    return { schema: compileSchemaCheck(jsonSchema).schema, failed: false };
  } catch (error) {
    return { schema: z.never(), failed: true, unreadable: (error as Error).message };
  }
}

function isSchema(jsonSchema: unknown): boolean {
  return typeof jsonSchema === 'object' && jsonSchema !== null;
}

/** The keywords of an operation's schemas that its calls are not checked against, as `<schema> <JSON Pointer>`. */
export function uncheckedKeywordsOf(operation: OperationSchemas): string[] {
  return (['inputSchema', 'outputSchema'] as const).flatMap((name) => {
    if (!isSchema(operation[name])) return [];
    try {
      return uncheckedSchemaKeywords(operation[name]).map((pointer) => `${name} ${pointer}`);
    } catch {
      // A schema that can't be read refuses the calls of its operation, which then say why
      return [];
    }
  });
}

/**
 * Compiled input/output schemas of one operation, built on first access. The cache is keyed by the operation
 * object: an applied bundle brings new operation objects, so a bundle changed without a new version never
 * validates with the old schemas, and a workflow that holds the operations it started with keeps their schemas.
 */
export function getCompiledOpSchemas(operation: OperationSchemas): CompiledOpSchemas {
  const hit = compiled.get(operation);
  if (hit) return hit;

  const input = compileOne(operation.inputSchema);
  const output = compileOne(operation.outputSchema);
  const unreadable = input.unreadable ?? output.unreadable;
  const value: CompiledOpSchemas = {
    input: input.schema,
    output: output.schema,
    inputConversionFailed: input.failed,
    outputConversionFailed: output.failed,
    ...(unreadable === undefined ? {} : { unreadable }),
  };
  compiled.set(operation, value);
  return value;
}
