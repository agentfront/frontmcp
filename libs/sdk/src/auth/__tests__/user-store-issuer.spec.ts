import 'reflect-metadata';

import { App, ScopeKind } from '../../common';
import { resolveRequestSub } from '../credentials/credentials.providers';
import { signedInOwnerOf } from '../flows/signin-binding.utils';
import { layoutScopeOf, userStoreIssuerOf } from '../user-store-issuer';

const local = (name: string) => ({ mode: 'local' as const, local: { issuer: `https://${name}.example.com` } });
const transparent = (provider: string) => ({ mode: 'transparent' as const, provider, expectedAudience: 'x' });

function app(id: string, auth?: unknown, standalone?: boolean) {
  @App({ id, name: id, ...(auth ? { auth } : {}), ...(standalone !== undefined ? { standalone } : {}) } as never)
  class OneApp {}
  return OneApp;
}

describe('userStoreIssuerOf', () => {
  it('names the issuer of the sign-in on a server with one auth', () => {
    const server = { auth: local('gateway'), apps: [app('desk', undefined, false), app('payroll')] };

    expect(userStoreIssuerOf(server, 'root', 'https://gateway.example.com/')).toBe('https://gateway.example.com');
    expect(userStoreIssuerOf({ auth: transparent('https://idp.example.com/'), apps: [] }, 'root', 'ignored')).toBe(
      'https://idp.example.com',
    );
  });

  it('names the root issuer for an app with its own auth that is part of the root scope', () => {
    const server = { auth: local('gateway'), apps: [app('desk', local('desk'), false)] };

    expect(userStoreIssuerOf(server, 'root', 'https://gateway.example.com')).toBe('https://gateway.example.com');
  });

  it("names each split app's own issuer when every split app shares one auth of the server", () => {
    const server = { auth: local('gateway'), apps: [app('desk'), app('payroll')], splitByApp: true };

    expect(userStoreIssuerOf(server, 'desk', 'http://localhost:3000/desk')).toBe('http://localhost:3000/desk');
  });

  it('names the issuer of each split app, with its own auth or the server auth', () => {
    const server = {
      auth: local('gateway'),
      apps: [app('desk', local('desk')), app('payroll', local('payroll')), app('notes')],
      splitByApp: true,
    };

    expect({
      desk: userStoreIssuerOf(server, 'desk', 'https://desk.example.com/'),
      payroll: userStoreIssuerOf(server, 'payroll', 'https://payroll.example.com'),
      notes: userStoreIssuerOf(server, 'notes', 'https://gateway.example.com'),
    }).toEqual({
      desk: 'https://desk.example.com',
      payroll: 'https://payroll.example.com',
      notes: 'https://gateway.example.com',
    });
  });

  it('keeps the issuer when the other sign-in is removed, and the bare subject for a scope that signs no one in', () => {
    const both = { apps: [app('desk', local('desk')), app('payroll', local('payroll'))], splitByApp: true };
    const deskOnly = { apps: [app('desk', local('desk')), app('notes')], splitByApp: true };

    expect(userStoreIssuerOf(deskOnly, 'desk', 'https://desk.example.com')).toBe(
      userStoreIssuerOf(both, 'desk', 'https://desk.example.com'),
    );
    expect(userStoreIssuerOf(deskOnly, 'notes', 'http://localhost:3000/notes')).toBeUndefined();
    expect(userStoreIssuerOf(undefined, 'notes', 'http://localhost:3000/notes')).toBeUndefined();
  });

  it('counts transparent apps of one provider as one issuer', () => {
    const server = {
      apps: [
        app('desk', transparent('https://idp.example.com/')),
        app('payroll', transparent('https://idp.example.com')),
      ],
      splitByApp: true,
    };

    expect(userStoreIssuerOf(server, 'payroll', 'ignored')).toBe(userStoreIssuerOf(server, 'desk', 'ignored'));
  });

  it('names the issuer of a standalone app with its own auth and of the root scope', () => {
    const server = { auth: local('gateway'), apps: [app('desk', local('desk'), true), app('notes')] };

    expect({
      desk: userStoreIssuerOf(server, 'desk', 'https://desk.example.com'),
      root: userStoreIssuerOf(server, 'root', 'https://gateway.example.com'),
    }).toEqual({ desk: 'https://desk.example.com', root: 'https://gateway.example.com' });
  });

  it("names the issuer of an app with the id root, and of the server's own scope beside it", () => {
    const server = { auth: local('gateway'), apps: [app('root', transparent('https://idp.example.com'), true)] };
    const own = layoutScopeOf({ id: 'root', record: { kind: ScopeKind.MULTI_APP } });
    const ofApp = layoutScopeOf({ id: 'root', record: { kind: ScopeKind.SPLIT_BY_APP } });

    expect({
      own: userStoreIssuerOf(server, own, 'https://gateway.example.com'),
      ofApp: userStoreIssuerOf(server, ofApp, 'http://localhost:3000/root'),
    }).toEqual({ own: 'https://gateway.example.com', ofApp: 'https://idp.example.com' });
  });

  it('names a single-auth user at sign-in as request-time reads do', () => {
    const issuer = userStoreIssuerOf({ auth: local('gateway'), apps: [] }, 'root', 'https://gateway.example.com');
    const localAuth = {
      options: {},
      issuerFor: () => 'https://gateway.example.com',
      accessTokenClaims: (user: { sub: string }) => ({ sub: user.sub }),
      otherSubjectIssuer: () => undefined,
      userStoreIssuer: issuer,
    } as unknown as Parameters<typeof signedInOwnerOf>[0];
    const atSignIn = signedInOwnerOf(localAuth, {} as never, { sub: '1042' }, []);
    const atRequest = resolveRequestSub({ authInfo: { extra: { user: { sub: '1042' } } } } as never, issuer);

    expect(atSignIn).not.toBe('1042');
    expect(atRequest).toEqual(atSignIn);
  });
});

describe('resolveRequestSub with a user store issuer', () => {
  const ctxOf = (extra: Record<string, unknown> = {}) =>
    ({ authInfo: { extra: { user: { sub: '1042' }, ...extra } } }) as never;

  it('keeps the same subject of two issuers apart, and the bare subject without one', () => {
    const desk = resolveRequestSub(ctxOf(), 'https://desk.example.com');
    const payroll = resolveRequestSub(ctxOf(), 'https://payroll.example.com');

    expect(desk).toBeDefined();
    expect(desk).not.toEqual(payroll);
    expect(resolveRequestSub(ctxOf())).toBe('1042');
  });

  it("keeps the issuer a token's own principal names", () => {
    expect(
      resolveRequestSub(ctxOf({ principalIssuer: 'https://other.example.com' }), 'https://desk.example.com'),
    ).toEqual(resolveRequestSub(ctxOf({ principalIssuer: 'https://other.example.com' })));
  });
});
