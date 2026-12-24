/**
 * Credential Helpers
 *
 * Shared utilities for credential handling.
 */

import { canonicalJson, startSharedWork } from '@frontmcp/utils';

import type { Credential } from '../session';
import type { CredentialFactoryContext, CredentialScope } from './auth-providers.types';

/** Whether a credential is present and not expired. */
export function isLiveCredential(credential: Credential | null | undefined): credential is Credential {
  if (!credential) return false;
  const expiresAt = extractCredentialExpiry(credential);
  return expiresAt === undefined || Date.now() < expiresAt;
}

/** Whether two credentials are the same, whatever the order of their members. */
export function sameCredential(a: Credential | null | undefined, b: Credential | null | undefined): boolean {
  if (!a || !b) return (a ?? undefined) === (b ?? undefined);
  try {
    return canonicalJson(a) === canonicalJson(b);
  } catch {
    return JSON.stringify(a) === JSON.stringify(b);
  }
}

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

/** Asks a provider or the credential source: outside every request for a `global` credential, the server's own. */
export function askForCredential<T>(scope: CredentialScope, ask: () => Promise<T>): Promise<T> {
  return scope === 'global' ? startSharedWork(ask) : ask();
}
