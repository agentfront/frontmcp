// Which tenants an entry says its tokens may carry, in one place for the startup checks and the checks on each request.
import type { AssertionGrantEntryFields } from './assertion-grants.types';

/** The fields of an entry that name tenants. */
export type AssertionGrantTenantFields = Pick<AssertionGrantEntryFields, 'tenant' | 'audTenants' | 'tenants'>;

/** The tenants an entry names: its `tenant`, those `audTenants` maps to and its `tenants`; undefined for none set. */
export function assertionGrantTenantsOf(entry: AssertionGrantTenantFields): string[] | undefined {
  const { tenant, audTenants, tenants } = entry;
  if (tenant === undefined && audTenants === undefined && tenants === undefined) return undefined;
  return [
    ...new Set([...(tenant === undefined ? [] : [tenant]), ...Object.values(audTenants ?? {}), ...(tenants ?? [])]),
  ];
}
