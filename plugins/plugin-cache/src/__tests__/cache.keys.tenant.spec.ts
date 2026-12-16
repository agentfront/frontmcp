/**
 * With `auth.tenant`, a cache entry belongs to its caller in its tenant (#1630); without it the caller part of the key
 * is the same as before.
 */
import { callerIdentityOf } from '../cache.keys';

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
