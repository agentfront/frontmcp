import { AjvJsonSchemaValidator } from '@frontmcp/protocol';
import { escapeControlCharacters } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../common';

const MAX_WARNINGS = 20;
const MAX_WARNING_LENGTH = 300;

/** Checks the answers of a client's tools, with one validator for each list of tools. */
export function answerValidator(
  source: string,
  logger: Pick<FrontMcpLogger, 'warn'>,
): Pick<AjvJsonSchemaValidator, 'getValidator'> {
  let validator: AjvJsonSchemaValidator | undefined;
  const warned = new Set<string>();
  return {
    getValidator<Value>(schema: Parameters<AjvJsonSchemaValidator['getValidator']>[0]) {
      if (!validator) {
        validator = new AjvJsonSchemaValidator();
        // Runs once the client has the checks for the whole list
        queueMicrotask(() => (validator = undefined));
      }
      try {
        return validator.getValidator<Value>(schema);
      } catch (error) {
        // Told by its field, as a bundle can hold more than one copy of Ajv's error class
        if (!(error instanceof Error && 'missingRef' in error)) throw error;
        const reason = escapeControlCharacters(error.message).slice(0, MAX_WARNING_LENGTH);
        if (warned.size < MAX_WARNINGS && !warned.has(reason)) {
          warned.add(reason);
          logger.warn(`${source} has a tool whose answers are not checked with its output schema: ${reason}`);
        }
        return (value: unknown) => ({ valid: true, data: value as Value, errorMessage: undefined });
      }
    },
  };
}
