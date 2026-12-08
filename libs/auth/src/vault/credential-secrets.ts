import { base64Encode } from '@frontmcp/utils';

import type { Credential } from '../session';

/** What a credential value is replaced with where it is redacted. */
export const REDACTED_CREDENTIAL_VALUE = '[REDACTED]';

/** Values shorter than this are not looked for in tool results, so ordinary words are not cut out of them. */
export const MIN_REDACTED_SECRET_LENGTH = 8;

/**
 * Per credential type, its secret members: `true` for the whole member, `false` for its members named as secrets. The
 * `data` of a `custom` credential is opaque, so every value in it counts as secret.
 */
const SECRET_MEMBERS: Record<Credential['type'], Record<string, boolean>> = {
  oauth: { accessToken: true, refreshToken: true, idToken: true },
  oauth_pkce: { accessToken: true, refreshToken: true, idToken: true },
  api_key: { key: true },
  basic: { password: true, encodedValue: true },
  bearer: { token: true },
  private_key: { keyData: true, passphrase: true },
  mtls: { privateKey: true, passphrase: true },
  custom: { data: true, headers: true },
  ssh_key: { privateKey: true, passphrase: true },
  service_account: { credentials: false },
};

const SECRET_NAME = /secret|token|password|passphrase|private|signature|credential|api_?key|^key$/i;
const NOT_A_SECRET_NAME = /(?:ur[il]|id)$/i;

function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name) && !NOT_A_SECRET_NAME.test(name);
}

function mapLeaves(value: unknown, isSecret: boolean, replace: (secret: string) => string): unknown {
  if (typeof value === 'string') return isSecret ? replace(value) : value;
  if (Array.isArray(value)) return value.map((item) => mapLeaves(item, isSecret, replace));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, mapLeaves(item, isSecret || isSecretName(name), replace)]),
  );
}

/** A copy of the credential with each secret value replaced. */
function mapSecretValues<T extends Credential>(credential: T, replace: (secret: string) => string): T {
  const copy: Record<string, unknown> = { ...credential };
  for (const [member, whole] of Object.entries(SECRET_MEMBERS[credential.type] ?? {})) {
    if (copy[member] !== undefined) copy[member] = mapLeaves(copy[member], whole, replace);
  }
  return copy as T;
}

/** The credential with its secret values replaced by {@link REDACTED_CREDENTIAL_VALUE}: safe to log or answer. */
export function redactedCredential<T extends Credential>(credential: T): T {
  return mapSecretValues(credential, () => REDACTED_CREDENTIAL_VALUE);
}

/**
 * The secret values of a credential at least {@link MIN_REDACTED_SECRET_LENGTH} long, with the `Basic` value of a
 * `basic` credential: what a tool result must not carry.
 */
export function credentialSecretsOf(credential: Credential): string[] {
  const secrets = new Set<string>();
  mapSecretValues(credential, (secret) => {
    secrets.add(secret);
    return secret;
  });
  if (credential.type === 'basic') {
    secrets.add(base64Encode(new TextEncoder().encode(`${credential.username}:${credential.password}`)));
  }
  return [...secrets].filter((secret) => secret.length >= MIN_REDACTED_SECRET_LENGTH);
}

/**
 * The forms a credential's secret values ({@link credentialSecretsOf}) take in a tool result: each one, and the
 * JSON-escaped form a JSON text answer carries where it differs (a PEM key's newlines and quotes).
 */
export function credentialSecretForms(credential: Credential): string[] {
  return credentialSecretsOf(credential).flatMap((secret) => {
    const escaped = JSON.stringify(secret).slice(1, -1);
    return escaped === secret ? [secret] : [secret, escaped];
  });
}

const INSPECT = Symbol.for('nodejs.util.inspect.custom');

/**
 * A copy of the credential whose `JSON.stringify()` and `util.inspect()` (so most loggers) show it redacted. Its
 * members read as they are; a spread (`{ ...credential }`) is a plain copy that serializes the values.
 */
export function withRedactedSerialization<T extends Credential>(credential: T): T {
  const copy = { ...credential };
  const redacted = () => redactedCredential(copy);
  Object.defineProperties(copy, { toJSON: { value: redacted }, [INSPECT]: { value: redacted } });
  return copy;
}

const AUTHORIZATION_VALUE = /\b(Bearer|Basic|Token)([ \t]+)[\w.~+/=-]{8,}/gi;
const JWT_LIKE = /\beyJ[\w-]+\.[\w-]+\.[\w-]*/g;
const URL_PASSWORD = /(\/\/[^\s/:@]+:)[^\s/@]+@/g;
/** A name and the separator after it, as in `api_key=` or `"token": `, at the start of a word. */
const NAME_AND_SEPARATOR = /(?<![\w-])([\w-]+)["']?[ \t]*[:=][ \t]*/g;
/** The value after a separator: quoted (to the closing quote, escapes included) or up to a delimiter. */
const NAMED_VALUE = /"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|[^\s"',;&}]+/y;

/** Whether a quoted value ends with its closing quote, not an escaped one. */
function closesQuote(value: string, quote: string): boolean {
  if (value.length < 2 || !value.endsWith(quote)) return false;
  let backslashes = 0;
  for (let index = value.length - 2; index > 0 && value[index] === '\\'; index--) backslashes++;
  return backslashes % 2 === 0;
}

/** A value redacted; a quoted one keeps its quotes. */
function redactedValue(value: string): string {
  const quote = value[0] === '"' || value[0] === "'" ? value[0] : '';
  if (!quote) return REDACTED_CREDENTIAL_VALUE;
  return `${quote}${REDACTED_CREDENTIAL_VALUE}${closesQuote(value, quote) ? quote : ''}`;
}

/**
 * Each value named like a secret replaced. Only a secret's value is consumed, so the value of any other name (a URL,
 * say) is searched too, in one pass.
 */
function redactNamedValues(text: string): string {
  const names = new RegExp(NAME_AND_SEPARATOR);
  const values = new RegExp(NAMED_VALUE);
  let redacted = '';
  let copiedUpTo = 0;
  for (let match = names.exec(text); match; match = names.exec(text)) {
    if (!isSecretName(match[1])) continue;
    values.lastIndex = names.lastIndex;
    const value = values.exec(text)?.[0];
    if (!value) continue;
    redacted += text.slice(copiedUpTo, names.lastIndex) + redactedValue(value);
    copiedUpTo = names.lastIndex += value.length;
  }
  return redacted + text.slice(copiedUpTo);
}

/**
 * The text with credential values replaced by {@link REDACTED_CREDENTIAL_VALUE}: the secret values of the credentials
 * given, and values that look like one (an `Authorization` value, a JWT, a URL's password, a value named like a secret
 * as in `api_key=...` or `"token": "..."`, also inside another value such as a URL). For text that can carry a
 * credential, such as an upstream error message.
 */
export function redactCredentialText(text: string, credentials: readonly Credential[] = []): string {
  const secrets = credentials.flatMap(credentialSecretsOf).sort((a, b) => b.length - a.length);
  let redacted = text;
  for (const secret of secrets) redacted = redacted.split(secret).join(REDACTED_CREDENTIAL_VALUE);
  return redactNamedValues(
    redacted
      .replace(AUTHORIZATION_VALUE, `$1$2${REDACTED_CREDENTIAL_VALUE}`)
      .replace(JWT_LIKE, REDACTED_CREDENTIAL_VALUE)
      .replace(URL_PASSWORD, `$1${REDACTED_CREDENTIAL_VALUE}@`),
  );
}
