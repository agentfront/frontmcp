// file: plugins/plugin-skilled-openapi/src/executor/schema-cache.ts
//
// Per-operation cache of the compiled input and output schemas. `compileSchemaCheck` and `compileAnswerCheck` of the
// OpenAPI adapter turn the JSON Schemas into Zod schemas and leave out only the keywords they can't check, which
// `uncheckedKeywordsOf` names.
//
// Cache invalidation: entries are keyed by the operation object, so a swapped
// bundle's operations compile afresh and the old entries are garbage collected.

import {
  checkValue,
  compileAnswerCheck,
  compileSchemaCheck,
  uncheckedSchemaKeywords,
  type CheckedAnswer,
} from '@frontmcp/adapters/openapi';
import { z } from '@frontmcp/lazy-zod';
import { slowPatternsIn } from '@frontmcp/utils';

export type CompiledSchema = z.ZodTypeAny;

export interface CompiledOpSchemas {
  input: CompiledSchema;
  /** Checks an answer with the output schema. A text of it that is too long to match is no reason to refuse it. */
  checkAnswer(answer: unknown): CheckedAnswer;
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

interface CompiledOne<Check> {
  check: Check;
  failed: boolean;
  unreadable?: string;
}

/** `ofSchema` makes a check of a Zod schema where there is no JSON Schema for `compile`, or none it can read. */
function compileOne<Check>(
  jsonSchema: Record<string, unknown> | undefined,
  compile: (jsonSchema: Record<string, unknown>) => Check,
  ofSchema: (schema: CompiledSchema) => Check,
): CompiledOne<Check> {
  if (!jsonSchema || !isSchema(jsonSchema)) return { check: ofSchema(z.looseObject({})), failed: true };
  try {
    return { check: compile(jsonSchema), failed: false };
  } catch (error) {
    return { check: ofSchema(z.never()), failed: true, unreadable: (error as Error).message };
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

/** A pattern of an operation's schema and where it is, as `<pattern> at <schema> <JSON Pointer>`. */
export interface SlowPattern {
  schema: 'inputSchema' | 'outputSchema';
  place: string;
}

/** The patterns of an operation's schemas that can take too long for a text of 1,000 characters. */
export function slowPatternsOf(operation: OperationSchemas): SlowPattern[] {
  return (['inputSchema', 'outputSchema'] as const).flatMap((schema) =>
    slowPatternsIn(operation[schema]).map(({ pattern, path }) => ({
      schema,
      place: `${pattern} at ${schema} ${path || '/'}`,
    })),
  );
}

/**
 * Compiled input/output schemas of one operation, built on first access. The cache is keyed by the operation
 * object: an applied bundle brings new operation objects, so a bundle changed without a new version never
 * validates with the old schemas, and a workflow that holds the operations it started with keeps their schemas.
 */
export function getCompiledOpSchemas(operation: OperationSchemas): CompiledOpSchemas {
  const hit = compiled.get(operation);
  if (hit) return hit;

  const input = compileOne(
    operation.inputSchema,
    (schema) => compileSchemaCheck(schema).schema,
    (schema) => schema,
  );
  const output = compileOne(
    operation.outputSchema,
    compileAnswerCheck,
    (schema) => (answer: unknown) => checkValue(schema, answer),
  );
  const unreadable = input.unreadable ?? output.unreadable;
  const value: CompiledOpSchemas = {
    input: input.check,
    checkAnswer: output.check,
    inputConversionFailed: input.failed,
    outputConversionFailed: output.failed,
    ...(unreadable === undefined ? {} : { unreadable }),
  };
  compiled.set(operation, value);
  return value;
}
