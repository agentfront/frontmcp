import { AjvJsonSchemaValidator } from '@frontmcp/protocol';
import { escapeControlCharacters, type MatchLimitCheck } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../common';
import { matchLimitOf } from './json-schema-check';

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
 * @param source - Whose tools the client calls, as the line names it, such as `The remote app "crm"`
 */
export function answerValidatorOf(source: string, logger: Pick<FrontMcpLogger, 'debug'>): AnswerValidator {
  let validator: AjvJsonSchemaValidator | undefined;
  return {
    getValidator<Value>(schema: object) {
      validator ??= new AjvJsonSchemaValidator();
      const own = validator;
      const check = own.getValidator<Value>(schema as Parameters<AjvJsonSchemaValidator['getValidator']>[0]);
      // A client compiles the schemas of all tools with the first answer, and most of them are never needed
      let limit: { unmatchedIn?: MatchLimitCheck } | undefined;
      return (value): AnswerCheck<Value> => {
        limit ??= { unmatchedIn: matchLimitOf(schema, own) };
        const unmatched = limit.unmatchedIn?.(value);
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
