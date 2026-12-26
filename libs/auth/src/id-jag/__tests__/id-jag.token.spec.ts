import type { AssertionGrantsOptions, IdJagGrantEntry } from '../../assertion-grants/assertion-grants.types';
import { IdJagLiveEntries } from '../id-jag.entries';
import { idJagAccessTokenClaims, idJagEntryKeys, idJagEntryOf, idJagTenantSetupProblem } from '../id-jag.token';

const IDP = 'https://acme.idp.example';
const KEY_A = { kty: 'EC', crv: 'P-256', x: 'a', y: 'a', kid: 'a' };
const KEY_B = { kty: 'EC', crv: 'P-256', x: 'b', y: 'b', kid: 'b' };

const entry = (fields: Partial<IdJagGrantEntry> = {}): IdJagGrantEntry => ({
  profile: 'id-jag',
  issuer: IDP,
  jwks: { keys: [KEY_A, KEY_B] },
  tenants: ['acme', 'globex'],
  ...fields,
});

const SECRET = new TextEncoder().encode('s'.repeat(32));
const entryKey = idJagEntryKeys(SECRET);

/** The claims of a token issued under `issuedUnder`. */
const tokenOf = (issuedUnder: IdJagGrantEntry) =>
  idJagAccessTokenClaims({
    entry: issuedUnder,
    entryKey: entryKey(issuedUnder),
    subject: 'U1',
    clientId: 'agent',
    scopes: [],
    asserted: {},
  });

describe('IdJagLiveEntries', () => {
  it.each<[string, Partial<IdJagGrantEntry>]>([
    ['another id', { id: 'acme-idp' }],
    ['another token lifetime', { accessTokenTtlSeconds: 60 }],
    ['another limit of the ID-JAG lifetime', { maxAssertionLifetimeSeconds: 60 }],
    ['its keys and tenants in another order', { jwks: { keys: [KEY_B, KEY_A] }, tenants: ['globex', 'acme'] }],
    ['a default written out', { subjects: 'provider', subjectPrefix: '' }],
  ])('keeps a token of an entry that only got %s', (_case, fields) => {
    expect(new IdJagLiveEntries([entry(fields)], entryKey).isLive(tokenOf(entry()))).toBe(true);
  });

  it.each<[string, Partial<IdJagGrantEntry>]>([
    ['other keys', { jwks: { keys: [KEY_A] } }],
    ['another prefix', { subjectPrefix: 'acme:' }],
    ['other tenants', { tenants: ['acme'] }],
    ['other people', { subjects: 'server' }],
    ['another organization', { organization: 'acme' }],
    ['other apps', { apps: ['crm'] }],
    ['public clients', { allowPublicClients: true }],
  ])('ends a token of an entry that got %s, and still knows its issuer', (_case, fields) => {
    const entries = new IdJagLiveEntries([entry(fields)], entryKey);
    expect(entries.isLive(tokenOf(entry()))).toBe(false);
    expect(entries.hasIssuer(IDP)).toBe(true);
  });

  it('ends a token whose issuer has no id-jag entry any more, and one that names no entry', () => {
    const others = [entry({ issuer: 'https://other.idp.example' }), { ...entry(), profile: 'wag' }];
    const entries = new IdJagLiveEntries(others, entryKey);
    expect(entries.isLive(tokenOf(entry()))).toBe(false);
    expect(entries.hasIssuer(IDP)).toBe(false);

    const unnamed = { ...tokenOf(entry()), id_jag: undefined };
    expect(new IdJagLiveEntries([entry()], entryKey).isLive(unnamed)).toBe(false);
  });

  it('goes by the entry a token names, whatever grant it says it is from', () => {
    const entries = new IdJagLiveEntries([entry()], entryKey);
    expect(entries.isLive({ ...tokenOf(entry()), gty: undefined })).toBe(true);
    expect(entries.isLive({ ...tokenOf(entry({ apps: ['crm'] })), gty: undefined })).toBe(false);
  });
});

describe('idJagEntryKeys', () => {
  it('names an entry alike on every instance, and otherwise under another secret', () => {
    expect(idJagEntryKeys(SECRET)(entry())).toBe(entryKey(entry()));
    expect(idJagEntryKeys(new TextEncoder().encode('t'.repeat(32)))(entry())).not.toBe(entryKey(entry()));
  });
});

describe('idJagEntryOf', () => {
  it('reads the entry only from a token that names it in full', () => {
    const named = tokenOf(entry());
    expect(idJagEntryOf(named)).toEqual({ issuer: IDP, entry: entryKey(entry()) });
    for (const claims of [
      { ...named, id_jag: undefined },
      { ...named, id_jag: 'x' },
      { ...named, id_jag: null },
      { ...named, id_jag: { iss: IDP } },
      { ...named, id_jag: { iss: IDP, entry: 7 } },
    ]) {
      expect(idJagEntryOf(claims)).toBeUndefined();
    }
  });
});

