import type { ZodSafeParseResult, ZodType } from 'zod';
import type { $ZodIssue, ParseContext } from 'zod/v4/core';

import {
  forgetCopy,
  hasRoom,
  isStackError,
  namingFirstProblems,
  newReading,
  READING,
  type Reading,
} from './first-problems';

/** Up to this many parts of an input (list items and object entries, at every depth), a refusal names every problem. */
export const PARTS_WITH_ALL_PROBLEMS = 4_000;

const LARGE_VALUE = 'the value is large: there can be more problems than the ones named';

/**
 * `schema.safeParse(value)` of a value that a caller sends: of a large one, a refusal names the first problems only.
 *
 * @internal
 */
export function safeParseInput<T>(schema: ZodType<T>, value: unknown): ZodSafeParseResult<T> {
  const copy = copyFor(schema, value, 'safeParse');
  if (copy) {
    const reading = newReading();
    try {
      const parsed = copy.safeParse(value, contextOf(reading));
      if (isAnswer(parsed, reading)) return parsed;
    } catch (error) {
      if (!reading.isGivenUp && !isStackError(error)) throw error;
    }
    if (reading.hasNoCopy) forgetCopy(schema);
  }
  return schema.safeParse(value);
}

/**
 * The data of {@link safeParseInput}, or its ZodError thrown.
 *
 * @internal
 */
export function parseInput<T>(schema: ZodType<T>, value: unknown): T {
  const parsed = safeParseInput(schema, value);
  if (!parsed.success) throw parsed.error;
  return parsed.data;
}

/**
 * {@link safeParseInput} for a schema that can be async.
 *
 * @internal
 */
export async function safeParseInputAsync<T>(schema: ZodType<T>, value: unknown): Promise<ZodSafeParseResult<T>> {
  const copy = copyFor(schema, value, 'safeParseAsync');
  if (copy) {
    const reading = newReading();
    try {
      const parsed = await copy.safeParseAsync(value, contextOf(reading));
      if (isAnswer(parsed, reading)) return parsed;
    } catch (error) {
      if (!reading.isGivenUp && !isStackError(error)) throw error;
    }
    if (reading.hasNoCopy) forgetCopy(schema);
  }
  return schema.safeParseAsync(value);
}

/** The copy for a large value. Zod adds `method` at its first use: for a schema that was frozen before, both throw. */
function copyFor<T>(
  schema: ZodType<T>,
  value: unknown,
  method: 'safeParse' | 'safeParseAsync',
): ZodType<T> | undefined {
  return isLarge(value) && schema[method] && hasRoom() ? namingFirstProblems(schema) : undefined;
}

function contextOf(reading: Reading): ParseContext<$ZodIssue> {
  return { [READING]: reading } as ParseContext<$ZodIssue>;
}

/**
 * A refusal is one, with a last line added. The schema itself decides if a part was not read, if a function of the host
 * did not get all problems, or if the copy was given up.
 */
function isAnswer(parsed: ZodSafeParseResult<unknown>, { ended, isAsked, isCut, isGivenUp }: Reading): boolean {
  if (isGivenUp) return false;
  if (parsed.success) return ended === 0 && !(isAsked && isCut);
  parsed.error.issues.push({ code: 'custom', path: [], message: LARGE_VALUE });
  return true;
}

/** Whether a value has many parts. It calls no getter: an object or a list with one goes to the schema itself. */
function isLarge(value: unknown): boolean {
  let left = PARTS_WITH_ALL_PROBLEMS;
  const open = [value];
  while (open.length > 0) {
    const part = open.pop();
    if (typeof part !== 'object' || part === null || ArrayBuffer.isView(part)) continue;
    if (Array.isArray(part)) {
      left -= part.length;
      if (left < 0) return true;
      for (let index = 0; index < part.length; index++) {
        const own = Object.getOwnPropertyDescriptor(part, index);
        if (own && !('value' in own)) return false;
        if (typeof own?.value === 'object') open.push(own.value);
      }
      continue;
    }
    for (const key in part) {
      if (left-- === 0) return true;
      const own = Object.getOwnPropertyDescriptor(part, key);
      if (!own || !('value' in own)) return false;
      open.push(own.value);
    }
  }
  return false;
}
