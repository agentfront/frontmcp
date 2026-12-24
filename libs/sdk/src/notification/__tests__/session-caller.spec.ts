import { detectPrincipal } from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';

import { callerAuthInfoOf, sessionCallerOf } from '../notification.service';

const user = { iss: 'https://partner.example.com', sub: 'ada', exp: 2_000_000_000 };

const authInfoWith = (extra: Record<string, unknown>): Partial<AuthInfo> =>
  ({ token: 'a-bearer-token', clientId: 'ada', scopes: ['read'], user, sessionId: 'a-session', extra }) as never;

describe('the caller a session keeps', () => {
  it('has the issuers, the tenant and the principal the server decided, and neither the token nor the session', () => {
    const principal = { ...detectPrincipal(user), kind: 'machine' };
    const authInfo = authInfoWith({
      user,
      sessionId: 'a-session',
      principalIssuer: user.iss,
      signInIssuer: 'https://desk.example.com',
      tenant: 'acme',
      principal,
    });

    expect(sessionCallerOf(authInfo)).toEqual({
      clientId: 'ada',
      scopes: ['read'],
      user,
      expiresAt: user.exp,
      extra: { principalIssuer: user.iss, signInIssuer: 'https://desk.example.com', tenant: 'acme', principal },
    });
  });

  it('has no `extra` when the claims name the same principal, and no issuer or tenant is known', () => {
    expect(sessionCallerOf(authInfoWith({ user, principal: detectPrincipal(user) }))).not.toHaveProperty('extra');
  });
});

describe('the auth info of a request that runs as the caller of a session', () => {
  it('names the user in `extra` too, beside what the session keeps there', () => {
    const caller = sessionCallerOf(authInfoWith({ principalIssuer: user.iss, tenant: 'acme' }));

    expect(callerAuthInfoOf(caller)).toEqual({ ...caller, extra: { user, principalIssuer: user.iss, tenant: 'acme' } });
  });

  it('names nobody for a session without a signed-in caller', () => {
    expect(callerAuthInfoOf(undefined)).toEqual({});
    expect(callerAuthInfoOf({ scopes: [] })).toEqual({ scopes: [] });
  });
});
