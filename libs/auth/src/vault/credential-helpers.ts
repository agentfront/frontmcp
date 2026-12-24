/**
 * Credential Helpers
 *
 * Shared utilities for credential handling.
 */

import { startSharedWork } from '@frontmcp/utils';

import type { Credential } from '../session';
import type { CredentialScope } from './auth-providers.types';

/**
 * Extract expiry time from a credential.
 *
 * @param credential - The credential to extract expiry from
 * @returns Expiry timestamp in epoch ms, or undefined if no expiry
 */
export function extractCredentialExpiry(credential: Credential): number | undefined {
  switch (credential.type) {
    case 'oauth':
    case 'oauth_pkce':
    case 'bearer':
    case 'service_account':
      return credential.expiresAt;
    default:
      return undefined;
  }
}

/** Asks a provider or the credential source: outside every request for a `global` credential, the server's own. */
export function askForCredential<T>(scope: CredentialScope, ask: () => Promise<T>): Promise<T> {
  return scope === 'global' ? startSharedWork(ask) : ask();
}
