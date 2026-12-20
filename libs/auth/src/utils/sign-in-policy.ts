import { isReservedJwtClaim } from './sign-in-claims';

/** The local sign-in options that decide whether anything verifies who signs in. */
export interface UnverifiedSignInOptions {
  authenticate?: unknown;
  login?: { unverified?: boolean };
  providers?: readonly unknown[];
  federatedAuth?: { subjectFrom?: string };
}

/**
 * Why a local sign-in takes the user's word for who they are: no `authenticate` verifier and no provider
 * (`'no-providers'`), or providers with `federatedAuth.subjectFrom: 'email'` (`'subject-from-email'`). Undefined when a
 * verifier or a provider account names the user, or `login.unverified` accepts the typed email.
 */
export function unverifiedLocalSignIn(
  options: UnverifiedSignInOptions,
): 'no-providers' | 'subject-from-email' | undefined {
  if (typeof options.authenticate === 'function' || options.login?.unverified === true) return undefined;
  if ((options.providers?.length ?? 0) === 0) return 'no-providers';
  return options.federatedAuth?.subjectFrom === 'email' ? 'subject-from-email' : undefined;
}

/** The remote-mode options that decide whether the token carries the tenant claim. */
export interface TenantForwardingOptions {
  tenant?: unknown;
  tenantRequired?: boolean;
  providerConfig?: { forwardClaims?: readonly string[] | Record<string, string> };
}

/**
 * In remote mode the token carries only the provider claims `providerConfig.forwardClaims` names: the `auth.tenant`
 * claim it does not name, and whether the server must refuse to start (`tenantRequired` not false). Undefined when the
 * claim reaches the token, or `auth.tenant` is a function.
 */
export function unforwardedTenantClaim(
  options: TenantForwardingOptions,
): { claim: string; refuse: boolean } | undefined {
  if (typeof options.tenant !== 'string') return undefined;
  const claim = options.tenant;
  // A claim this server writes itself, such as `sub`, is in every token
  if (isReservedJwtClaim(claim.split('.')[0])) return undefined;
  const forward = options.providerConfig?.forwardClaims;
  const forwardedNames = Array.isArray(forward) ? forward : Object.values(forward ?? {});
  if (forwardedNames.some((name) => claim === name || claim.startsWith(`${name}.`))) return undefined;
  return { claim, refuse: options.tenantRequired !== false };
}
