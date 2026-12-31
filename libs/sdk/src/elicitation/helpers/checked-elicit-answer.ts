import { internalZ as z, type ZodType } from '@frontmcp/lazy-zod';

import { InvalidInputError } from '../../errors/mcp.error';
import { safeParseGiven } from '../../schema/parse-given';
import { type ElicitOptions, type ElicitResult } from '../elicitation.types';

/**
 * The answer as the caller receives it, whatever the client sent: content only for an accepted form-mode answer,
 * and only once it matches the requested schema (a URL-mode answer's outcome reaches the server through the page).
 *
 * @throws {InvalidInputError} When accepted form-mode content does not match the requested schema
 */
export async function checkedElicitAnswer<S extends ZodType>(
  answer: ElicitResult<unknown>,
  requestedSchema: S,
  options?: ElicitOptions,
): Promise<ElicitResult<S extends ZodType<infer O> ? O : unknown>> {
  type Result = ElicitResult<S extends ZodType<infer O> ? O : unknown>;
  if (answer.status !== 'accept' || options?.mode === 'url') return { status: answer.status } as Result;
  const schema = requestedSchema instanceof z.ZodType ? requestedSchema : z.object(requestedSchema as z.ZodRawShape);
  // A form with no fields (a message the user accepts) may be accepted with no content
  const content = answer.content === undefined && hasNoFields(schema) ? {} : answer.content;
  const mismatch = 'The elicitation answer does not match the requested schema';
  const { unmatchedAnswerText } = await import('./unmatched-answer-text.js');
  const unmatched = await unmatchedAnswerText(content, schema);
  if (unmatched) throw new InvalidInputError(mismatch, [unmatched]);
  const parsedContent = await safeParseGiven(schema, content);
  if (!parsedContent.success) throw new InvalidInputError(mismatch, parsedContent.error.issues);
  return { status: 'accept', content: parsedContent.data } as Result;
}

function hasNoFields(schema: ZodType): boolean {
  const shape = (schema as { shape?: unknown }).shape;
  return typeof shape === 'object' && shape !== null && Object.keys(shape).length === 0;
}
