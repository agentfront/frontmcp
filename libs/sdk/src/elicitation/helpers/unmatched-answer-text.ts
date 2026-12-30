import { internalZ as z } from '@frontmcp/lazy-zod';
import { loadMatchLimit } from '@frontmcp/utils';

/** The first text of an answer that is above the limit of `matchLimitCheck` for the schema of its question, and why. */
export async function unmatchedAnswerText(
  content: unknown,
  requestedSchema: unknown,
): Promise<{ path: string[]; message: string } | undefined> {
  const { matchLimitCheck } = await loadMatchLimit();
  const { matchedSchemaOf } = await import('./matched-schema.js');
  const isZod = requestedSchema instanceof z.ZodType;
  const { json, flags } = isZod ? matchedSchemaOf(requestedSchema) : { json: requestedSchema, flags: undefined };
  const unmatched = matchLimitCheck(json, 'zod', flags)?.(content);
  return unmatched && { path: unmatched.path.map(String), message: unmatched.message };
}
