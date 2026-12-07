/**
 * Credential Helpers
 *
 * Shared utilities for credential handling.
 */

import type { Credential } from '../session';
import type { CredentialFactoryContext, CredentialScope } from './auth-providers.types';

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

/** What a provider's factory and refresh get of the request: nothing of the caller for a `global` provider. */
export function factoryContextFor(scope: CredentialScope, context: CredentialFactoryContext): CredentialFactoryContext {
  return scope === 'global' ? { vault: context.vault } : context;
}
