/**
 * The sign-in policy the SDK's flows apply: which claims a sign-in adds, who names its user, which grants belong to an
 * app, which issuer the per-user stores and the keys per caller name a scope's users with, and which startup checks
 * refuse a sign-in nothing verifies or a tenant claim the token never carries.
 */
import { ISSUING_SERVER_CLAIM } from '../issuing-server.utils';
import { isOwnResource } from '../own-resource';
import {
  grantTimeClaims,
  grantTimesOfToken,
  isIssuedWithoutGrantStart,
  isReservedJwtClaim,
  isUnverifiedEmail,
  signInClaimsOf,
} from '../sign-in-claims';
import { unforwardedTenantClaim, unverifiedLocalSignIn } from '../sign-in-policy';
import { subjectFromProvider } from '../sign-in-subject';
import { SUBJECT_ID_CLAIM } from '../subject-identifier';
import { signInIssuerOf, userStoreIssuerOf } from '../user-store-issuer';

describe('signInClaimsOf', () => {
  it('keeps the custom claims of a sign-in and drops every claim the server writes itself', () => {
    const claims = {
      sub: 'u1',
      iss: 'https://as.example.com',
      [SUBJECT_ID_CLAIM]: {},
      tenant: 'acme',
      extra: undefined,
    };

    expect(signInClaimsOf({ ...claims, [ISSUING_SERVER_CLAIM]: 'desk' })).toEqual({ tenant: 'acme' });
    expect(isReservedJwtClaim('authorized_apps')).toBe(true);
    expect(isReservedJwtClaim('id_jag')).toBe(true);
    expect(isReservedJwtClaim('tenant')).toBe(false);
  });
});

describe('grantTimeClaims and grantTimesOfToken', () => {
  const startedAt = 1_700_000_000_900;
  const authTimeOf = (signedInAt: number | undefined, named?: unknown) =>
    grantTimeClaims({ startedAt, signedInAt }, named).auth_time;

  it('names the sign-in in whole seconds, or the time a sign-in gave when it is not later', () => {
    expect(authTimeOf(startedAt)).toBe(1_700_000_000);
    expect(authTimeOf(startedAt, 1_600_000_000)).toBe(1_600_000_000);
    expect(authTimeOf(startedAt, 1_800_000_000)).toBe(1_700_000_000);
    expect(authTimeOf(startedAt, 'yesterday')).toBe(1_700_000_000);
    expect(authTimeOf(1_650_000_000_000, 1_660_000_000)).toBe(1_650_000_000);
  });

  it('names no sign-in of an unknown time, except by the time the sign-in gave', () => {
    expect(authTimeOf(undefined)).toBeUndefined();
    expect(authTimeOf(undefined, 1_600_000_000)).toBe(1_600_000_000);
    expect(authTimeOf(undefined, 1_800_000_000)).toBeUndefined();
  });

  it('reads the times of a grant from its token, whose claims for them are not custom claims', () => {
    const claims = { iat: 1_700_000_500, tenant: 'acme' };
    const named = { ...claims, ...grantTimeClaims({ startedAt }, 1_600_000_000) };

    expect(grantTimesOfToken(named)).toEqual({ startedAt: 1_700_000_000_000, signedInAt: 1_600_000_000_000 });
    expect(grantTimesOfToken({ ...claims, ...grantTimeClaims({ startedAt }) })).toEqual({
      startedAt: 1_700_000_000_000,
    });
    expect(signInClaimsOf(named)).toEqual({ tenant: 'acme' });
    expect(isReservedJwtClaim('frontmcp_grant_start')).toBe(true);
  });

  it('counts a token that names no start, or a later one, from when it was issued', () => {
    const issued = { startedAt: 1_700_000_500_000 };

    expect(grantTimesOfToken({ iat: 1_700_000_500, auth_time: '1700000000' })).toEqual(issued);
    expect(grantTimesOfToken({ iat: 1_700_000_500, frontmcp_grant_start: 1_800_000_000 })).toEqual(issued);
    expect(grantTimesOfToken({})).toBeUndefined();
  });

  it('tells a token this server issued without the start of a grant from any other', () => {
    const issuedHere = { frontmcp_server: 'desk', iat: 1_700_000_500 };

    expect(isIssuedWithoutGrantStart(issuedHere)).toBe(true);
    expect(isIssuedWithoutGrantStart({ ...issuedHere, frontmcp_grant_start: '1700000000' })).toBe(true);
    expect(isIssuedWithoutGrantStart({ ...issuedHere, ...grantTimeClaims({ startedAt }) })).toBe(false);
    expect(isIssuedWithoutGrantStart({ iat: 1_700_000_500 })).toBe(false);
  });
});

