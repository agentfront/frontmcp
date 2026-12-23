import { type SecurityContext } from '@frontmcp/adapters/openapi';
import { base64Decode } from '@frontmcp/utils';

/** A credential with its scheme, as in `Bearer <token>` or `Basic <pair>`. */
const SCHEME_AND_CREDENTIAL = /^([a-z][\w-]*)\s+(\S.*)$/is;

/**
 * The value of a `name=value` part: in double quotes, where `\` escapes a character, in single ones, or up to a space or
 * one of the separators. The `=` a base64 text ends with begins none. A space after `=` belongs to some credentials and
 * ends an empty value in others, and `&` separates the parts of some and is a character of a value in others: each
 * reading counts.
 */
const PART_VALUES = [
  /=(?:"((?:[^"\\]|\\.)+)"|'([^']+)'|["']?([^\s="',;][^\s,;]*))/gs,
  /=(?:"((?:[^"\\]|\\.)+)"|'([^']+)'|["']?([^\s="',;&][^\s,;&]*))/gs,
  /=\s+(?:"((?:[^"\\]|\\.)+)"|'([^']+)'|["']?([^\s="',;][^\s,;]*))/gs,
  /=\s+(?:"((?:[^"\\]|\\.)+)"|'([^']+)'|["']?([^\s="',;&][^\s,;&]*))/gs,
];

/**
 * The texts an answer can repeat a request's credentials as: each whole value, what follows its scheme, the user name
 * and password a `Basic` value holds, together and alone, and the value of each part of one such as
 * `Token token="…", nonce="…"`, `sid=…; theme=dark` or `id=…&secret=…`.
 */
export function credentialTextsOf(context: SecurityContext): string[] {
  const { jwt, apiKey, apiKeys, oauth2Token } = context;
  const values = [jwt, apiKey, oauth2Token, ...Object.values(apiKeys ?? {})].filter(isText);
  return [...new Set(values.flatMap((value) => [...textsOf(value), ...partValuesOf(value)]))];
}

/** The texts an answer can repeat the user name and password of a URL as: together, and alone. */
export function userInfoTextsOf(url: string): string[] {
  let userInfo: string[];
  try {
    const { username, password } = new URL(url);
    userInfo = [username, password].map(percentDecoded);
  } catch {
    return [];
  }
  return [userInfo.join(':'), ...userInfo];
}

/** The value of each part, and what it stands for where it is percent-encoded, as in a cookie. */
function partValuesOf(credential: string): string[] {
  const values = PART_VALUES.flatMap((pattern) => [...credential.matchAll(pattern)]).map(
    ([, quoted, singleQuoted, plain]) => quoted?.replace(/\\(.)/gs, '$1') ?? singleQuoted ?? plain,
  );
  return values.flatMap((value) => [value, percentDecoded(value)]);
}

function percentDecoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function textsOf(value: string): string[] {
  const credential = value.trim();
  const [, scheme, rest] = SCHEME_AND_CREDENTIAL.exec(credential) ?? [];
  if (scheme === undefined || rest === undefined) return [credential];
  if (scheme.toLowerCase() !== 'basic') return [credential, rest];
  const pair = decodedPair(rest);
  if (pair === undefined) return [credential, rest];
  const separator = pair.indexOf(':');
  const parts = separator === -1 ? [] : [pair.slice(0, separator), pair.slice(separator + 1)];
  return [credential, rest, pair, ...parts];
}

function decodedPair(encoded: string): string | undefined {
  try {
    return new TextDecoder().decode(base64Decode(encoded));
  } catch {
    return undefined;
  }
}

function isText(value: unknown): value is string {
  return typeof value === 'string';
}
