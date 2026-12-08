import { authOptionsSchemaOfMode } from '@frontmcp/auth/schemas';
import { internalZ as z } from '@frontmcp/lazy-zod';

// A one-off parse of metadata: zod would compile a fast path for each object schema it parses (#948)
export const ONCE = { jitless: true } as const;

export type Shape = Record<string, unknown>;

export function picked(shape: Shape, keys: readonly string[]): Shape {
  return Object.fromEntries(keys.filter((key) => key in shape).map((key) => [key, shape[key]]));
}

type LooseParse = (input: unknown) => { success: boolean; data?: unknown; error?: unknown };

/**
 * A parser that does what `full.safeParse(input)` does with a loose object schema built from the keys `input` sets, the
 * keys of `always` and, for `auth`, its mode's schema alone (#948). A value it refuses is parsed again with `full`, so
 * the error is the full schema's. Each key set's schema is built once.
 */
export function setKeysParser<Full extends { safeParse(input: unknown, params?: object): ReturnType<LooseParse> }>(
  shapeOf: () => Readonly<Record<string, unknown>>,
  always: ReadonlySet<string>,
  full: () => Full,
) {
  let keys: readonly string[] | undefined;
  const schemas = new Map<string, ReturnType<typeof z.looseObject>>();
  return (input: unknown): ReturnType<Full['safeParse']> => {
    if (typeof input !== 'object' || input === null)
      return full().safeParse(input, ONCE) as ReturnType<Full['safeParse']>;
    const values = input as Record<string, unknown>;
    keys ??= Object.keys(shapeOf());
    const setKeys = keys.filter((key) => always.has(key) || values[key] !== undefined);
    const authMode = (values['auth'] as { mode?: unknown } | undefined)?.mode;
    const cacheKey = `${setKeys.join(',')}|${typeof authMode === 'string' ? authMode : ''}`;
    let schema = schemas.get(cacheKey);
    if (!schema) {
      const modeSchema = authOptionsSchemaOfMode(authMode);
      const shape = picked(shapeOf(), setKeys);
      schema = z.looseObject(modeSchema && 'auth' in shape ? { ...shape, auth: modeSchema.optional() } : shape);
      schemas.set(cacheKey, schema);
    }
    const parsed = schema.safeParse(input, ONCE);
    return (parsed.success ? parsed : full().safeParse(input, ONCE)) as ReturnType<Full['safeParse']>;
  };
}