describe('subjectFromProvider', () => {
  const providerNames = { federatedAuth: { subjectFrom: 'provider' } };

  it('names the user from the provider by default, with no verifier and no expanding grant', () => {
    expect(subjectFromProvider({})).toBe(true);
    expect(subjectFromProvider(providerNames)).toBe(true);
    expect(subjectFromProvider(providerNames, true)).toBe(false);
    expect(subjectFromProvider({ authenticate: () => undefined })).toBe(false);
  });

  it("names the user by the typed email with subjectFrom 'email'", () => {
    expect(subjectFromProvider({ federatedAuth: { subjectFrom: 'email' } })).toBe(false);
  });
});

describe('isOwnResource', () => {
  it("accepts a grant without a resource or for the app's own path on any host", () => {
    expect(isOwnResource(undefined, 'https://a.example.com/desk')).toBe(true);
    expect(isOwnResource('http://localhost:3000/desk/', 'https://a.example.com/desk')).toBe(true);
    expect(isOwnResource('https://a.example.com/payroll', 'https://a.example.com/desk')).toBe(false);
  });
});

describe('userStoreIssuerOf', () => {
  const transparent = { mode: 'transparent', provider: 'https://idp.example.com/' } as never;
  const local = { mode: 'local' } as never;
  const publicMode = { mode: 'public' } as never;

  it("names a scope's users by the issuer of its sign-in while the server signs users in one way", () => {
    const layout = { auth: local, scopes: new Map([['desk', undefined]]) };

    expect(userStoreIssuerOf(layout, 'desk', 'https://gateway.example.com/')).toBe('https://gateway.example.com');
    expect(userStoreIssuerOf({ auth: transparent, scopes: new Map() }, 'root', 'ignored')).toBe(
      'https://idp.example.com',
    );
  });

  it("names a scope's users by its own sign-in when the server's scopes sign in more than one way", () => {
    const layout = {
      auth: local,
      scopes: new Map([
        ['desk', transparent],
        ['payroll', local],
        ['root', undefined],
      ]),
    };

    expect(userStoreIssuerOf(layout, 'desk', 'ignored')).toBe('https://idp.example.com');
    expect(userStoreIssuerOf(layout, 'payroll', 'https://payroll.example.com/')).toBe('https://payroll.example.com');
    expect(userStoreIssuerOf(layout, 'root', 'https://gateway.example.com')).toBe('https://gateway.example.com');
  });

  it('keeps the issuer of the sign-in that remains when another is removed', () => {
    const both = {
      auth: local,
      scopes: new Map([
        ['desk', transparent],
        ['root', undefined],
      ]),
    };
    const deskOnly = { auth: local, scopes: new Map([['desk', transparent]]) };
    const rootOnly = { auth: local, scopes: new Map([['root', undefined]]) };

    expect(userStoreIssuerOf(deskOnly, 'desk', 'ignored')).toBe(userStoreIssuerOf(both, 'desk', 'ignored'));
    expect(userStoreIssuerOf(rootOnly, 'root', 'https://gateway.example.com')).toBe(
      userStoreIssuerOf(both, 'root', 'https://gateway.example.com'),
    );
  });

  it('keeps the bare subject where no one signs in', () => {
    expect(userStoreIssuerOf(undefined, 'desk', 'https://gateway.example.com')).toBeUndefined();
    expect(userStoreIssuerOf({ scopes: new Map() }, 'root', 'https://gateway.example.com')).toBeUndefined();
    expect(
      userStoreIssuerOf({ auth: publicMode, scopes: new Map() }, 'root', 'https://gateway.example.com'),
    ).toBeUndefined();
  });
});

