import { AjvJsonSchemaValidator } from '@frontmcp/protocol';
import { dynamicRefIn, matchLimitCheck, type MatchLimitCheck } from '@frontmcp/utils';

import { EntrySchemaError } from '../errors/entry-schema.errors';
import type { JsonSchemaObject } from './entry-schema.types';

/** One problem a schema found in a value: where it is, as keys from the root, and what is wrong. */
export interface SchemaIssue {
  path: (string | number)[];
  message: string;
}

/** The problems a JSON Schema finds in a value, or `undefined` when it accepts the value. */
export type JsonSchemaCheck = (value: unknown) => SchemaIssue[] | undefined;

interface AjvError {
  instancePath: string;
  keyword: string;
  params: Record<string, unknown>;
  message?: string;
}

interface AjvEngine {
  compile(schema: JsonSchemaObject): ((value: unknown) => boolean) & { errors?: AjvError[] | null };
}

const DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema';

/**
 * A check of values against `schema`, with the MCP SDK's own JSON Schema validator: Ajv on Node, `@cfworker/json-schema`
 * in a browser or Worker build (see @frontmcp/protocol). Each schema has a validator of its own, because one keeps the
 * schemas it compiled under their `$id`: a second schema of the same `$id` would get the first one's check.
 *
 * A value with a text above a limit of `matchLimitCheck` is refused before the validator matches any of its texts.
 */
export function compileJsonSchemaCheck(schema: JsonSchemaObject): JsonSchemaCheck {
  const { limit, check } = compileJsonSchemaSteps(schema);
  return limit ? (value) => limit(value) ?? check(value) : check;
}

/** The two steps of {@link compileJsonSchemaCheck}: `check` counts nothing, so it is only for what `limit` lets through. */
export function compileJsonSchemaSteps(schema: JsonSchemaObject): { limit?: JsonSchemaCheck; check: JsonSchemaCheck } {
  const validatorProvider = new AjvJsonSchemaValidator();
  const unmatchedIn = matchLimitOf(schema, validatorProvider);
  const limit: JsonSchemaCheck = (value) => {
    const unmatched = unmatchedIn?.(value);
    return unmatched && [{ path: unmatched.path, message: unmatched.message }];
  };
  return { ...(unmatchedIn ? { limit } : {}), check: compileUncounted(schema, validatorProvider) };
}

/** `matchLimitCheck` for the way the validator of this build goes through a value. */
export function matchLimitOf(schema: unknown, validator: AjvJsonSchemaValidator): MatchLimitCheck | undefined {
  return matchLimitCheck(schema, 'ajv' in validator ? 'ajv' : 'cfworker');
}

function compileUncounted(schema: JsonSchemaObject, validatorProvider: AjvJsonSchemaValidator): JsonSchemaCheck {
  const engine = (validatorProvider as unknown as { ajv?: AjvEngine }).ajv;
  const declaredDialect = schema['$schema'];
  if (engine && (declaredDialect === undefined || declaredDialect === DRAFT_2020_12)) {
    const validate = engine.compile(schema);
    return (value) => (validate(value) ? undefined : (validate.errors ?? []).map(ajvIssue));
  }
  const validate = validatorProvider.getValidator(readableFor(validatorProvider, schema));
  return (value) => {
    const result = validate(engine ? value : withoutUndefined(value));
    return result.valid ? undefined : messageIssues(result.errorMessage);
  };
}

/**
 * `schema` as the validator of this build reads it: {@link asWorkersRead}.
 *
 * @throws EntrySchemaError for a `$dynamicRef` that `@cfworker/json-schema` comes to: it does not know that keyword, so
 *   whatever stands there would pass
 */
export function readableFor(
  validator: AjvJsonSchemaValidator,
  schema: object,
): Parameters<AjvJsonSchemaValidator['getValidator']>[0] {
  if ('ajv' in validator) return schema as ReturnType<typeof readableFor>;
  const dynamicRef = dynamicRefIn(schema, 'cfworker');
  if (dynamicRef !== undefined) {
    throw new EntrySchemaError(
      `A JSON Schema with the $dynamicRef ${JSON.stringify(dynamicRef)} cannot be checked in a Worker or a browser. ` +
        'Refer to the schema with $ref.',
    );
  }
  return asWorkersRead(schema) as ReturnType<typeof readableFor>;
}

/** The keywords with a value, not a schema, and those with a schema for each name. */
const DATA = new Set(['const', 'enum', 'default', 'examples', 'dependentRequired']);
const NAMED_SCHEMAS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies',
]);

/**
 * `schema` in the form that `@cfworker/json-schema` checks as Ajv does. With `maxContains` and no `minContains`, it would
 * take a list without any item that `contains` asks for.
 */
function asWorkersRead(schema: unknown, isSchema = true): unknown {
  if (typeof schema !== 'object' || schema === null) return schema;
  if (Array.isArray(schema)) return schema.map((part) => asWorkersRead(part, isSchema));
  const read = Object.fromEntries(
    Object.entries(schema).map(([key, part]) => {
      const isData = isSchema && DATA.has(key);
      return [key, isData ? part : asWorkersRead(part, !(isSchema && NAMED_SCHEMAS.has(key)))];
    }),
  );
  const isLimited = isSchema && read['contains'] !== undefined && read['maxContains'] !== undefined;
  return isLimited ? { minContains: 1, ...read } : read;
}

/**
 * `value` without the properties that are `undefined`, which JSON leaves out: `@cfworker/json-schema` throws at one, and
 * takes it for a `required` property.
 */
function withoutUndefined(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map(withoutUndefined);
  const defined = Object.entries(value).filter(([, part]) => part !== undefined);
  return Object.fromEntries(defined.map(([key, part]) => [key, withoutUndefined(part)]));
}

function ajvIssue(error: AjvError): SchemaIssue {
  const path: (string | number)[] = error.instancePath.split('/').slice(1).map(unescapePointerSegment);
  const missing = error.params['missingProperty'] ?? error.params['additionalProperty'];
  if (typeof missing === 'string') path.push(missing);
  return { path, message: error.message ?? `must pass "${error.keyword}"` };
}

/** The issues of a `<#/pointer>: <problem>; ...` message, as `@cfworker/json-schema` reports them. */
function messageIssues(errorMessage: string): SchemaIssue[] {
  return errorMessage.split('; #').map((part, index) => {
    const entry = index === 0 ? part : `#${part}`;
    const separator = entry.indexOf(': ');
    if (!entry.startsWith('#') || separator < 0) return { path: [], message: entry };
    const pointer = entry.slice(1, separator);
    return { path: pointer.split('/').slice(1).map(unescapePointerSegment), message: entry.slice(separator + 2) };
  });
}

function unescapePointerSegment(segment: string): string | number {
  const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
  return /^(?:0|[1-9]\d*)$/.test(key) ? Number(key) : key;
}
