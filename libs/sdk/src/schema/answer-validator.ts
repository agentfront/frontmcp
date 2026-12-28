import { AjvJsonSchemaValidator } from '@frontmcp/protocol';
import { escapeControlCharacters, loadMatchLimitCheck, type MatchLimitCheck } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../common';

const MAX_WARNINGS = 20;
const MAX_WARNING_LENGTH = 300;

/** Checks the answers of a client's tools, with one validator for each list of tools. */
export async function answerValidator(
  source: string,
  logger: Pick<FrontMcpLogger, 'warn'>,
): Promise<Pick<AjvJsonSchemaValidator, 'getValidator'>> {
  const matchLimitCheck = await loadMatchLimitCheck();
  let validator: AjvJsonSchemaValidator | undefined;
  const warned = new Set<string>();
  const warnOnce = (message: string): void => {
    const reason = escapeControlCharacters(message).slice(0, MAX_WARNING_LENGTH);
    if (warned.size >= MAX_WARNINGS || warned.has(reason)) return;
    warned.add(reason);
    logger.warn(`${source} has a tool whose answers are not checked with its output schema: ${reason}`);
  };
  const unchecked = <Value>(value: unknown) => ({
    valid: true as const,
    data: value as Value,
    errorMessage: undefined,
  });
  return {
    getValidator<Value>(schema: Parameters<AjvJsonSchemaValidator['getValidator']>[0]) {
      if (!validator) {
        validator = new AjvJsonSchemaValidator();
        // Runs once the client has the checks for the whole list
        queueMicrotask(() => (validator = undefined));
      }
      try {
        const check = validator.getValidator<Value>(schema);
        let limit: { unmatchedIn?: MatchLimitCheck } | undefined;
        return (value: unknown) => {
          limit ??= { unmatchedIn: matchLimitCheck(schema, 'ajv') };
          const unmatched = limit.unmatchedIn?.(value);
          if (!unmatched) return check(value);
          warnOnce(
            limit.unmatchedIn?.uncounted ? unmatched.message : 'a text reaches the step limit of a pattern of it',
          );
          return unchecked<Value>(value);
        };
      } catch (error) {
        // Told by its field, as a bundle can hold more than one copy of Ajv's error class
        if (!(error instanceof Error && 'missingRef' in error)) throw error;
        warnOnce(error.message);
        return (value: unknown) => unchecked<Value>(value);
      }
    },
  };
}
