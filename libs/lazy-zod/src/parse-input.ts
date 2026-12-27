import type { ZodSafeParseResult, ZodType } from 'zod';
import type { $ZodIssue, ParseContext } from 'zod/v4/core';

import {
  allRead,
  hasRoom,
  isInside,
  namingFirstProblems,
  newReading,
  READING,
  refusalOf,
  type Reading,
} from './first-problems';

/** Up to this many parts of an input (list items and object entries, at every depth), a refusal names every problem. */
export const PARTS_WITH_ALL_PROBLEMS = 4_000;

const LARGE_VALUE = 'the value is large: there can be more problems than the ones named';
const TOO_MANY_LEVELS = 'the value has too many levels';

/** A value with many levels counts as large with fewer parts too. */
const MOST_OF_LEVELS = 500_000;

/**
 * `schema.safeParse(value)` of a value that a caller sends: of a large one, a refusal names the first problems only, and one
 * that a recursive schema reads through too many levels is refused.
 *
 * @internal
 */
export function safeParseInput<T>(schema: ZodType<T>, value: unknown): ZodSafeParseResult<T> {
  const copy = copyFor(schema, value, 'safeParse');
  if (copy) {
    const reading = newReading();
    try {
      const parsed = copy.safeParse(value, contextOf(reading));
      if (isExact(parsed, reading) || !isInside(reading)) return answerOf(parsed, reading);
    } catch (error) {
      if (!reading.isTooDeep) throw error;
      return refusalOf(TOO_MANY_LEVELS);
    }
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
      if (!isExact(parsed, reading)) await allRead(reading);
      if (isExact(parsed, reading) || !isInside(reading)) return answerOf(parsed, reading);
    } catch (error) {
      if (!reading.isTooDeep) throw error;
      return refusalOf(TOO_MANY_LEVELS);
    }
  }
  return schema.safeParseAsync(value);
}

/** The copy for a value that needs one. Zod adds `method` at its first use: for a schema that was frozen before, both throw. */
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
 * Whether the schema itself would answer the same. It can take a value that the copy refuses, or the other way round, if a
 * function of the host did not get all problems, or can have seen the copy.
 */
function isExact({ success }: ZodSafeParseResult<unknown>, reading: Reading): boolean {
  const { isAsked, isCut, isInexact, isRefused, isTooDeep } = reading;
  return isTooDeep || isRefused || (!isInexact && !(success && isAsked && isCut));
}

/** The answer of the copy. A value outside the limits is taken only if it is sure that the schema itself takes it. */
function answerOf<T>(parsed: ZodSafeParseResult<T>, reading: Reading): ZodSafeParseResult<T> {
  if (reading.isTooDeep) return refusalOf(TOO_MANY_LEVELS);
  if (!parsed.success) parsed.error.issues.push({ code: 'custom', path: [], message: LARGE_VALUE });
  else if (!isExact(parsed, reading)) return refusalOf(LARGE_VALUE);
  return parsed;
}

/**
 * Whether a value has many parts, or fewer at many levels. It calls no getter: an object or a list with one goes to the
 * schema itself.
 */
function isLarge(value: unknown): boolean {
  let left = PARTS_WITH_ALL_PROBLEMS;
  let levels = 0;
  for (let level = [value]; level.length > 0; levels++) {
    const next: unknown[] = [];
    for (const part of level) {
      if (typeof part !== 'object' || part === null || ArrayBuffer.isView(part)) continue;
      if (Array.isArray(part)) {
        left -= part.length;
        if (left < 0) return true;
        for (let index = 0; index < part.length; index++) {
          const own = Object.getOwnPropertyDescriptor(part, index);
          if (own && !('value' in own)) return false;
          if (typeof own?.value === 'object') next.push(own.value);
        }
        continue;
      }
      for (const key in part) {
        if (left-- === 0) return true;
        const own = Object.getOwnPropertyDescriptor(part, key);
        if (!own || !('value' in own)) return false;
        if (typeof own.value === 'object') next.push(own.value);
      }
    }
    level = next;
  }
  return (PARTS_WITH_ALL_PROBLEMS - left) * levels ** 2 > MOST_OF_LEVELS;
}
