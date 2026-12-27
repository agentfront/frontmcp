import type { ZodError } from 'zod';

import { LARGE_VALUE, TOO_MANY_LEVELS } from './parse-input';

/** Whether `safeParseInput` refused a value for its levels or its size, not for what the schema says of it. */
export function isOverLimits({ issues }: ZodError): boolean {
  return issues.length === 1 && [TOO_MANY_LEVELS, LARGE_VALUE].includes(issues[0].message);
}
