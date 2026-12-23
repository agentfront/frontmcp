export interface PathParameterOptions {
  /** Accept a value with a `/`, for an API whose ids contain one (`group/project`). Default false. */
  allowSlashes?: boolean;
}

const DOT_SEGMENTS = new Set(['.', '..']);

/** Whether URL parsing, which reads `%2e` as a dot, resolves `segment` instead of keeping it. */
function isDotSegment(segment: string): boolean {
  return DOT_SEGMENTS.has(segment.replace(/%2e/gi, '.'));
}

/**
 * Why `value` can't stand for one parameter of a URL path template, or `undefined` when it can. A value is one segment
 * of the path: not empty, not `.` or `..`, and without `/` or `\`. With `allowSlashes` it may be several segments
 * joined by `/`, none of them empty, `.` or `..` (also written with `%2e`), and still without `\`.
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
  if (!options.allowSlashes) {
    return value.includes('/') || value.includes('\\') ? "cannot contain '/' or '\\'" : undefined;
  }
  if (value.includes('\\')) return "cannot contain '\\'";
  const segments = value.split('/');
  return segments.some((segment) => segment === '' || isDotSegment(segment))
    ? "cannot have an empty, '.' or '..' segment"
    : undefined;
}
