// Which claims cannot carry the tenant of an assertion grant's token, an `id-jag` entry's or a `wag` entry's.
import type { AuthoritiesClaimsMapping } from '../authorities/authorities.profiles';
import { PRINCIPAL_KIND_CLAIMS } from '../session/utils/principal';
import { isReservedJwtClaim } from '../utils/sign-in-claims';
import { WAG_TOKEN_RESERVED_CLAIMS } from './wag/wag.redemption';

/** What `authorities.claimsMapping` may read from a claim that a tenant must not become. */
const MAPPED_RIGHTS = ['roles', 'permissions', 'userId'] as const;

/**
 * What else a claim says, so that the tenant of an assertion grant's token is never written to it: a value of the token
 * itself, who the caller is, or what they may do, as this server reads it by default or `authorities.claimsMapping`
 * (`mapping`) tells it to. Undefined for a claim that can carry the tenant.
 */
export function otherMeaningOf(claim: string, mapping: AuthoritiesClaimsMapping | undefined): string | undefined {
  const mapped = MAPPED_RIGHTS.find((right) => mapping?.[right] === claim);
  if (mapped !== undefined) return `the claim authorities.claimsMapping.${mapped} reads`;
  const isReserved =
    WAG_TOKEN_RESERVED_CLAIMS.includes(claim) ||
    isReservedJwtClaim(claim) ||
    PRINCIPAL_KIND_CLAIMS.has(claim) ||
    claim === 'email_verified';
  return isReserved ? 'a claim with another meaning' : undefined;
}