describe('idJagTenantSetupProblem', () => {
  const grants = (fields: Partial<IdJagGrantEntry>, rest: Partial<AssertionGrantsOptions> = {}) => ({
    issuers: [entry({ tenants: undefined, ...fields })],
    ...rest,
  });
  const NAMED = { frontmcp_server: 'chat' };

  it('finds none for entries that choose no tenant, whatever auth.tenant is', () => {
    expect(idJagTenantSetupProblem(grants({}), undefined, NAMED)).toBeUndefined();
    expect(idJagTenantSetupProblem(grants({ tenants: ['acme'] }), undefined, NAMED)).toBeUndefined();
  });

  it('finds none for tenants the provider names and a function reads from any claim', () => {
    const byMail = (claims: Readonly<Record<string, unknown>>) => String(claims['email']).split('@')[1];
    expect(idJagTenantSetupProblem(grants({ tenants: ['acme.example'] }), byMail, NAMED)).toBeUndefined();
    const withClaim = grants({ tenants: ['acme.example'] }, { tenantClaim: 'org' });
    expect(idJagTenantSetupProblem(withClaim, byMail, NAMED)).toBeUndefined();
    expect(idJagTenantSetupProblem(grants({ tenants: ['acme'] }), 'org_id', NAMED)).toBeUndefined();
  });

  it('finds none when auth.tenant reads the tenant back', () => {
    expect(idJagTenantSetupProblem(grants({ tenant: 'acme' }), 'tenant', NAMED)).toBeUndefined();
    expect(idJagTenantSetupProblem(grants({ audTenants: { w: 'acme' } }), 'org_id', NAMED)).toBeUndefined();
    const byFunction = grants({ tenant: 'acme' }, { tenantClaim: 'org' });
    expect(idJagTenantSetupProblem(byFunction, (claims) => claims['org'] as string, NAMED)).toBeUndefined();
  });

  it.each<[string, AssertionGrantsOptions, Parameters<typeof idJagTenantSetupProblem>[1], string]>([
    ['no auth.tenant', grants({ tenant: 'acme' }), undefined, 'auth.tenant must name the claim'],
    ['a function and no tenantClaim', grants({ tenant: 'acme' }), () => 'acme', 'tenantClaim must name the claim'],
    ['a claim tokens use', grants({ tenant: 'acme' }), 'client_id', "'client_id', a claim with another meaning"],
    ['the claim of the entry', grants({ tenant: 'acme' }), 'id_jag', "'id_jag', a claim with another meaning"],
    ['a claim tokens use, for tenants the provider names', grants({ tenants: ['acme'] }), 'email', "'email', a claim"],
    [
      'a tenantClaim tokens use, for tenants the provider names',
      grants({ tenants: ['acme'] }, { tenantClaim: 'email' }),
      () => 'acme',
      "'email', a claim",
    ],
    ['the claim of the server', grants({ tenant: 'acme' }), 'frontmcp_server', "'frontmcp_server', a claim with"],
    [
      'a function that reads another tenant',
      grants({ audTenants: { a: 'acme', b: 'globex' } }, { tenantClaim: 'org' }),
      () => 'acme',
      'does not read the tenant',
    ],
  ])('names the setting to change for %s', (_case, options, tenant, problem) => {
    expect(idJagTenantSetupProblem(options, tenant, NAMED)).toContain(problem);
  });

  it.each(['scope', 'scp', 'scopes', 'roles', 'permissions', 'idtyp', 'appid', 'email_verified', 'sub_id'])(
    'keeps a tenant out of `%s`, whoever names the tenant',
    (claim) => {
      const problem = `cannot carry their tenant in '${claim}'`;
      expect(idJagTenantSetupProblem(grants({ tenant: 'acme' }), claim, NAMED)).toContain(problem);
      expect(idJagTenantSetupProblem(grants({ tenants: ['acme'] }), claim, NAMED)).toContain(problem);
    },
  );

  it('keeps a tenant out of a claim that roles, permissions or the user are read from', () => {
    const chosen = grants({ tenant: 'acme' });
    expect(idJagTenantSetupProblem(chosen, 'org', NAMED, { roles: 'org' })).toContain('claimsMapping.roles reads');
    expect(idJagTenantSetupProblem(chosen, 'org', NAMED, { permissions: 'org' })).toContain(
      'claimsMapping.permissions',
    );
    expect(idJagTenantSetupProblem(chosen, 'org', NAMED, { userId: 'org' })).toContain('claimsMapping.userId');
    expect(idJagTenantSetupProblem(chosen, 'org', NAMED, { tenantId: 'org', roles: 'groups' })).toBeUndefined();

    // Without a setting that names the claim, a tenant the provider names is in `tenant`
    const named = grants({ tenants: ['acme'] });
    for (const tenant of [undefined, () => 'acme']) {
      expect(idJagTenantSetupProblem(named, tenant, NAMED, { roles: 'tenant' })).toContain("in 'tenant'");
      expect(idJagTenantSetupProblem(named, tenant, NAMED, { roles: 'groups' })).toBeUndefined();
    }
    expect(idJagTenantSetupProblem(grants({}), undefined, NAMED, { roles: 'tenant' })).toBeUndefined();
  });
});
