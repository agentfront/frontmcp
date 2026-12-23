/**
 * The sign-in policy the SDK's flows apply: which claims a sign-in adds, who names its user, which grants belong to an
 * app, which issuer the per-user stores keep a scope's users under, and which startup checks refuse a sign-in nothing
 * verifies or a tenant claim the token never carries.
 */
import { ISSUING_SERVER_CLAIM } from '../issuing-server.utils';
import { isOwnResource } from '../own-resource';
import { grantTimeClaims, grantTimesOfToken, isReservedJwtClaim, signInClaimsOf } from '../sign-in-claims';
import { unforwardedTenantClaim, unverifiedLocalSignIn } from '../sign-in-policy';
import { subjectFromProvider } from '../sign-in-subject';
import { SUBJECT_ID_CLAIM } from '../subject-identifier';
import { userStoreIssuerOf } from '../user-store-issuer';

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
