/**
 * The sign-in policy the SDK's flows apply: which claims a sign-in adds, who names its user, which grants belong to an
 * app, and which issuer the per-user stores keep a scope's users under.
 */
import { ISSUING_SERVER_CLAIM } from '../issuing-server.utils';
import { isOwnResource } from '../own-resource';
import { isReservedJwtClaim, signInClaimsOf } from '../sign-in-claims';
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
