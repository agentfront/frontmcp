/**
 * Credential connections: several accounts of one user (or session) with one provider, such as a personal and a work
 * account (#1678). Each named connection is kept under `<vault key>:<provider>:<connection>`; the default connection
 * keeps the key it always had, `<vault key>:<provider>`.
 */

import { AuthInvalidInputError } from '../errors/auth-internal.errors';

/** The connection a credential is kept under when none is named: the key a credential had before connections. */
export const DEFAULT_CREDENTIAL_CONNECTION = 'default';

/** A connection id: 1 to 64 letters, digits, `_` or `-`, starting with a letter or a digit. */
export const CREDENTIAL_CONNECTION_PATTERN = /^[\dA-Za-z][\w-]{0,63}$/;

/** Whether a value is a connection id `get(name, { connection })` and the other accessor methods take. */
export function isCredentialConnection(value: unknown): value is string {
  return typeof value === 'string' && CREDENTIAL_CONNECTION_PATTERN.test(value);
}

/**
 * The named connection a caller asked for, or undefined for the default one (none given, or `'default'`).
 *
 * @throws AuthInvalidInputError for a value that is not a connection id
 */
export function namedConnectionOf(connection: string | undefined): string | undefined {
  if (connection === undefined || connection === DEFAULT_CREDENTIAL_CONNECTION) return undefined;
  if (!isCredentialConnection(connection)) {
    throw new AuthInvalidInputError(
      'A credential connection is 1 to 64 letters, digits, _ or -, starting with a letter or a digit',
    );
  }
  return connection;
}

/** How a provider's credential for a connection is named in keys, caches and errors: `<provider>[:<connection>]`. */
export function credentialNameOf(provider: string, connection?: string): string {
  return connection === undefined ? provider : `${provider}:${connection}`;
}

/** The provider and the named connection a credential name stands for; a provider name never holds `:`. */
export function parseCredentialName(name: string): { provider: string; connection?: string } {
  const separator = name.indexOf(':');
  if (separator === -1) return { provider: name };
  return { provider: name.slice(0, separator), connection: name.slice(separator + 1) };
}
