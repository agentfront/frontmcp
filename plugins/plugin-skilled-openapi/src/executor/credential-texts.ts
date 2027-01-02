import { type SecurityContext } from '@frontmcp/adapter-openapi';
import { credentialPartValues, sentCredentialTexts } from '@frontmcp/utils';

/**
 * The texts an answer can repeat a request's credentials as: each whole value, what follows its scheme, the user name
 * and password a `Basic` value holds, together and alone, and the value of each part of one such as
 * `Token token="…", nonce="…"`, `sid=…; theme=dark` or `id=…&secret=…`. A user name alone is left out without `userNames`.
 */
export function credentialTextsOf(context: SecurityContext, { userNames = true } = {}): string[] {
  const { jwt, apiKey, apiKeys, oauth2Token } = context;
  const values = [jwt, apiKey, oauth2Token, ...Object.values(apiKeys ?? {})].filter(isText);
  return [...new Set(values.flatMap((value) => [...textsOf(value, userNames), ...credentialPartValues(value)]))];
}

/** The texts an answer can repeat the user name and password of a URL as: together, and alone. */
export function userInfoTextsOf(url: string, { userNames = true } = {}): string[] {
  try {
    const { username, password } = new URL(url);
    const [user, secret] = [username, password].map(percentDecoded);
    return [`${user}:${secret}`, ...(userNames ? [user] : []), secret];
  } catch {
    return [];
  }
}

function percentDecoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function textsOf(value: string, userNames: boolean): string[] {
  const texts = sentCredentialTexts(value);
  const pair = /^basic\s/i.test(value.trim()) ? texts[2] : undefined;
  if (!userNames || pair === undefined) return texts;
  return [...texts.slice(0, 3), pair.slice(0, pair.indexOf(':')), ...texts.slice(3)];
}

function isText(value: unknown): value is string {
  return typeof value === 'string';
}
