import { normalizeIssuer } from '../jwks/jwks.utils';

/**
 * The tenants an issuer may place its users in, for the issuers that are not the server's own: a list per issuer, or a
 * function that answers `true` for a tenant the issuer may name. The function gets the issuer without a trailing slash.
 */
export type IssuerTenants = Record<string, string[]> | ((issuer: string, tenant: string) => boolean);

/** What the server logs, with the issuer and the tenant, for a tenant {@link mayIssuerNameTenant} answers false for. */
export const UNLISTED_TENANT_MESSAGE =
  'the token names a tenant that auth.issuerTenants does not list for the issuer of its user';

/**
 * Whether `issuer`, which is not the server's own, may place a user in `tenant`: when `auth.issuerTenants` names the
 * tenant for it. Without that option, every issuer may.
 */
export function mayIssuerNameTenant(options: object | undefined, issuer: string, tenant: string): boolean {
  const { issuerTenants } = (options ?? {}) as { issuerTenants?: IssuerTenants };
  if (issuerTenants === undefined) return true;
  const named = normalizeIssuer(issuer);
  if (typeof issuerTenants === 'function') return issuerTenants(named, tenant) === true;
  return Object.entries(issuerTenants).some(
    ([listed, tenants]) => normalizeIssuer(listed) === named && tenants.includes(tenant),
  );
}
