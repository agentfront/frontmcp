/**
 * With `auth.tenant`, a cache entry belongs to its caller in its tenant (#1630); without it the caller part of the key
 * is the same as before. The other cases say how the key names a user of another issuer, and one a host names in
 * process.
 */
import { callerIdentityOf, identifyCaller, identitiesOfUser } from '../cache.keys';

const ISSUER = 'https://login.example.com';

function caller(sub: string, tenant?: string) {
  const user = { sub, iss: ISSUER };
  return { authInfo: { clientId: sub, user, extra: { user, ...(tenant && { tenant }) } } } as never;
}

describe('cache caller identity and auth.tenant', () => {
  it('is the same as before without a tenant', () => {
    expect(callerIdentityOf(caller('alice'))).toBe(JSON.stringify([ISSUER, 'client:alice']));
    expect(callerIdentityOf({ authInfo: { clientId: 'alice' } })).toBe('client:alice');
  });

  it('keeps the same subject in two tenants apart', () => {
    const acme = callerIdentityOf(caller('alice', 'acme'));

    expect(acme).not.toBe(callerIdentityOf(caller('alice', 'globex')));
    expect(acme).not.toBe(callerIdentityOf(caller('alice')));
    expect(callerIdentityOf({ authInfo: { clientId: 'alice', extra: { tenant: 'acme' } } } as never)).toBe(
      JSON.stringify({ issuer: '', tenant: 'acme', identity: 'client:alice' }),
    );
  });
});

describe('cache caller identity of a user of another issuer', () => {
  it('pairs the subject with the issuer that named it (principalIssuer), not the token issuer', () => {
    const user = { sub: 'alice', iss: ISSUER };
    const partner = {
      authInfo: { clientId: 'alice', user, extra: { user, principalIssuer: 'https://partner.example.com' } },
    } as never;

    expect(callerIdentityOf(partner)).toBe(JSON.stringify(['https://partner.example.com', 'client:alice']));
    expect(callerIdentityOf(partner)).not.toBe(callerIdentityOf(caller('alice')));
  });
});

describe('cache caller identity of a caller a host names in process', () => {
  const verifiedSessionId = 'in-memory:1';
  const named = (user: { sub: string; iss?: string } | undefined, more: object = {}) =>
    callerIdentityOf({ authInfo: { token: 'token-1', user, ...more }, verifiedSessionId, ...more } as never);

  it.each([
    { iss: 'direct', filledIn: 'anon:1' },
    { iss: 'webmcp', filledIn: 'anon:webmcp' },
  ])('is the hash of the token too when the issuer $iss fills in the id $filledIn', ({ iss, filledIn }) => {
    const identityOf = (sub: string, more: object = {}) => named({ sub, iss }, { clientId: sub, ...more });

    expect(identityOf(filledIn)).toBe(named(undefined));
    expect(identityOf(filledIn, { token: '' })).toBe(`session:${verifiedSessionId}`);
    expect(identityOf('alice')).toBe(JSON.stringify([iss, 'client:alice']));
  });

  it('is the user of `extra`, `userId` before `sub`', () => {
    const service = { sub: 'service' };
    const identityOf = (extra: object) => named(service, { clientId: 'service', extra });

    expect(identityOf({ userId: 'alice', sub: 'bob' })).toBe('user:alice');
    expect(identityOf({ sub: 'alice' })).toBe('user:alice');
  });

  it('is dropped with the subject a direct caller known by its token has', () => {
    const user = { sub: `direct:${'0123456789abcdef'.repeat(2)}`, iss: 'direct' };
    const direct = identifyCaller({ authInfo: { token: 'token-1', user, clientId: user.sub }, verifiedSessionId });

    const [identity, ...others] = direct?.invalidatedWith ?? [];
    expect(identity).toBe(direct?.identity);
    expect(others).toEqual([`session:${verifiedSessionId}`, identitiesOfUser({ sub: user.sub, issuer: user.iss })[1]]);
  });

  it('leaves the identity of a caller over HTTP as it was', () => {
    const anonymous = { sub: 'anon:1', iss: ISSUER };

    expect(callerIdentityOf({ ...(caller('alice') as object), verifiedSessionId })).toBe(
      callerIdentityOf(caller('alice')),
    );
    for (const more of [{}, { tenant: 'acme' }]) {
      expect(named(anonymous, { clientId: 'anon:1', extra: { user: anonymous, ...more } })).toBe(
        `session:${verifiedSessionId}`,
      );
    }
    // The client id of a verified request is the subject, whichever client its token was issued to
    const forAClient = { sub: 'alice', iss: ISSUER, azp: 'desk-app', client_id: 'desk-app' };
    expect(named(forAClient, { clientId: 'alice', extra: { user: forAClient } })).toBe(
      callerIdentityOf(caller('alice')),
    );
  });
});
