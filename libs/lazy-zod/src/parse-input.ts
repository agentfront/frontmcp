import { z as realZ, type ZodSafeParseResult, type ZodType } from 'zod';
import type { $ZodIssue, ParseContext } from 'zod/v4/core';

import { nameFirst, namingFirstProblems, newReading, READING, refusalOf, type Reading } from './first-problems';

/** Up to this many parts of an input (list items and object entries, at every depth), a refusal names every problem. */
export const PARTS_WITH_ALL_PROBLEMS = 4_000;

export const LARGE_VALUE = 'the value is large: there can be more problems than the ones named';
export const TOO_MANY_LEVELS = 'the value has too many levels';

/** A value with many levels counts as large with fewer parts too. */
const MOST_OF_LEVELS = 500_000;

/** How {@link safeParseInput} reads a value. */
export interface InputReading {
  /** A refusal names the first problems only, whatever the size of the value: for a caller that shows a few. */
  firstProblems?: boolean;
}

/**
 * `schema.safeParse(value)` of a value that a caller sends: of a large one, a refusal names the first problems only, and one
 * that a recursive schema reads through too many levels is refused.
 *
 * @internal
 */
export function safeParseInput<T>(
  schema: ZodType<T>,
  value: unknown,
  { firstProblems = false }: InputReading = {},
): ZodSafeParseResult<T> {
  const large = isLarge(value);
  const reading = large || firstProblems ? newReading() : undefined;
  const copy = reading && namingFirstProblems(schema, reading);
  if (reading && copy) {
    try {
      return answerOf(parsedBy(copy, value, contextOf(reading)), reading, large);
    } catch (error) {
      if (!reading.isTooDeep) throw error;
      return refusalOf(TOO_MANY_LEVELS);
    }
  }
  if (reading?.isTooDeep) return refusalOf(TOO_MANY_LEVELS);
  return parsedBy(schema, value);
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
  const reading = isLarge(value) ? newReading() : undefined;
  const copy = reading && namingFirstProblems(schema, reading);
  if (reading && copy) {
    try {
      return answerOf(await parsedAsyncBy(copy, value, contextOf(reading)), reading);
    } catch (error) {
      if (!reading.isTooDeep) throw error;
      return refusalOf(TOO_MANY_LEVELS);
    }
  }
  if (reading?.isTooDeep) return refusalOf(TOO_MANY_LEVELS);
  return parsedAsyncBy(schema, value);
}

function parsedBy<T>(schema: ZodType<T>, value: unknown, context?: ParseContext<$ZodIssue>): ZodSafeParseResult<T> {
  if (hasMethod(schema, 'safeParse')) return schema.safeParse(value, context);
  return realZ.safeParse(schema, value, context);
}

function parsedAsyncBy<T>(
  schema: ZodType<T>,
  value: unknown,
  context?: ParseContext<$ZodIssue>,
): Promise<ZodSafeParseResult<T>> {
  if (hasMethod(schema, 'safeParseAsync')) return schema.safeParseAsync(value, context);
  return realZ.safeParseAsync(schema, value, context);
}

/** Whether a schema has the method, or can get it: Zod adds one when it is first read, which a frozen schema does not allow. */
function hasMethod(schema: ZodType, name: 'safeParse' | 'safeParseAsync'): boolean {
  return Object.isExtensible(schema) || Object.hasOwn(schema, name) || !('_zod' in schema);
}

function contextOf(reading: Reading): ParseContext<$ZodIssue> {
  return { [READING]: reading } as ParseContext<$ZodIssue>;
}

/** The answer of the copy. A value is refused if a function of the host did not get problems that it could have taken away. */
function answerOf<T>(parsed: ZodSafeParseResult<T>, reading: Reading, large = true): ZodSafeParseResult<T> {
  if (reading.isTooDeep) return refusalOf(TOO_MANY_LEVELS);
  if (parsed.success) return reading.isAsked && reading.isCut ? refusalOf(LARGE_VALUE) : parsed;
  nameFirst(parsed.error.issues);
  if (large) parsed.error.issues.push({ code: 'custom', path: [], message: LARGE_VALUE });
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