describe('signInIssuerOf', () => {
  const idp = { mode: 'transparent', provider: 'https://idp.example.com/' } as never;
  const sameIdp = { mode: 'transparent', provider: 'https://idp.example.com' } as never;
  const local = { mode: 'local' } as never;
  const publicMode = { mode: 'public' } as never;
  const staticKeys = { mode: 'static', keys: [] } as never;
  const DESK = 'https://desk.example.com/';
  const scopesOf = (scopes: Record<string, never | undefined>) => new Map(Object.entries(scopes));

  it('names the issuer of each scope when the scopes sign users in in more than one way', () => {
    const layout = { auth: local, scopes: scopesOf({ desk: local, payroll: idp, notes: undefined }) };

    expect({
      desk: signInIssuerOf(layout, 'desk', DESK),
      payroll: signInIssuerOf(layout, 'payroll', 'ignored'),
      notes: signInIssuerOf(layout, 'notes', 'https://gateway.example.com'),
    }).toEqual({
      desk: 'https://desk.example.com',
      payroll: 'https://idp.example.com',
      notes: 'https://gateway.example.com',
    });
  });

  it.each([
    ['one scope', { scopes: scopesOf({ desk: local }) }],
    ["scopes that share the server's auth", { auth: local, scopes: scopesOf({ desk: undefined, notes: undefined }) }],
    ['transparent scopes of one provider', { scopes: scopesOf({ desk: idp, notes: idp }) }],
    ['one provider spelled with a slash at the end and without', { scopes: scopesOf({ desk: idp, notes: sameIdp }) }],
    ['public scopes beside one sign-in', { auth: publicMode, scopes: scopesOf({ desk: local, notes: undefined }) }],
    ['static keys beside one sign-in', { scopes: scopesOf({ desk: local, notes: staticKeys }) }],
    ['scopes without auth beside one sign-in', { scopes: scopesOf({ desk: local, notes: undefined }) }],
  ])('names none for %s', (_label, layout) => {
    expect(signInIssuerOf(layout, 'desk', DESK)).toBeUndefined();
  });

  it("tells the server's own scope, which no id names, from an app with any id", () => {
    const layout = { auth: local, scopes: new Map([...scopesOf({ root: idp }), [undefined, undefined]]) };

    expect(signInIssuerOf(layout, 'root', 'ignored')).toBe('https://idp.example.com');
    expect(signInIssuerOf(layout, undefined, 'https://gateway.example.com')).toBe('https://gateway.example.com');
  });

  it('names none for a scope that signs no one in, nor without a layout', () => {
    const layout = { auth: publicMode, scopes: scopesOf({ desk: local, payroll: idp, notes: undefined }) };

    expect(signInIssuerOf(layout, 'desk', DESK)).toBe('https://desk.example.com');
    expect(signInIssuerOf(layout, 'notes', DESK)).toBeUndefined();
    expect(signInIssuerOf(undefined, 'desk', DESK)).toBeUndefined();
  });
});

