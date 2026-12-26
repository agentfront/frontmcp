import { type AssertionGrantEntryFields, type IdJagGrantEntry } from '../../assertion-grants/assertion-grants.types';
import { idJagClaimsSayWhoseUser, idJagTokenTenantOf } from '../id-jag.people';

const IDP = 'https://idp.example.com';
const OWN = 'https://own.example.com';
const entry = (fields: Partial<IdJagGrantEntry> = {}): IdJagGrantEntry => ({
  profile: 'id-jag',
  issuer: IDP,
  ...fields,
});

describe('idJagClaimsSayWhoseUser', () => {
  const claims = { sub: 'dana', gty: 'urn:ietf:params:oauth:grant-type:jwt-bearer' };

  it('holds for a token of another grant, and for one whose sub_id names the provider', () => {
    expect(idJagClaimsSayWhoseUser({ sub: 'dana' }, [entry()], undefined)).toBe(true);
    expect(
      idJagClaimsSayWhoseUser(
        { ...claims, sub_id: { format: 'iss_sub', iss: IDP, sub: 'dana' } },
        [entry()],
        undefined,
      ),
    ).toBe(true);
  });

  it("holds without a sub_id only when the people of every id-jag entry are the server's own", () => {
    expect(idJagClaimsSayWhoseUser(claims, [entry({ subjects: 'server' })], undefined)).toBe(true);
    expect(idJagClaimsSayWhoseUser(claims, [entry({ issuer: `${OWN}/` })], OWN)).toBe(true);
    expect(idJagClaimsSayWhoseUser(claims, [entry({ subjects: 'server' }), entry()], undefined)).toBe(false);
    expect(idJagClaimsSayWhoseUser(claims, [entry()], OWN)).toBe(false);
  });

  it('does not hold without an id-jag entry', () => {
    const wag: AssertionGrantEntryFields = { profile: 'wag', issuer: IDP };

    expect(idJagClaimsSayWhoseUser(claims, [wag], undefined)).toBe(false);
    expect(idJagClaimsSayWhoseUser(claims, [], undefined)).toBe(false);
  });
});

describe('idJagTokenTenantOf', () => {
  const claims = { sub: 'dana', org: 'globex' };
  const options = { tenant: 'org', ownIssuer: undefined };

  it('names the tenant the entry does not list as unlisted', () => {
    const refused = { tenant: undefined, accepted: false, unlistedTenant: 'globex' };
    expect(idJagTokenTenantOf(entry({ tenants: ['acme'] }), claims, options)).toEqual(refused);
    expect(idJagTokenTenantOf(entry(), claims, options)).toEqual(refused);
  });

  it('accepts a listed tenant, and any token without auth.tenant', () => {
    const listed = entry({ tenants: ['globex'] });
    expect(idJagTokenTenantOf(listed, claims, options)).toEqual({ tenant: 'globex', accepted: true });
    const withoutTenant = { tenant: undefined, ownIssuer: undefined };
    expect(idJagTokenTenantOf(entry(), claims, withoutTenant)).toEqual({ tenant: undefined, accepted: true });
  });

  it('accepts a token that names no tenant only without auth.tenantRequired', () => {
    const unnamed = { sub: 'dana' };
    expect(idJagTokenTenantOf(entry(), unnamed, options)).toEqual({ tenant: undefined, accepted: false });
    expect(idJagTokenTenantOf(entry(), unnamed, { ...options, tenantRequired: false }).accepted).toBe(true);
  });

  it("limits the server's own provider only by the tenants of its entry", () => {
    const own = { ...options, ownIssuer: IDP };
    expect(idJagTokenTenantOf(entry(), claims, own)).toEqual({ tenant: 'globex', accepted: true });
    expect(idJagTokenTenantOf(entry({ tenants: ['acme'] }), claims, own).unlistedTenant).toBe('globex');
  });
});
