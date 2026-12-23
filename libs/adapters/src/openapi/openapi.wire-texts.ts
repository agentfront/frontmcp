/** Why a header can't carry the text, or `undefined` when it can. The answer never holds the text. */
export function headerTextProblem(text: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(text)) return 'contains control characters (possible header injection attack)';
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\xff]/.test(text)) return 'contains characters a header cannot carry';
  if (/^[ \t]|[ \t]$/.test(text)) return 'begins or ends with a space, which HTTP drops';
  return undefined;
}

/** Whether a quoted text begins in this one and does not end in it: a reader of a header's list goes on to the next item. */
export function hasOpenQuote(text: string): boolean {
  return text.replace(/"[^"\\]*"/g, '').includes('"');
}

/** A character a cookie carries as it is (RFC 6265). */
const COOKIE_CHARACTER = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]$/;

/**
 * Why a cookie can't carry the text as it is, or `undefined` when it can. An API may read percent escapes, so the text
 * may hold one only for a character that needs it.
 */
export function cookieTextProblem(text: string): string | undefined {
  if ([...text].some((character) => !COOKIE_CHARACTER.test(character))) {
    return 'contains characters a cookie cannot carry: write them percent-encoded';
  }
  const escapes = text.match(/%[0-9A-Fa-f]{2}/g) ?? [];
  const isNeedless = (escape: string): boolean => {
    const character = String.fromCharCode(parseInt(escape.slice(1), 16));
    return escape !== escape.toUpperCase() || (character !== '%' && COOKIE_CHARACTER.test(character));
  };
  return escapes.some(isNeedless) ? 'writes characters percent-encoded that need it not' : undefined;
}

/**
 * The names an API can read in the text of a `Cookie` header. A `;` separates its cookies, to some APIs a `,` or a space
 * too, and some read percent escapes in a name.
 */
export function cookieNamesReadIn(text: string): string[] {
  const names = text.split(/[;,\s]+/).map((cookie) => cookie.split('=', 1)[0]);
  const characterOf = (_escape: string, hex: string): string => String.fromCharCode(parseInt(hex, 16));
  return names.filter((name) => name !== '').map((name) => name.replace(/%([0-7][0-9a-f])/gi, characterOf));
}

/** Whether a cookie can carry a credential, which is sent as it is. */
export function isCookieCredential(text: string): boolean {
  return /^[\x21\x23-\x3a\x3c-\x5b\x5d-\x7e]*$/.test(text);
}

/** Whether a header or a cookie can have the name. */
export function isToken(name: string): boolean {
  return /^[\w!#$%&'*+\-.^`|~]+$/.test(name);
}
