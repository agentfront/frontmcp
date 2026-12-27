import { type AssertionGrantEntryFields, type IdJagGrantEntry } from '../../assertion-grants/assertion-grants.types';
import { idJagClaimsSayWhoseUser, idJagTokenTenantOf, signInIssuerNamed } from '../id-jag.people';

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

describe('signInIssuerNamed', () => {
  it('gives the issuer as the sign-in at the provider spells it, however it was written', () => {
    const tokenUrl = 'https://login.example.com/token/';
    const providers = [{ issuer: OWN }, { issuer: tokenUrl }, { issuer: undefined }];
    for (const written of [OWN, `${OWN}/`]) expect(signInIssuerNamed(written, providers)).toBe(OWN);
    // One without an issuer names its people with its token endpoint
    for (const written of [tokenUrl, tokenUrl.slice(0, -1)])
      expect(signInIssuerNamed(written, providers)).toBe(tokenUrl);
    expect(signInIssuerNamed(IDP, providers)).toBeUndefined();
  });

  it('knows the other issuers a provider names people with, and its own spelling first', () => {
    const other = { issuer: OWN, additionalIssuers: [`${IDP}/`] };
    for (const written of [IDP, `${IDP}/`]) expect(signInIssuerNamed(written, [other])).toBe(IDP);

    const tokenUrl = 'https://login.example.com/token/';
    const providers = [{ issuer: OWN, verifyIssuer: false }, { issuer: tokenUrl }];
    expect(signInIssuerNamed(tokenUrl, providers)).toBe(tokenUrl);
    expect(signInIssuerNamed(`${IDP}/`, providers)).toBe(IDP);
    for (const written of ['http://idp.example.com', 'idp'])
      expect(signInIssuerNamed(written, providers)).toBeUndefined();
  });
});
