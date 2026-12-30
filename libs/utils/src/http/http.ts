/**
 * HTTP utilities for URL validation and request handling.
 *
 * Provides security-focused validation for URLs and HTTP operations.
 */

/**
 * Validate and normalize a base URL.
 * Only allows http: and https: protocols to prevent SSRF attacks.
 *
 * @param url - URL string to validate
 * @returns Validated URL object
 * @throws Error if URL is invalid or uses unsupported protocol
 *
 * @example
 * validateBaseUrl('https://api.example.com') // URL object
 * validateBaseUrl('http://localhost:3000') // URL object
 * validateBaseUrl('file:///etc/passwd') // throws Error
 * validateBaseUrl('javascript:alert(1)') // throws Error
 */
export function validateBaseUrl(url: string): URL {
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error(`Unsupported protocol: ${parsed.protocol}. Only http: and https: are supported.`);
    }
    return parsed;
  } catch (err) {
    if (err instanceof Error && err.message.includes('Unsupported protocol')) {
      throw err;
    }
    throw new Error('Invalid base URL: it must be an absolute URL, such as https://api.example.com');
  }
}

/**
 * An address as a log line or an error names it: scheme, host and port, and the path where `path` asks for it.
 * A key can be in the other parts.
 */
export function shownAddress(address: string, { path = false } = {}): string {
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (!url?.host) return 'the configured endpoint';
  return `${url.protocol}//${url.host}${path ? url.pathname : ''}`;
}

/** A text, such as the message of a failed request, that names `address` as {@link shownAddress} does. */
export function withShownAddress(text: string, address: string): string {
  const forms = URL.canParse(address) ? [address, new URL(address).href] : [address];
  return forms
    .filter((form) => form !== '')
    .reduce((shown, form) => shown.split(form).join(shownAddress(address)), text);
}

const HTTP_ADDRESS = /https?:\/\/[^\s"'`<>]+/gi;

/** A text with every http(s) address in it named as {@link shownAddress} does. */
export function withShownAddresses(text: string): string {
  return text.replace(HTTP_ADDRESS, (match) => {
    let end = match.length;
    while ('.,;:!?)]}'.includes(match[end - 1])) end--;
    const isIpv6Host = match[end] === ']' && match.lastIndexOf('[', end) > match.lastIndexOf(']', end - 1);
    const address = match.slice(0, isIpv6Host ? end + 1 : end);
    return `${URL.canParse(address) ? shownAddress(address) : 'an address'}${match.slice(address.length)}`;
  });
}

/** A path or a query of this length stays: `/api/mcp` names nothing of its own, and `/a` is a part of other texts. */
const MAX_PLAIN_CHARACTERS = 8;
const HTML_ESCAPES = new Map([
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['"', '&quot;'],
  ["'", '&#39;'],
]);

/**
 * A text, such as the body of an HTTP error, that does not name the path and the query of `address`: each is replaced
 * where the whole of it stands, also decoded, percent-encoded, or escaped for HTML or JSON.
 */
export function withoutPathOf(text: string, address: string): string {
  if (!URL.canParse(address)) return text;
  const { pathname, search } = new URL(address);
  return withoutPart(withoutPart(text, search, '?<query>'), pathname.replace(/\/$/, ''), '<path>');
}

/** A text that a server answered, such as its HTTP status text, as {@link withShownAddress} and {@link withoutPathOf} do. */
export function withoutAddress(text: string, address: string): string {
  return withoutPathOf(withShownAddress(text, address), address);
}

function withoutPart(text: string, part: string, name: string): string {
  if (part.length <= MAX_PLAIN_CHARACTERS) return text;
  const forms = [part, decoded(part)].flatMap((form) => [
    form,
    encodeURIComponent(form),
    form.replaceAll('/', '\\/'),
    form.replace(/[&<>"']/g, (character) => HTML_ESCAPES.get(character) ?? character),
  ]);
  return forms.reduce((shown, form) => shown.split(form).join(name), text);
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
