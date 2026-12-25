export interface PathParameterOptions {
  /** Accept a value with a `/`, for an API whose ids contain one (`group/project`). Default false. */
  allowSlashes?: boolean;
}

const DOT_SEGMENTS = new Set(['.', '..']);
const REFUSED_SEGMENTS = new Set(['', '.', '..']);

/** What stands before the first `;` of a segment. */
function beforeSemicolon(segment: string): string {
  return segment.split(';', 1)[0];
}

/** Whether `segment` is empty, `.` or `..`, or starts with `;`, `.;` or `..;`; URL parsing reads `%2e` as a dot. */
function isRefusedSegment(segment: string): boolean {
  return REFUSED_SEGMENTS.has(beforeSemicolon(segment.replace(/%2e/gi, '.').replace(/%3b/gi, ';')));
}

/**
 * Why `value` can't stand for one parameter of a URL path template, or `undefined` when it can. A value is one segment
 * of the path: not empty, `.` or `..`, not starting with `;`, `.;` or `..;`, and without `/` or `\`. With `allowSlashes`
 * it may be several such segments joined by `/` (`%2e` and `%3b` count as `.` and `;` there), still without `\`.
 *
 * The answer never holds the value. Encode an accepted value with `encodeURIComponent`, which sends `/` as `%2F`.
 *
 * @example
 * pathParameterProblem('42') // undefined
 * pathParameterProblem('group/project') // "cannot contain '/' or '\\'"
 * pathParameterProblem('group/project', { allowSlashes: true }) // undefined
 */
export function pathParameterProblem(value: string, options: PathParameterOptions = {}): string | undefined {
  if (value === '') return 'cannot be empty';
  if (DOT_SEGMENTS.has(value)) return "cannot be '.' or '..'";
  if (REFUSED_SEGMENTS.has(beforeSemicolon(value))) return "cannot start with ';', '.;' or '..;'";
  if (!options.allowSlashes) {
    return value.includes('/') || value.includes('\\') ? "cannot contain '/' or '\\'" : undefined;
  }
  if (value.includes('\\')) return "cannot contain '\\'";
  return value.split('/').some(isRefusedSegment)
    ? "cannot have a segment that is empty, '.' or '..', or that starts with ';', '.;' or '..;'"
    : undefined;
}
