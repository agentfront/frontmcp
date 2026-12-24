import { credentialSecretsOf, type Credential } from '@frontmcp/auth';
import { redactSecrets } from '@frontmcp/utils';

/** The credential values `this.authProviders` handed out during one request, and the provider of each. */
interface HandedOutCredentials {
  providerOfSecret: Map<string, string>;
  warned: boolean;
}

const handedOutByRequest = new WeakMap<object, HandedOutCredentials>();

/** Remember a credential handed out during the request, to keep its values out of the tool's result. */
export function noteHandedOutCredential(request: object, providerName: string, credential: Credential): void {
  const secrets = credentialSecretsOf(credential);
  if (secrets.length === 0) return;
  let handedOut = handedOutByRequest.get(request);
  if (!handedOut) {
    handedOut = { providerOfSecret: new Map(), warned: false };
    handedOutByRequest.set(request, handedOut);
  }
  for (const secret of secrets) handedOut.providerOfSecret.set(secret, providerName);
}

/** A value with the credentials found in it redacted. */
export interface CredentialRedaction<T> {
  value: T;
  /** The providers whose credential was found */
  providers: string[];
  /** Whether no earlier redaction of the request was reported, so this one is the one to log */
  firstInRequest: boolean;
}

type Redact = <P>(part: P) => P;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Run `redact` with a redactor for the request's handed-out credentials, when it has any. */
function withRedactor<T>(
  request: object | undefined,
  redact: (redactPart: Redact) => T,
): CredentialRedaction<T> | undefined {
  const handedOut = request && handedOutByRequest.get(request);
  if (!handedOut) return undefined;
  const { providerOfSecret } = handedOut;
  const secrets = [...providerOfSecret.keys()];
  const providers = new Set<string>();
  const noteProvider = (secret: string) => void providers.add(providerOfSecret.get(secret) as string);
  const value = redact(<P>(part: P) => redactSecrets(part, secrets, noteProvider) as P);
  if (providers.size === 0) return undefined;
  const firstInRequest = !handedOut.warned;
  handedOut.warned = true;
  return { value, providers: [...providers], firstInRequest };
}

/**
 * The value with every credential value handed out during the request replaced with `[REDACTED]`, in every string and
 * member name it holds. A class instance that holds one becomes its JSON form, which a kept result can be made of.
 * Undefined when it holds none, or when no credential was handed out: then nothing is scanned.
 */
export function redactHandedOutCredentials<T>(
  request: object | undefined,
  value: T,
): CredentialRedaction<T> | undefined {
  return withRedactor(request, (redact) => redact(value));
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
  return withRedactor(request, (redact) => {
    let current: unknown = error;
    for (let depth = 0; current instanceof Error && depth < MAX_ERROR_DEPTH; depth++) {
      current.message = redact(current.message);
      if (current.stack) current.stack = redact(current.stack);
      const holder = current as { data?: unknown; remedy?: unknown };
      if (isPlainObject(holder.data)) holder.data = redact(holder.data);
      if (isPlainObject(holder.remedy)) holder.remedy = redact(holder.remedy);
      const { originalError } = current as { originalError?: unknown };
      current = originalError instanceof Error && originalError !== current ? originalError : current.cause;
    }
    return error;
  });
}
