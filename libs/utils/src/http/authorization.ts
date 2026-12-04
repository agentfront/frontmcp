/**
 * `Authorization` header parsing (RFC 9110 §11.6.2) without regular expressions.
 *
 * Every function here reads its input once, so the time it takes grows linearly with the
 * header's length whatever the header holds.
 */

const SPACE = 0x20;
const TAB = 0x09;

/** Whether `value` holds a line terminator, which a single-line credential never does. */
function hasLineTerminator(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

/** Whether `header` starts with `scheme`, compared ASCII case-insensitively (`scheme` is lower case). */
function startsWithScheme(header: string, scheme: string): boolean {
  if (header.length < scheme.length) return false;
  for (let i = 0; i < scheme.length; i++) {
    let code = header.charCodeAt(i);
    if (code >= 0x41 && code <= 0x5a) code += 0x20;
    if (code !== scheme.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * The credentials of an `Authorization` header that uses `scheme`, or `undefined`.
 *
 * - The scheme matches case-insensitively and needs at least one space or tab after it.
 * - The credentials are the rest of the header with surrounding whitespace removed.
 * - A header without the scheme, with nothing (or only whitespace) after it, or with
 *   credentials that span lines gives `undefined`.
 *
 * @example
 * ```typescript
 * parseAuthorizationCredentials('Basic dXNlcjpwYXNz', 'Basic'); // 'dXNlcjpwYXNz'
 * parseAuthorizationCredentials('Bearer abc', 'Basic'); // undefined
 * ```
 */
export function parseAuthorizationCredentials(authorization: string | undefined, scheme: string): string | undefined {
  if (typeof authorization !== 'string' || scheme.length === 0) return undefined;
  const header = authorization.trim();
  const lowerScheme = scheme.toLowerCase();
  if (!startsWithScheme(header, lowerScheme)) return undefined;
  const separator = header.charCodeAt(lowerScheme.length);
  if (separator !== SPACE && separator !== TAB) return undefined;
  const credentials = header.slice(lowerScheme.length + 1).trim();
  if (credentials.length === 0 || hasLineTerminator(credentials)) return undefined;
  return credentials;
}

/**
 * The token of an `Authorization: Bearer <token>` header (RFC 6750 §2.1), or `undefined`.
 *
 * `bearer` matches case-insensitively and needs at least one space or tab after it; the token
 * is the rest of the header with surrounding whitespace removed. A missing header, another
 * scheme, a missing or whitespace-only token, or a token that spans lines gives `undefined`.
 *
 * Use it for every `Authorization` header instead of a regular expression: it runs in linear
 * time on any input.
 *
 * @example
 * ```typescript
 * parseBearerToken('Bearer abc.def'); // 'abc.def'
 * parseBearerToken('bearer \t abc'); // 'abc'
 * parseBearerToken('Bearer '); // undefined
 * parseBearerToken('Basic abc'); // undefined
 * ```
 */
export function parseBearerToken(authorization: string | undefined): string | undefined {
  return parseAuthorizationCredentials(authorization, 'Bearer');
}
