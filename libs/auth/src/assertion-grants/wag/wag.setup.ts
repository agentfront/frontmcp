// The startup decisions of a server with WAG entries: its tenant setup and the binding of each static entry id.
import { resolveTenant, type TenantResolver } from '../../authorities/authorities.context';
import { WAG_PROFILE } from '../assertion-grants.constants';
import type { AssertionGrantsOptions } from '../assertion-grants.types';
import { WAG_TOKEN_RESERVED_CLAIMS, wagAccessTokenClaims } from './wag.redemption';
import type { WagEntryBinding } from './wag.store';
import type { WagGrantEntry } from './wag.types';

/**
 * The `wag` entries of `auth.assertionGrants`.
 * @experimental
 */
export function wagEntriesOf(grants: AssertionGrantsOptions | undefined): WagGrantEntry[] {
  return (grants?.issuers ?? []).filter((entry): entry is WagGrantEntry => entry.profile === WAG_PROFILE);
}

/**
 * The claim a WAG token carries its tenant in: a string `auth.tenant`, else `assertionGrants.tenantClaim`.
 * @experimental
 */
export function wagTenantClaimFor(
  grants: AssertionGrantsOptions,
  tenant: TenantResolver | undefined,
): string | undefined {
  return typeof tenant === 'string' ? tenant : grants.tenantClaim;
}

/**
 * Why the server could not read back the tenant of the WAG tokens it issues, naming the setting to change; undefined
 * when it can.
 * @experimental
 */
export function wagTenantSetupProblem(
  grants: AssertionGrantsOptions,
  tenant: TenantResolver | undefined,
  issuingServer: Readonly<Record<string, unknown>>,
): string | undefined {
  const tenanted = wagEntriesOf(grants).filter((entry) => tenantsOf(entry).length > 0);
  const first = tenanted[0];
  if (first === undefined) return undefined;
  if (tenant === undefined) {
    return `auth.assertionGrants entry '${first.id}' names a tenant, so auth.tenant must name the claim that carries it`;
  }
  const claimProblem = wagTenantClaimProblem(grants, tenant, issuingServer);
  if (claimProblem !== undefined) return claimProblem;
  const claim = wagTenantClaimFor(grants, tenant) as string;
  for (const entry of tenanted) {
    for (const value of tenantsOf(entry)) {
      if (readBackTenant(entry, claim, value, tenant, issuingServer) !== value) {
        return (
          `auth.tenant does not read the tenant of auth.assertionGrants entry '${entry.id}' back from the claim ` +
          `'${claim}' of its tokens`
        );
      }
    }
  }
  return undefined;
}

/** Why WAG tokens cannot carry a tenant in the claim `auth.tenant` names, or undefined when they can. */
export function wagTenantClaimProblem(
  grants: AssertionGrantsOptions,
  tenant: TenantResolver,
  issuingServer: Readonly<Record<string, unknown>>,
): string | undefined {
  const claim = wagTenantClaimFor(grants, tenant);
  if (claim === undefined) {
    return 'auth.tenant is a function, so auth.assertionGrants.tenantClaim must name the claim WAG tokens carry the tenant in';
  }
  if (WAG_TOKEN_RESERVED_CLAIMS.includes(claim) || Object.hasOwn(issuingServer, claim)) {
    return `WAG tokens cannot carry their tenant in '${claim}', a claim they use for another value`;
  }
  return undefined;
}

/** Whether `auth.tenant` reads `value` back from a token of `entry` that carries it in `claim`. */
export function wagTenantReadsBack(
  entry: Pick<WagGrantEntry, 'id' | 'issuer'>,
  claim: string,
  value: string,
  tenant: TenantResolver,
  issuingServer: Readonly<Record<string, unknown>>,
): boolean {
  return readBackTenant(entry, claim, value, tenant, issuingServer) === value;
}

/**
 * The values a static entry's id is bound to in the token storage: its issuer, match and tenant.
 * @experimental
 */
export function wagEntryBindingOf(entry: WagGrantEntry): WagEntryBinding {
  return {
    id: entry.id,
    issuer: entry.issuer,
    ...(entry.match !== undefined && { match: entry.match }),
    ...(entry.tenant !== undefined && { tenant: entry.tenant }),
    ...(entry.audTenants !== undefined && { audTenants: entry.audTenants }),
  };
}

/** Every tenant a WAG entry can give a token: its `tenant`, or each tenant `audTenants` maps to. */
function tenantsOf(entry: WagGrantEntry): string[] {
  if (entry.tenant !== undefined) return [entry.tenant];
  return [...new Set(Object.values(entry.audTenants ?? {}))];
}

/** The tenant `auth.tenant` reads from a sample WAG token of `entry` carrying `value` in `claim`. */
function readBackTenant(
  entry: Pick<WagGrantEntry, 'id' | 'issuer'>,
  claim: string,
  value: string,
  tenant: TenantResolver,
  issuingServer: Readonly<Record<string, unknown>>,
): string | undefined {
  const sample = wagAccessTokenClaims({
    issuer: 'https://issuer.invalid',
    audience: 'https://resource.invalid',
    entry: { id: entry.id, issuer: entry.issuer },
    grantSubject: 'startup-check',
    scopes: [],
    tenant: { claim, value },
    issuingServer,
    issuedAt: 0,
    ttlSeconds: 1,
    jti: 'startup-check',
  });
  try {
    return resolveTenant(sample, tenant);
  } catch {
    return undefined;
  }
}
