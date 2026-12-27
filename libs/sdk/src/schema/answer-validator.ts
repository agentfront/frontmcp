import { AjvJsonSchemaValidator } from '@frontmcp/protocol';
import { escapeControlCharacters } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../common';
import { EntrySchemaError } from '../errors/entry-schema.errors';
import { matchLimitOf, readableFor } from './json-schema-check';

/** The validator an MCP client checks a tool's `structuredContent` with, as its `jsonSchemaValidator`. */
export interface AnswerValidator {
  getValidator<Value>(schema: object): (value: unknown) => AnswerCheck<Value>;
}

type AnswerCheck<Value> =
  { valid: true; data: Value; errorMessage: undefined } | { valid: false; data: undefined; errorMessage: string };

/**
 * The client's own validator, with the limit of `matchLimitCheck` before it. The call has run when its answer comes, so an
 * answer with a text above the limit is given on without a check, and a debug line names the pattern.
 *
 * For a schema that can't be checked so, `getValidator` throws: the client then refuses each call of that tool before it
 * goes out.
 *
 * @param source - Whose tools the client calls, as the line names it, such as `The remote app "crm"`
 */
export function answerValidatorOf(source: string, logger: Pick<FrontMcpLogger, 'debug'>): AnswerValidator {
  let validator: AjvJsonSchemaValidator | undefined;
  return {
    getValidator<Value>(schema: object) {
      // A validator keeps each schema under its `$id`: another tool with the same one would get its check, or refer to it
      const own = hasAddress(schema) ? new AjvJsonSchemaValidator() : (validator ??= new AjvJsonSchemaValidator());
      const unmatchedIn = matchLimitOf(schema, own);
      const uncounted = unmatchedIn?.uncounted;
      if (uncounted) {
        throw new EntrySchemaError(
          `An outputSchema with the keyword ${uncounted.keyword} at ${uncounted.path || '/'} is not checked where it has a ` +
            'pattern that can take too long: the texts for it are not counted there.',
        );
      }
      const check = own.getValidator<Value>(readableFor(own, schema));
      return (value): AnswerCheck<Value> => {
        const unmatched = unmatchedIn?.(value);
        if (!unmatched) return check(value);
        const { pattern, path = '' } = unmatched.pattern ?? {};
        const place = pattern === undefined ? '' : ` with the pattern ${pattern} at ${path || '/'}`;
        logger.debug(
          escapeControlCharacters(
            `${source} gave an answer that is not checked with its outputSchema: a text of it can take too long to match${place}`,
          ),
        );
        return { valid: true, data: value as Value, errorMessage: undefined };
      };
    },
  };
}

/** Whether a schema has an `$id`, in itself or in any part of it. */
const hasAddress = (schema: object): boolean => JSON.stringify(schema).includes('"$id":');
