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

/**
 * The client's own validator, with the limits of `compileVerdict` and `matchLimitCheck`. The call has run when its answer
 * comes, so an answer above a limit is given on without a check, and a debug line says why.
 *
 * For a schema that can't be checked so, `getValidator` throws: the client then refuses each call of that tool before it
 * goes out.
 *
 * @param source - Whose tools the client calls, as the line names it, such as `The remote app "crm"`
 */
export function answerValidatorOf(source: string, logger: Pick<FrontMcpLogger, 'debug'>): AnswerValidator {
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
      const uncounted = unmatchedIn?.uncounted;
      if (uncounted) {
        throw new EntrySchemaError(
          `An outputSchema with the keyword ${uncounted.keyword} at ${uncounted.path || '/'} is not checked where it has a ` +
            'pattern that can take too long: the texts for it are not counted there.',
        );
      }
      const judge = compileVerdict(withFreeId(schema as JsonSchemaObject, validator), validator);
      return (value): AnswerCheck<Value> => {
        const unmatched = unmatchedIn?.(value);
        if (unmatched) {
          const { pattern, path = '' } = unmatched.pattern ?? {};
          const place = pattern === undefined ? '' : ` with the pattern ${pattern} at ${path || '/'}`;
          return unchecked(value, `a text of it can take too long to match${place}`);
        }
        const verdict = judge(value);
        if (verdict instanceof Unchecked) return unchecked(value, verdict.reason);
        if (verdict) return { valid: false, data: undefined, errorMessage: verdict.errorMessage };
        return { valid: true, data: value as Value, errorMessage: undefined };
      };
    },
  };
}
