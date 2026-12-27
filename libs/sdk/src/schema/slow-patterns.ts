import { escapeControlCharacters, slowPatternsIn, uncountedKeywordIn } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../common';
import { checkedJsonSchemaOf } from './entry-schema';

/**
 * One warning for each pattern of an entry's JSON Schemas that is found to take too long for a text of 1,000 characters,
 * and one for a schema whose texts can't be counted. A call is refused then (see `matchLimitCheck`), which the author of
 * the entry should not learn from a caller.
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
    const checked = checkedJsonSchemaOf(schema);
    // The validator of a Worker follows the same references
    const uncounted = uncountedKeywordIn(checked, 'ajv');
    if (uncounted) {
      scope.logger.warn(
        escapeControlCharacters(
          `${entry}: its ${field} has a pattern that can take too long, and ${uncounted.keyword} at ` +
            `${uncounted.path || '/'}, behind which the texts for it can't be counted. Every call is refused. Refer to ` +
            'each schema with a $ref such as #/$defs/name, and leave out the $id of a schema inside another one.',
        ),
      );
    }
    for (const { pattern, path } of slowPatternsIn(checked)) {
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
