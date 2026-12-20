import 'reflect-metadata';

import { App } from '../../common';
import { resolveRequestSub } from '../credentials/credentials.providers';
import { userStoreIssuerOf } from '../user-store-issuer';

const local = (name: string) => ({ mode: 'local' as const, local: { issuer: `https://${name}.example.com` } });
const transparent = (provider: string) => ({ mode: 'transparent' as const, provider, expectedAudience: 'x' });

function app(id: string, auth?: unknown, standalone?: boolean) {
  @App({ id, name: id, ...(auth ? { auth } : {}), ...(standalone !== undefined ? { standalone } : {}) } as never)
  class OneApp {}
  return OneApp;
}

describe('userStoreIssuerOf', () => {
  it('keeps the bare subject on a server with one auth', () => {
    const server = { auth: local('gateway'), apps: [app('desk', undefined, false), app('payroll')] };

    expect(userStoreIssuerOf(server, 'root', 'https://gateway.example.com')).toBeUndefined();
  });

  it('leaves out an app with its own auth that is part of the root scope', () => {
    const server = { auth: local('gateway'), apps: [app('desk', local('desk'), false)] };

    expect(userStoreIssuerOf(server, 'root', 'https://gateway.example.com')).toBeUndefined();
  });

  it('keeps the bare subject when every split app shares one auth of the server', () => {
    const server = { auth: local('gateway'), apps: [app('desk'), app('payroll')], splitByApp: true };

    expect(userStoreIssuerOf(server, 'desk', 'http://localhost:3000/desk')).toBeUndefined();
  });

  it("names the issuer of each split app with its own auth, and keeps the server auth's users bare", () => {
    const server = {
      auth: local('gateway'),
      apps: [app('desk', local('desk')), app('payroll', local('payroll')), app('notes')],
      splitByApp: true,
    };

    expect({
      desk: userStoreIssuerOf(server, 'desk', 'https://desk.example.com/'),
      payroll: userStoreIssuerOf(server, 'payroll', 'https://payroll.example.com'),
      notes: userStoreIssuerOf(server, 'notes', 'https://gateway.example.com'),
    }).toEqual({ desk: 'https://desk.example.com', payroll: 'https://payroll.example.com', notes: undefined });
  });

  it('keeps the bare subject when only one scope signs users in', () => {
    const server = { apps: [app('desk', local('desk')), app('notes')], splitByApp: true };

    expect(userStoreIssuerOf(server, 'desk', 'https://desk.example.com')).toBeUndefined();
  });

  it('counts transparent apps of one provider as one sign-in', () => {
    const server = {
      apps: [
        app('desk', transparent('https://idp.example.com/')),
        app('payroll', transparent('https://idp.example.com')),
      ],
      splitByApp: true,
    };

    expect(userStoreIssuerOf(server, 'payroll', 'ignored')).toBeUndefined();
  });

  it('names the issuer of a standalone app with its own auth next to the root scope', () => {
    const server = { auth: local('gateway'), apps: [app('desk', local('desk'), true), app('notes')] };

    expect({
      desk: userStoreIssuerOf(server, 'desk', 'https://desk.example.com'),
      root: userStoreIssuerOf(server, 'root', 'https://gateway.example.com'),
    }).toEqual({ desk: 'https://desk.example.com', root: undefined });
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
