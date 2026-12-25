/** The issuer a host names for a user in process, and who their credentials and secrets are kept for. */
import { credentialUserOwner } from '@frontmcp/auth';

import { credentialUserOf, principalOfAuthInfo } from '../credential-principal.utils';
import { principalScopeIdentity, withHostIssuer } from '../session-scope-identity';

const OWN = 'https://mcp.example.com';
const PARTNER = 'https://partner.example.com';
const PROVIDER = 'https://idp.example.com';
const scope = { auth: { issuer: OWN, ownSubjectIssuer: () => PROVIDER } };

const named = (iss: string | undefined, extra?: Record<string, unknown>) =>
  withHostIssuer(scope, { user: { sub: 'ada', ...(iss && { iss }) }, ...(extra && { extra }) }) as {
    extra?: { signInIssuer?: string };
  };

describe('withHostIssuer', () => {
  it('keeps the issuer of a user that another issuer named', () => {
    expect(named(PARTNER).extra).toEqual({ signInIssuer: PARTNER });
    expect(named(`${PARTNER}/`, { tenant: 'acme' }).extra).toEqual({ signInIssuer: PARTNER, tenant: 'acme' });
    for (const caller of [
      { extra: { user: { sub: 'ada', iss: PARTNER } } },
      { user: { iss: PARTNER }, extra: { userId: 'ada' } },
      { user: { sub: 'anon:1', iss: PARTNER }, extra: { sub: 'ada' } },
    ]) {
      expect(withHostIssuer(scope, caller).extra).toEqual({ ...caller.extra, signInIssuer: PARTNER });
    }
  });

  it.each([undefined, ''])('keeps that issuer when the host gives signInIssuer as %j', (signInIssuer) => {
    expect(named(PARTNER, { signInIssuer }).extra).toEqual({ signInIssuer: PARTNER });
  });

  it('keeps a user a host names beside a service with the signInIssuer it gives', () => {
    const service = { user: { sub: 'service', iss: OWN }, extra: { userId: 'ada', signInIssuer: `${PARTNER}/` } };

    expect(withHostIssuer(scope, service).extra).toEqual({ userId: 'ada', signInIssuer: PARTNER });
    expect(named(PARTNER, { signInIssuer: PROVIDER }).extra).toEqual({ signInIssuer: PARTNER });
  });

  it('leaves out a signInIssuer beside claims that name a user of the server itself', () => {
    for (const signInIssuer of [PARTNER, OWN]) {
      const { extra } = named(OWN, { signInIssuer, tenant: 'acme' });
      expect(extra).toEqual({ tenant: 'acme' });
    }
    expect(named(undefined, { signInIssuer: PARTNER }).extra).toEqual({ signInIssuer: PARTNER });
    expect(named('webmcp', { signInIssuer: `${PARTNER}/` }).extra).toEqual({ signInIssuer: PARTNER });
  });

  it.each([undefined, OWN, `${OWN}/`, PROVIDER, 'direct', 'webmcp'])(
    "leaves the server's own user named by %s",
    (iss) => {
      expect(named(iss).extra).toBeUndefined();
    },
  );

  it('leaves an anonymous caller, and auth info made for a request', () => {
    const anonymous = { user: { sub: 'anon:1', iss: PARTNER } };
    const ofRequest = { user: { sub: 'ada', iss: PARTNER }, extra: { principalIssuer: undefined } };

    expect(withHostIssuer(scope, anonymous)).toBe(anonymous);
    expect(withHostIssuer(scope, ofRequest)).toBe(ofRequest);
  });

  it('gives the user what a request of the same issuer gets', () => {
    const ofRequest = { user: { sub: 'ada', iss: PARTNER }, extra: { principalIssuer: PARTNER } };
    const ownerOf = (authInfo: object) => credentialUserOwner(principalOfAuthInfo('ada', authInfo as never, OWN));

    expect(ownerOf(named(PARTNER))).toEqual(ownerOf(ofRequest));
    expect(ownerOf(named(OWN))).toEqual(ownerOf({ user: { sub: 'ada', iss: OWN } }));
    expect(principalScopeIdentity(named(PARTNER) as never)).toBe(principalScopeIdentity(ofRequest as never));
  });
});

describe('credentialUserOf', () => {
  const user = { sub: 'service', email: 'service@example.com' };

  it('is the user of the token, with their claims, or the one a host names beside them, without', () => {
    expect(credentialUserOf({ user } as never)).toEqual(user);
    expect(credentialUserOf({ user, extra: { userId: 'ada' } } as never)).toEqual({ sub: 'ada' });
  });

  it('has the claims of a user whose subject is a number, with the subject as text', () => {
    expect(credentialUserOf({ user: { ...user, sub: 7 } } as never)).toEqual({ ...user, sub: '7' });
    expect(credentialUserOf({ user: { ...user, sub: 7 }, extra: { userId: '7' } } as never)?.email).toBe(user.email);
  });

  it('is nobody for an anonymous caller, and for a client id alone', () => {
    expect(credentialUserOf({ user: { sub: 'anon:1' } } as never)).toBeUndefined();
    expect(credentialUserOf({ clientId: 'desk-app' } as never)).toBeUndefined();
    expect(credentialUserOf(undefined)).toBeUndefined();
  });
});
