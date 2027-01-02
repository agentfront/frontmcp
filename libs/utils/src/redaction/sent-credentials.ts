/** Keeps the credentials a request was sent with out of the answer to it. */

import { base64Decode } from '../crypto';
import { redactSecretsInTurns } from './redact-in-turns';

/** A shorter text is not looked for in an answer, so ordinary words are not cut out of it. */
const MIN_CREDENTIAL_LENGTH = 8;

/** A credential with its scheme, as in `Bearer <token>`. */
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
 * The texts an answer can repeat a credential as: the value as it is sent and without its scheme, the pair and the
 * password a `Basic` one holds, and the value of each part of one with named parts, such as `Token token="…"`.
 */
export function sentCredentialTexts(value: string): string[] {
  const credential = value.trim();
  const [, scheme, rest] = SCHEME_AND_CREDENTIAL.exec(credential) ?? [];
  if (scheme === undefined || rest === undefined) return [credential];
  if (scheme.toLowerCase() !== 'basic') return [...new Set([credential, rest, ...credentialPartValues(rest)])];
  const pair = decodedPair(rest);
  const separator = pair?.indexOf(':') ?? -1;
  if (pair === undefined || separator === -1) return [credential, rest];
  return [credential, rest, pair, pair.slice(separator + 1)];
}

/**
 * An answer with `[REDACTED]` where it repeats one of the credential texts, in any form `redactSecrets()` finds. A text
 * shorter than 8 characters is left. A large answer is searched in turns, so others are served meanwhile.
 */
export async function redactSentCredentials<T>(answer: T, credentialTexts: Iterable<string>): Promise<T> {
  const texts = [...credentialTexts].filter((text) => text.length >= MIN_CREDENTIAL_LENGTH);
  return (await redactSecretsInTurns(answer, texts)) as T;
}

/** The value of each `name=value` part of a credential, and what it stands for where it is percent-encoded, as in a cookie. */
export function credentialPartValues(credential: string): string[] {
  const values = PART_VALUES.flatMap((pattern) => [...credential.matchAll(pattern)]).map(
    ([, quoted, singleQuoted, plain]) => quoted?.replace(/\\(.)/gs, '$1') ?? singleQuoted ?? plain,
  );
  return values.flatMap((value) => [value, percentDecoded(value)]);
}

function decodedPair(encoded: string): string | undefined {
  try {
    return new TextDecoder().decode(base64Decode(encoded));
  } catch {
    return undefined;
  }
}

function percentDecoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
