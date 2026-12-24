import { type AssertionGrantEntryFields, type IdJagGrantEntry } from '../../assertion-grants/assertion-grants.types';
import { idJagClaimsSayWhoseUser, unlistedIdJagTenantOf } from '../id-jag.people';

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

describe('unlistedIdJagTenantOf', () => {
  const claims = { sub: 'dana', org: 'globex' };
  const tenant = 'org';

  it('is the tenant the entry does not list', () => {
    expect(unlistedIdJagTenantOf(entry({ tenants: ['acme'] }), claims, { tenant, ownIssuer: undefined })).toBe(
      'globex',
    );
    expect(unlistedIdJagTenantOf(entry(), claims, { tenant, ownIssuer: undefined })).toBe('globex');
  });

  it('is undefined for a listed tenant, for a token that names none, and without auth.tenant', () => {
    const listed = entry({ tenants: ['globex'] });

    expect(unlistedIdJagTenantOf(listed, claims, { tenant, ownIssuer: undefined })).toBeUndefined();
    expect(unlistedIdJagTenantOf(entry(), { sub: 'dana' }, { tenant, ownIssuer: undefined })).toBeUndefined();
    expect(unlistedIdJagTenantOf(entry(), claims, { tenant: undefined, ownIssuer: undefined })).toBeUndefined();
  });

  it("limits the server's own provider only by the tenants of its entry", () => {
    expect(unlistedIdJagTenantOf(entry(), claims, { tenant, ownIssuer: IDP })).toBeUndefined();
    expect(unlistedIdJagTenantOf(entry({ tenants: ['acme'] }), claims, { tenant, ownIssuer: IDP })).toBe('globex');
  });
});