describe('unverifiedLocalSignIn', () => {
  const provider = { id: 'github' };

  it('names no reason when a verifier runs, or login.unverified accepts the typed email', () => {
    expect(unverifiedLocalSignIn({ authenticate: () => ({ ok: true }) })).toBeUndefined();
    expect(unverifiedLocalSignIn({ login: { unverified: true } })).toBeUndefined();
    expect(
      unverifiedLocalSignIn({
        login: { unverified: true },
        providers: [provider],
        federatedAuth: { subjectFrom: 'email' },
      }),
    ).toBeUndefined();
  });

  it('names no providers when nothing verifies the sign-in', () => {
    expect(unverifiedLocalSignIn({})).toBe('no-providers');
    expect(unverifiedLocalSignIn({ providers: [] })).toBe('no-providers');
    expect(unverifiedLocalSignIn({ login: { unverified: false } })).toBe('no-providers');
  });

  it("names subjectFrom: 'email' with providers, and no reason when the provider account names the user", () => {
    expect(unverifiedLocalSignIn({ providers: [provider], federatedAuth: { subjectFrom: 'email' } })).toBe(
      'subject-from-email',
    );
    expect(unverifiedLocalSignIn({ providers: [provider] })).toBeUndefined();
    expect(
      unverifiedLocalSignIn({ providers: [provider], federatedAuth: { subjectFrom: 'provider' } }),
    ).toBeUndefined();
  });
});

describe('unforwardedTenantClaim', () => {
  it('names the tenant claim forwardClaims leaves out, refusing unless tenantRequired is false', () => {
    expect(unforwardedTenantClaim({ tenant: 'org_id', providerConfig: { forwardClaims: ['email'] } })).toEqual({
      claim: 'org_id',
      refuse: true,
    });
    expect(unforwardedTenantClaim({ tenant: 'org_id', tenantRequired: true })).toEqual({
      claim: 'org_id',
      refuse: true,
    });
    expect(unforwardedTenantClaim({ tenant: 'org_id', tenantRequired: false })).toEqual({
      claim: 'org_id',
      refuse: false,
    });
  });

  it('names none when the claim or its parent is forwarded, by list or by map', () => {
    expect(unforwardedTenantClaim({ tenant: 'org_id', providerConfig: { forwardClaims: ['org_id'] } })).toBeUndefined();
    expect(unforwardedTenantClaim({ tenant: 'org.id', providerConfig: { forwardClaims: ['org'] } })).toBeUndefined();
    expect(
      unforwardedTenantClaim({ tenant: 'org_id', providerConfig: { forwardClaims: { tenant: 'org_id' } } }),
    ).toBeUndefined();
  });

  it('names none for a claim the server writes itself, a resolver function, or no tenant', () => {
    expect(unforwardedTenantClaim({ tenant: 'sub' })).toBeUndefined();
    expect(
      unforwardedTenantClaim({ tenant: (claims: Record<string, unknown>) => String(claims['org']) }),
    ).toBeUndefined();
    expect(unforwardedTenantClaim({})).toBeUndefined();
  });

  it('does not take a forwarded claim that only shares a prefix', () => {
    expect(unforwardedTenantClaim({ tenant: 'organization', providerConfig: { forwardClaims: ['org'] } })).toEqual({
      claim: 'organization',
      refuse: true,
    });
  });
});

describe('isUnverifiedEmail', () => {
  it('is false only when the claims say true, as a boolean or as text', () => {
    expect([true, 'true'].map((email_verified) => isUnverifiedEmail({ email_verified }))).toEqual([false, false]);
    const others = [false, 'false', undefined, null, 1, 'yes'];
    expect(others.map((email_verified) => isUnverifiedEmail({ email_verified }))).toEqual(others.map(() => true));
  });

  it('goes by `verifiesEmail` only where the provider says nothing', () => {
    const vouching = { verifiesEmail: true };
    expect(isUnverifiedEmail({}, vouching)).toBe(false);
    expect(isUnverifiedEmail({}, { verifiesEmail: false })).toBe(true);
    for (const email_verified of [false, 'false', null, 'no', 0]) {
      expect(isUnverifiedEmail({ email_verified }, vouching)).toBe(true);
    }
    expect(isUnverifiedEmail(undefined)).toBe(true);
  });
});
