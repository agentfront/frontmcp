import type { JsonSchemaObject, TypeBoxSchema, TypedJsonSchema } from './entry-schema.types';

/**
 * A plain JSON Schema object, or a TypeBox 1.x schema, that names the type of the value it accepts, so an entry's input
 * is typed by it (`jsonSchema<Static<typeof Weather>>(Weather)`). The object is returned as it is.
 *
 * @example
 * ```typescript
 * @Tool({ name: 'weather', inputSchema: jsonSchema<{ city: string }>({ type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }) })
 * ```
 */
export function jsonSchema<Value = Record<string, unknown>>(
  schema: JsonSchemaObject | TypeBoxSchema,
): TypedJsonSchema<Value> {
  return schema as unknown as TypedJsonSchema<Value>;
}
