// file: plugins/plugin-skilled-openapi/src/executor/schema-cache.ts
//
// Per-operation cache of the compiled input and output schemas. `compileSchemaCheck` and `compileAnswerCheck` of the
// OpenAPI adapter turn the JSON Schemas into Zod schemas and leave out only the keywords they can't check, which
// `readOperationSchemas` names. That function reads the schemas of a whole bundle when it is applied.
//
// The cache is keyed by the operation object, so a swapped bundle's operations compile afresh. It has one limit for the
// process, whatever the bundles hold.

import {
  checkValue,
  compileAnswerCheck,
  compileSchemaCheck,
  countSchemaCheck,
  SchemaPartsError,
  SchemaPartsMeter,
  type CheckedAnswer,
  type CountedSchema,
  type ValueCheckOptions,
} from '@frontmcp/adapter-openapi';
import { z } from '@frontmcp/lazy-zod';
import { slowPatternsIn } from '@frontmcp/utils';

export type CompiledSchema = z.ZodTypeAny;

export interface CompiledOpSchemas {
  input: CompiledSchema;
  /** Checks an answer with the output schema. A text of it that is too long to match is no reason to refuse it. */
  checkAnswer(answer: unknown, options?: ValueCheckOptions): CheckedAnswer;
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

/**
 * The most parts of the checks that are kept at the same time. A part keeps up to 3.6 KB once a call was refused, so they
 * keep about 150 MB at most. An operation of an ordinary API has 100 to 300.
 */
export const MAX_KEPT_PARTS = 40_000;

/** The checks that are kept, from the one that was used the longest time ago to the last one. */
const compiled = new Map<OperationSchemas, { schemas: CompiledOpSchemas; parts: number }>();
let keptParts = 0;

/** How many parts the checks of an operation keep, known before they are compiled. */
const counted = new WeakMap<OperationSchemas, number>();

/** The schemas that could not be counted, and why: no value is checked with them. */
const uncountable = new WeakMap<object, unknown>();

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
    if (uncountable.has(jsonSchema)) throw uncountable.get(jsonSchema);
    return { check: compile(jsonSchema), failed: false };
  } catch (error) {
    return {
      check: ofSchema(z.never()),
      failed: true,
      unreadable: error instanceof Error ? error.message : String(error),
    };
  }
}

function isSchema(jsonSchema: unknown): boolean {
  return typeof jsonSchema === 'object' && jsonSchema !== null;
}

/** What the schemas of an operation have that an operator should know, each as `<schema> <JSON Pointer>`. */
export interface SchemaFindings {
  /** The keywords that its calls are not checked against. */
  unchecked: string[];
  /** The unions that are too large for the limit of steps: no value in their place is checked. */
  tooLargeUnions: string[];
  /** The objects with more properties than a check can read: no value in their place is checked. */
  tooWideObjects: string[];
}

/**
 * Reads the schemas of the operations of a bundle, before one of them is compiled.
 *
 * @param maxCheckSteps - The limit that inputs and answers will be checked with
 * @throws SchemaPartsError when all schemas together have more than `maxParts` parts, or the checks of one operation would
 *   be too large to keep
 */
export function readOperationSchemas<Operation extends OperationSchemas & { operationId: string }>(
  operations: Iterable<Operation>,
  maxParts: number,
  maxCheckSteps?: number,
): Map<Operation, SchemaFindings> {
  let operationId = '';
  const meter = new SchemaPartsMeter(
    maxParts,
    () =>
      `the schemas of its operations, read up to "${operationId}", have more than ${maxParts} parts. Take operations ` +
      'out of the bundle, or allow more with the option maxSchemaParts',
  );
  const findings = new Map<Operation, SchemaFindings>();
  for (const operation of operations) {
    ({ operationId } = operation);
    const { keptParts: partsOfOperation, ...found } = countSchemas(operation, meter, maxCheckSteps);
    if (partsOfOperation > MAX_KEPT_PARTS) {
      throw new SchemaPartsError(
        `the schemas of its operation "${operationId}" have ${partsOfOperation} parts to check, and ` +
          `${MAX_KEPT_PARTS} can be kept in memory. Make them smaller, or take the operation out of the bundle`,
      );
    }
    findings.set(operation, found);
    counted.set(operation, partsOfOperation);
  }
  return findings;
}

function countSchemas(operation: OperationSchemas, meter: SchemaPartsMeter, maxCheckSteps?: number): CountedSchema {
  const all: CountedSchema = { unchecked: [], tooLargeUnions: [], tooWideObjects: [], keptParts: 0 };
  for (const name of ['inputSchema', 'outputSchema'] as const) {
    if (!isSchema(operation[name])) continue;
    try {
      const schema = countSchemaCheck(operation[name], meter, name === 'outputSchema', maxCheckSteps);
      all.keptParts += schema.keptParts;
      for (const kind of ['unchecked', 'tooLargeUnions', 'tooWideObjects'] as const) {
        for (const pointer of schema[kind]) all[kind].push(`${name} ${pointer}`);
      }
    } catch (error) {
      if (error instanceof SchemaPartsError) throw error;
      // A schema that can't be read refuses the calls of its operation, which then say why
      uncountable.set(operation[name], error);
    }
  }
  return all;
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
 * validates with the old schemas, and a workflow that holds the operations it started with is checked with theirs.
 * The checks that were used the longest time ago make room for others, and are compiled again for the next call. What an
 * operation counts is known from `readOperationSchemas`, which reads every operation that is served.
 */
export function getCompiledOpSchemas(operation: OperationSchemas): CompiledOpSchemas {
  const hit = compiled.get(operation);
  if (hit) {
    // The last one of the map is the last one used
    compiled.delete(operation);
    compiled.set(operation, hit);
    return hit.schemas;
  }

  const input = compileOne(
    operation.inputSchema,
    (schema) => compileSchemaCheck(schema).schema,
    (schema) => schema,
  );
  const output = compileOne(
    operation.outputSchema,
    compileAnswerCheck,
    (schema) => (answer: unknown, options?: ValueCheckOptions) => checkValue(schema, answer, options),
  );
  const unreadable = input.unreadable ?? output.unreadable;
  const value: CompiledOpSchemas = {
    input: input.check,
    checkAnswer: output.check,
    inputConversionFailed: input.failed,
    outputConversionFailed: output.failed,
    ...(unreadable === undefined ? {} : { unreadable }),
  };
  const parts = counted.get(operation) ?? 1;
  compiled.set(operation, { schemas: value, parts });
  keptParts += parts;
  for (const oldest of compiled.keys()) {
    if (keptParts <= MAX_KEPT_PARTS || oldest === operation) break;
    forgetCompiledSchemas(oldest);
  }
  return value;
}

/** Gives the memory of an operation's checks back, such as those of a bundle that is not served any more. */
export function forgetCompiledSchemas(operation: OperationSchemas): void {
  keptParts -= compiled.get(operation)?.parts ?? 0;
  compiled.delete(operation);
}
