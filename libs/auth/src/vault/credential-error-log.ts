import { escapeControlCharacters } from '@frontmcp/utils';

import type { AuthLogger } from '../common/auth-logger.interface';

const MAX_LOGGED_CHARACTERS = 500;
const REDACTED = '[REDACTED]';
const AUTHORIZATION_VALUE = /\b(Bearer|Basic|Token) [\w.~+/=-]{8,}/gi;
const JWT_LIKE = /\beyJ[\w-]+\.[\w-]+\.[\w-]*/g;
const URL_PASSWORD = /(\/\/[^\s/:@]*:)[^\s/@]+@/g;
const NAMED_SECRET =
  /\b((?:access_|refresh_|id_)?token|\w{0,40}secret|password|api_?key)(["']?[ \t]?[:=][ \t]?["']?)[^\s"',;&}]+/gi;

/** The start of an error's message, without the values in it that look like a credential. */
function loggableMessageOf(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, MAX_LOGGED_CHARACTERS);
  const redacted = message
    .replace(AUTHORIZATION_VALUE, `$1 ${REDACTED}`)
    .replace(JWT_LIKE, REDACTED)
    .replace(URL_PASSWORD, `$1${REDACTED}@`)
    .replace(NAMED_SECRET, `$1$2${REDACTED}`);
  return escapeControlCharacters(redacted);
}

/**
 * Log why a credential could not be loaded, refreshed or stored: the error's name, code and message only. A provider's
 * error can hold the request it answers, with the credential in it.
 */
export function logCredentialError(logger: AuthLogger | undefined, what: string, error: unknown): void {
  const { name, code, status } = (error ?? {}) as { name?: unknown; code?: unknown; status?: unknown };
  logger?.warn(what, {
    name: typeof name === 'string' ? name : typeof error,
    ...((typeof code === 'string' || typeof code === 'number') && { code }),
    ...(typeof status === 'number' && { status }),
    message: loggableMessageOf(error),
  });
}
