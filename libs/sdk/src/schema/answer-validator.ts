import { AjvJsonSchemaValidator } from '@frontmcp/protocol';
import { escapeControlCharacters } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../common';
import { EntrySchemaError } from '../errors/entry-schema.errors';
import type { JsonSchemaObject } from './entry-schema.types';
import { compileVerdict, matchLimitOf, withFreeId } from './json-schema-check';
import { Unchecked } from './schema-reads';

/** The validator an MCP client checks a tool's `structuredContent` with, as its `jsonSchemaValidator`. */
export interface AnswerValidator {
  getValidator<Value>(schema: object): (value: unknown) => AnswerCheck<Value>;
}

type AnswerCheck<Value> =
  { valid: true; data: Value; errorMessage: undefined } | { valid: false; data: undefined; errorMessage: string };

const MAX_WARNINGS = 20;
const MAX_WARNING_LENGTH = 300;

/** What the validators say of a schema that they do not check, in the message alone. */
const NOT_CHECKED_MESSAGE = /^(?:Unresolved \$ref |JSON Schema declares an unsupported dialect )/;

/**
 * The client's own validator, with the limits of `compileVerdict` and `matchLimitCheck`. The call has run when its answer
 * comes, so an answer above a limit is given on without a check, and a debug line says why.
 *
 * The answers for a schema that can't be checked are given on too, and a warning says why, once for each reason. Where a
 * mistake in it is found first, `getValidator` throws: the client then refuses each call of that tool before it goes out.
 *
 * @param source - Whose tools the client calls, as the lines name it, such as `The remote app "crm"`
 */
export function answerValidatorOf(source: string, logger: Pick<FrontMcpLogger, 'debug' | 'warn'>): AnswerValidator {
  const warnedReasons = new Set<string>();
  const warnOnce = (message: string): void => {
    const start = escapeControlCharacters(message.split('\n', 1)[0]).slice(0, MAX_WARNING_LENGTH);
    // A text of its own, not a part of the message
    const reason = start.split('').join('');
    if (warnedReasons.size >= MAX_WARNINGS || warnedReasons.has(reason)) return;
    warnedReasons.add(reason);
    logger.warn(`${source} has a tool whose answers are not checked with its output schema: ${reason}`);
  };
  const warnIfNotChecked = <Result>(check: () => Result): Result | undefined => {
    try {
      return check();
    } catch (error) {
      if (!isNotChecked(error)) throw error;
      warnOnce(error.message);
      return undefined;
    }
  };
  const unchecked = <Value>(value: unknown, reason: string): AnswerCheck<Value> => {
    logger.debug(
      escapeControlCharacters(`${source} gave an answer that is not checked with its outputSchema: ${reason}`),
    );
    return { valid: true, data: value as Value, errorMessage: undefined };
  };
  return {
    getValidator<Value>(schema: object) {
      // A validator keeps every schema it is given, each under its `$id`: those of a list of tools go with that list, and
      // another tool with the same `$id` does not get this one's check, or refer to it
      const validator = new AjvJsonSchemaValidator();
      const unmatchedIn = matchLimitOf(schema, validator);
      const compiled = warnIfNotChecked(() =>
        compileVerdict(withFreeId(schema as JsonSchemaObject, validator), validator),
      );
      const uncounted = compiled && unmatchedIn?.uncounted;
      if (uncounted) {
        const place = `${uncounted.keyword} at ${uncounted.path || '/'}`;
        warnOnce(`the texts for a pattern that can take too long are not counted with ${place}`);
      }
      const judge = uncounted ? undefined : compiled;
      return (value): AnswerCheck<Value> => {
        const unmatched = judge && unmatchedIn?.(value);
        if (unmatched) {
          const { pattern, path = '' } = unmatched.pattern ?? {};
          const place = pattern === undefined ? '' : ` with the pattern ${pattern} at ${path || '/'}`;
          return unchecked(value, `a text of it can take too long to match${place}`);
        }
        const verdict = judge && warnIfNotChecked(() => judge(value));
        if (verdict instanceof Unchecked) return unchecked(value, verdict.reason);
        if (verdict) return { valid: false, data: undefined, errorMessage: verdict.errorMessage };
        return { valid: true, data: value as Value, errorMessage: undefined };
      };
    },
  };
}

function isNotChecked(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  if (error instanceof EntrySchemaError) return error.message.includes('cannot be checked');
  return 'missingRef' in error || NOT_CHECKED_MESSAGE.test(error.message);
}
