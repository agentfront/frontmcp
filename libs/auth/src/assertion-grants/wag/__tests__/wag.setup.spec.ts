import type { AssertionGrantsOptions } from '../../assertion-grants.types';
import {
  wagEntriesOf,
  wagEntryBindingOf,
  wagTenantClaimFor,
  wagTenantClaimProblem,
  wagTenantSetupProblem,
} from '../wag.setup';
import type { WagGrantEntry } from '../wag.types';

const WIP = 'https://wip.example.com';

function wagEntry(fields: Partial<WagGrantEntry> = {}): WagGrantEntry {
  return { profile: 'wag', id: 'acme', issuer: WIP, jwks: { keys: [] }, ...fields } as WagGrantEntry;
}

function grantsWith(...issuers: WagGrantEntry[]): AssertionGrantsOptions {
  return { issuers } as AssertionGrantsOptions;
}

describe('wagEntriesOf', () => {
  it('keeps only the wag entries', () => {
    const idJag = { profile: 'id-jag', id: 'idp', issuer: 'https://idp.example.com' };
    const grants = { issuers: [idJag, wagEntry()] } as unknown as AssertionGrantsOptions;
    expect(wagEntriesOf(grants).map((entry) => entry.id)).toEqual(['acme']);
    expect(wagEntriesOf(undefined)).toEqual([]);
  });
});

describe('wagTenantClaimFor', () => {
  it('takes a string auth.tenant, else assertionGrants.tenantClaim', () => {
    const grants = { ...grantsWith(), tenantClaim: 'org' };
    expect(wagTenantClaimFor(grants, 'tenant_id')).toBe('tenant_id');
    expect(wagTenantClaimFor(grants, () => 'x')).toBe('org');
    expect(wagTenantClaimFor(grantsWith(), undefined)).toBeUndefined();
  });
});

describe('wagTenantSetupProblem', () => {
  it('accepts entries without a tenant whatever auth.tenant is', () => {
    expect(wagTenantSetupProblem(grantsWith(wagEntry()), undefined, {})).toBeUndefined();
  });

  it('accepts a string auth.tenant that reads the tenant back', () => {
    expect(wagTenantSetupProblem(grantsWith(wagEntry({ tenant: 'acme' })), 'org_id', {})).toBeUndefined();
  });

  it('asks for auth.tenant when an entry names a tenant', () => {
    expect(wagTenantSetupProblem(grantsWith(wagEntry({ tenant: 'acme' })), undefined, {})).toMatch(
      /entry 'acme' names a tenant, so auth.tenant must name the claim/,
    );
  });

  it('asks for tenantClaim when auth.tenant is a function', () => {
    expect(wagTenantSetupProblem(grantsWith(wagEntry({ tenant: 'acme' })), () => 'acme', {})).toMatch(/tenantClaim/);
  });

  it('refuses a claim with another meaning', () => {
    for (const claim of ['sub', 'permissions', 'scopes', 'scp', 'idtyp', 'email_verified', 'frontmcp_server']) {
      expect(wagTenantSetupProblem(grantsWith(wagEntry({ tenant: 'acme' })), claim, {})).toMatch(/cannot carry/);
    }
  });

  it('refuses a claim that roles, permissions or the user are read from, for an entry and for the registry', () => {
    const grants = grantsWith(wagEntry({ tenant: 'acme' }));
    for (const right of ['roles', 'permissions', 'userId']) {
      const problem = `cannot carry their tenant in 'org_id', the claim authorities.claimsMapping.${right} reads`;
      expect(wagTenantSetupProblem(grants, 'org_id', {}, { [right]: 'org_id' })).toContain(problem);
      expect(wagTenantClaimProblem(grantsWith(), 'org_id', { [right]: 'org_id' })).toContain(problem);
    }
    const byFunction = { ...grants, tenantClaim: 'org' };
    const readsOrg = (claims: Readonly<Record<string, unknown>>) => claims['org'] as string;
    expect(wagTenantSetupProblem(byFunction, readsOrg, {}, { roles: 'org' })).toContain('claimsMapping.roles');

    const others = { tenantId: 'org_id', roles: 'groups' };
    expect(wagTenantSetupProblem(grants, 'org_id', {}, others)).toBeUndefined();
    expect(wagTenantClaimProblem(grantsWith(), 'org_id', others)).toBeUndefined();
    expect(wagTenantSetupProblem(grantsWith(wagEntry()), 'org_id', {}, { roles: 'org_id' })).toBeUndefined();
  });

  it('refuses an auth.tenant that does not read each tenant back, audTenants included', () => {
    const grants = { ...grantsWith(wagEntry({ audTenants: { a: 'one', b: 'two' } })), tenantClaim: 'org' };
    const readsOne = (claims: Readonly<Record<string, unknown>>) => (claims['org'] === 'one' ? 'one' : undefined);
    expect(wagTenantSetupProblem(grants, readsOne, {})).toMatch(/does not read the tenant of .* entry 'acme'/);
    const readsAny = (claims: Readonly<Record<string, unknown>>) => claims['org'] as string;
    expect(wagTenantSetupProblem(grants, readsAny, {})).toBeUndefined();
  });

  it('treats a resolver that throws as one that does not read the tenant back', () => {
    const grants = { ...grantsWith(wagEntry({ tenant: 'acme' })), tenantClaim: 'org' };
    const throws = () => {
      throw new Error('broken resolver');
    };
    expect(wagTenantSetupProblem(grants, throws, {})).toMatch(/does not read the tenant/);
  });
});

describe('wagEntryBindingOf', () => {
  it('binds an entry id to its issuer, and its match and tenant when set', () => {
    expect(wagEntryBindingOf(wagEntry())).toEqual({ id: 'acme', issuer: WIP });
    const match = { claim: 'team', value: 'a' };
    expect(wagEntryBindingOf(wagEntry({ match, tenant: 'acme', scopes: ['a'] }))).toEqual({
      id: 'acme',
      issuer: WIP,
      match,
      tenant: 'acme',
    });
    expect(wagEntryBindingOf(wagEntry({ audTenants: { a: 'one' } }))).toEqual({
      id: 'acme',
      issuer: WIP,
      audTenants: { a: 'one' },
    });
  });
});
