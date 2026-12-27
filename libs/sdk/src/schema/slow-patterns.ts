import { escapeControlCharacters, slowPatternsIn } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../common';
import { checkedJsonSchemaOf } from './entry-schema';

/**
 * One warning for each pattern of an entry's JSON Schemas that is found to take too long for a text of 1,000 characters.
 * A call is refused then (see `matchLimitCheck`), which the author of the entry should not learn from a caller.
 *
 * @param entry - The entry as an error names it, such as `Tool "weather"`
 * @param schemas - Its schemas by the name of their field
 */
export function warnOfSlowPatterns(
  entry: string,
  schemas: Record<string, unknown>,
  scope: { readonly logger: Pick<FrontMcpLogger, 'warn'> },
): void {
  for (const [field, schema] of Object.entries(schemas)) {
    for (const { pattern, path } of slowPatternsIn(checkedJsonSchemaOf(schema))) {
      scope.logger.warn(
        escapeControlCharacters(
          `${entry}: its ${field} has the pattern ${pattern} at ${path || '/'}, which can take too long for a text of ` +
            '1,000 characters. The call is refused then, before the text is matched. Write the pattern so that it can ' +
            'take a text in one way only, for a list ^[^,]+(,[^,]+)*,?$ and not ^([^,]+,?)+$, or check the text in your ' +
            'own code. A Zod schema with regex() has no such limit.',
        ),
      );
    }
  }
}
