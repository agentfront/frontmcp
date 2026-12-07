import { credentialSecretsOf, REDACTED_CREDENTIAL_VALUE, type Credential } from '@frontmcp/auth';

/** The credential values `this.authProviders` handed out during one request, and the provider of each. */
interface HandedOutCredentials {
  providerOfSecret: Map<string, string>;
  /** The values longest first, so a value that holds another is replaced whole; rebuilt after a new hand-out. */
  secretsLongestFirst?: string[];
  warned: boolean;
}

const handedOutByRequest = new WeakMap<object, HandedOutCredentials>();

/** Remember a credential handed out during the request, to keep its values (and their JSON-escaped form) out of the tool's result. */
export function noteHandedOutCredential(request: object, providerName: string, credential: Credential): void {
  const secrets = credentialSecretsOf(credential);
  if (secrets.length === 0) return;
  let handedOut = handedOutByRequest.get(request);
  if (!handedOut) {
    handedOut = { providerOfSecret: new Map(), warned: false };
    handedOutByRequest.set(request, handedOut);
  }
  for (const secret of secrets) {
    handedOut.providerOfSecret.set(secret, providerName);
    // A JSON text answer escapes newlines and quotes: a PEM key reads as its escaped form there
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret) handedOut.providerOfSecret.set(escaped, providerName);
  }
  handedOut.secretsLongestFirst = undefined;
}

/** A value with the credentials found in it redacted. */
export interface CredentialRedaction<T> {
  value: T;
  /** The providers whose credential was found */
  providers: string[];
  /** Whether no earlier redaction of the request was reported, so this one is the one to log */
  firstInRequest: boolean;
}

type RedactText = (text: string) => string;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** The value with each string redacted; the same value where nothing changed, new arrays and objects where it did. */
function redactStrings(value: unknown, redactText: RedactText): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) {
    const items = value.map((item) => redactStrings(item, redactText));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (!isPlainObject(value)) return value;
  let copy: Record<string, unknown> | undefined;
  for (const [name, member] of Object.entries(value)) {
    const redacted = redactStrings(member, redactText);
    if (redacted === member) continue;
    copy ??= { ...value };
    copy[name] = redacted;
  }
  return copy ?? value;
}

/** Run `redact` with a text redactor for the request's handed-out credentials, when it has any. */
function withRedactor<T>(
  request: object | undefined,
  redact: (redactText: RedactText) => T,
): CredentialRedaction<T> | undefined {
  const handedOut = request && handedOutByRequest.get(request);
  if (!handedOut) return undefined;
  const secrets = (handedOut.secretsLongestFirst ??= [...handedOut.providerOfSecret.keys()].sort(
    (a, b) => b.length - a.length,
  ));
  const providers = new Set<string>();
  const value = redact((text) => {
    let redacted = text;
    for (const secret of secrets) {
      if (!redacted.includes(secret)) continue;
      redacted = redacted.split(secret).join(REDACTED_CREDENTIAL_VALUE);
      providers.add(handedOut.providerOfSecret.get(secret) as string);
    }
    return redacted;
  });
  if (providers.size === 0) return undefined;
  const firstInRequest = !handedOut.warned;
  handedOut.warned = true;
  return { value, providers: [...providers], firstInRequest };
}

/**
 * The value with every credential value handed out during the request replaced with `[REDACTED]`, in every string it
 * holds. Undefined when it holds none, or when no credential was handed out: then nothing is scanned.
 */
export function redactHandedOutCredentials<T>(
  request: object | undefined,
  value: T,
): CredentialRedaction<T> | undefined {
  return withRedactor(request, (redactText) => redactStrings(value, redactText) as T);
}

const MAX_ERROR_DEPTH = 5;

/**
 * Redact, in place, the message, stack and `data` of an error, its `originalError` (a `this.fail()` signal) and its
 * causes, since the client can read them. Undefined when they hold no credential handed out during the request.
 */
export function redactHandedOutCredentialsInError(
  request: object | undefined,
  error: unknown,
): CredentialRedaction<unknown> | undefined {
  return withRedactor(request, (redactText) => {
    let current: unknown = error;
    for (let depth = 0; current instanceof Error && depth < MAX_ERROR_DEPTH; depth++) {
      current.message = redactText(current.message);
      if (current.stack) current.stack = redactText(current.stack);
      const holder = current as { data?: unknown; remedy?: unknown };
      if (isPlainObject(holder.data)) holder.data = redactStrings(holder.data, redactText);
      if (isPlainObject(holder.remedy)) holder.remedy = redactStrings(holder.remedy, redactText);
      const { originalError } = current as { originalError?: unknown };
      current = originalError instanceof Error && originalError !== current ? originalError : current.cause;
    }
    return error;
  });
}
