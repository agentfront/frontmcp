import { AjvJsonSchemaValidator } from '@frontmcp/protocol';
import { escapeControlCharacters, loadMatchLimit, type MatchLimitCheck } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../common';

const MAX_WARNINGS = 20;
const MAX_WARNING_LENGTH = 300;
const LIMIT_REACHED = 'those with a text that reaches the step limit of a pattern';

type Schema = Parameters<AjvJsonSchemaValidator['getValidator']>[0];

/** Checks the answers of a client's tools, with one validator for each list of tools. */
export async function answerValidator(
  source: string,
  logger: Pick<FrontMcpLogger, 'warn'>,
): Promise<Pick<AjvJsonSchemaValidator, 'getValidator'>> {
  const { matchLimitCheck, schemaWithoutPatterns } = await loadMatchLimit();
  let validator: AjvJsonSchemaValidator | undefined;
  const warned = new Set<string>();
  const warnOnce = (message: string, how = 'are not checked with'): void => {
    const reason = escapeControlCharacters(message).slice(0, MAX_WARNING_LENGTH);
    if (warned.size >= MAX_WARNINGS || warned.has(reason)) return;
    warned.add(reason);
    logger.warn(`${source} has a tool whose answers ${how} its output schema: ${reason}`);
  };
  const unchecked = <Value>(value: unknown) => ({
    valid: true as const,
    data: value as Value,
    errorMessage: undefined,
  });
  const checkWithoutPatterns = <Value>(schema: Schema, message: string) => {
    try {
      const rest = schemaWithoutPatterns(schema, 'ajv');
      const check = rest ? new AjvJsonSchemaValidator().getValidator<Value>(rest) : undefined;
      warnOnce(message, check ? 'are checked without the limited patterns of' : undefined);
      return check ?? unchecked<Value>;
    } catch {
      warnOnce(message);
      return unchecked<Value>;
    }
  };
  return {
    getValidator<Value>(schema: Schema) {
      if (!validator) {
        validator = new AjvJsonSchemaValidator();
        // Runs once the client has the checks for the whole list
        queueMicrotask(() => (validator = undefined));
      }
      try {
        const check = validator.getValidator<Value>(schema);
        let limit: { unmatchedIn?: MatchLimitCheck } | undefined;
        let checkOfRest: typeof check | undefined;
        return (value: unknown) => {
          limit ??= { unmatchedIn: matchLimitCheck(schema, 'ajv') };
          const unmatched = limit.unmatchedIn?.(value);
          if (!unmatched) return check(value);
          const reason = limit.unmatchedIn?.uncounted ? unmatched.message : LIMIT_REACHED;
          checkOfRest ??= checkWithoutPatterns<Value>(schema, reason);
          return checkOfRest(value);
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
