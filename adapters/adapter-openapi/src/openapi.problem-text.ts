import type { SchemaProblem } from './openapi.schema-check';

/** The most characters of the place and of the text of each problem. */
const MAX_PROBLEM_LENGTH = 500;
/** The most characters of all problems together. */
const MAX_TEXT_LENGTH = 4_000;

/** How the problems of a value are shown. */
export interface ProblemTextOptions {
  /** What stands for the value itself, `input` by default. */
  root?: string;
  /** Whether the value has more problems than these. */
  hasMore?: boolean;
  /** Changes the whole place and the whole text of a problem before they are cut, such as to take a credential out. */
  change?(text: string): string;
}

/**
 * What a schema refuses in a value, in one line: the first problems, each with its place. It has at most about 4,000
 * characters, whatever the schema lists and the value holds.
 */
export function textOfProblems(
  problems: readonly SchemaProblem[],
  { root = 'input', hasMore = false, change = (text) => text }: ProblemTextOptions = {},
): string {
  const cut = (text: string): string => {
    const changed = change(text);
    return changed.length > MAX_PROBLEM_LENGTH ? `${changed.slice(0, MAX_PROBLEM_LENGTH)}...` : changed;
  };
  const shown: string[] = [];
  let left = MAX_TEXT_LENGTH;
  for (const { path, message } of problems) {
    const text = `${cut(path.join('.')) || root}: ${cut(message)}`;
    left -= text.length;
    if (left < 0) break;
    shown.push(text);
  }
  return [...shown, ...(hasMore || shown.length < problems.length ? ['and more'] : [])].join('; ');
}
