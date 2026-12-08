import type { JsonSchemaObject, TypedJsonSchema } from './entry-schema.types';

/**
 * A plain JSON Schema object that names the type of the value it accepts, so an entry's input is typed by it.
 * The object is returned as it is.
 *
 * @example
 * ```typescript
 * @Tool({ name: 'weather', inputSchema: jsonSchema<{ city: string }>({ type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }) })
 * ```
 */
export function jsonSchema<Value = Record<string, unknown>>(schema: JsonSchemaObject): TypedJsonSchema<Value> {
  return schema as TypedJsonSchema<Value>;
}
