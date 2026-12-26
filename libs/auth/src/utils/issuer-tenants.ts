import { assertionGrantTenantsOf, type AssertionGrantTenantFields } from '../assertion-grants/assertion-grants.tenants';
import { normalizeIssuer } from '../jwks/jwks.utils';

/**
 * The tenants an issuer may place its users in, for the issuers that are not the server's own: a list per issuer, or a
 * function that answers `true` for a tenant the issuer may name. The function gets the issuer without a trailing slash.
 */
export type IssuerTenants = Record<string, string[]> | ((issuer: string, tenant: string) => boolean);

/** The auth options that say which tenants another issuer may name. */
export interface IssuerTenantOptions {
  issuerTenants?: IssuerTenants;
  assertionGrants?: { issuers?: ReadonlyArray<{ profile: string; issuer: string } & AssertionGrantTenantFields> };
}

/** What the server logs, with the issuer and the tenant, for a tenant {@link mayIssuerNameTenant} answers false for. */
export const UNLISTED_TENANT_MESSAGE =
  'the token names a tenant that auth.issuerTenants does not list for the issuer of its user';

/**
 * Whether `issuer`, which is not the server's own, may place a user in `tenant`: when `auth.issuerTenants` or its
 * `id-jag` entry names the tenant.
 */
export function mayIssuerNameTenant(options: object | undefined, issuer: string, tenant: string): boolean {
  const { issuerTenants, assertionGrants } = (options ?? {}) as IssuerTenantOptions;
  const named = normalizeIssuer(issuer);
  const isIssuer = (listed: string) => normalizeIssuer(listed) === named;
  const allowed =
    typeof issuerTenants === 'function'
      ? issuerTenants(named, tenant) === true
      : Object.entries(issuerTenants ?? {}).some(([listed, tenants]) => isIssuer(listed) && tenants.includes(tenant));
  if (allowed) return true;
  return (assertionGrants?.issuers ?? []).some(
    (entry) =>
      entry.profile === 'id-jag' && isIssuer(entry.issuer) && assertionGrantTenantsOf(entry)?.includes(tenant) === true,
  );
}
