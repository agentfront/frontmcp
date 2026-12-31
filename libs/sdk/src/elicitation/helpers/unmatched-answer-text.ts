import { type ZodType } from '@frontmcp/lazy-zod';
import { matchLimitCheck } from '@frontmcp/utils';

/** The kinds of schemas that FrontMCP checks itself, with the limit: see `compileJsonSchemaCheck`. */
const COUNTED_VENDORS: ReadonlySet<string | undefined> = new Set(['json-schema', 'typebox']);

/** The first text of an answer that is above the limit of `matchLimitCheck` for the schema of its question, and why. */
export async function unmatchedAnswerText(
  content: unknown,
  schema: ZodType,
): Promise<{ path: string[]; message: string } | undefined> {
  const { bridgedSchemaSource, elicitRequestedSchemaOf } = await import('../../schema/entry-schema.js');
  const { matchedSchemaOf } = await import('./matched-schema.js');
  const source = bridgedSchemaSource(schema);
  if (COUNTED_VENDORS.has(source?.vendor)) return undefined;
  const { json, flags } = source
    ? { json: elicitRequestedSchemaOf(schema), flags: undefined }
    : matchedSchemaOf(schema);
  const unmatched = matchLimitCheck(json, 'zod', flags)?.(content);
  return unmatched && { path: unmatched.path.map(String), message: unmatched.message };
}
