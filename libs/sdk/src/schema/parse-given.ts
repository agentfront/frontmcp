import { safeParseInputAsync, type ZodType } from '@frontmcp/lazy-zod';

import type { ResolvedEntrySchema } from './entry-schema';

/** What each Zod schema that FrontMCP built around a Standard Schema or a JSON Schema stands for. */
export const bridgeSources = new WeakMap<ZodType, ResolvedEntrySchema>();

/**
 * What a schema of the host makes of a value that a caller sends. Of a large one, a Zod schema names the first problems
 * only; the check of any other schema names its problems itself.
 */
export function safeParseGiven<T>(schema: ZodType<T>, value: unknown) {
  return bridgeSources.has(schema) ? schema.safeParseAsync(value) : safeParseInputAsync(schema, value);
}

/** The data of {@link safeParseGiven}, or its ZodError thrown. */
export async function parseGiven<T>(schema: ZodType<T>, value: unknown): Promise<T> {
  const parsed = await safeParseGiven(schema, value);
  if (!parsed.success) throw parsed.error;
  return parsed.data;
}
