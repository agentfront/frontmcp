import { AjvJsonSchemaValidator } from '@frontmcp/protocol';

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
 * in a browser build (see @frontmcp/protocol). Each schema has a validator of its own, because one keeps the schemas it
 * compiled under their `$id`: a second schema of the same `$id` would get the first one's check.
 */
export function compileJsonSchemaCheck(schema: JsonSchemaObject): JsonSchemaCheck {
  const validatorProvider = new AjvJsonSchemaValidator();
  const engine = (validatorProvider as unknown as { ajv?: AjvEngine }).ajv;
  const declaredDialect = schema['$schema'];
  if (engine && (declaredDialect === undefined || declaredDialect === DRAFT_2020_12)) {
    const validate = engine.compile(schema);
    return (value) => (validate(value) ? undefined : (validate.errors ?? []).map(ajvIssue));
  }
  const validate = validatorProvider.getValidator(schema as Parameters<AjvJsonSchemaValidator['getValidator']>[0]);
  return (value) => {
    const result = validate(value);
    return result.valid ? undefined : messageIssues(result.errorMessage);
  };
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
