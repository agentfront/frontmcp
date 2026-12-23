/** The owner of a stored subscription is named, in the work the server does for them later, as a request of theirs. */

import { type EventSubscriber } from '../../common';
import { namedSubscriber, subscriberAuthInfo } from '../event-reauthorization';

const PARTNER = 'https://partner.example';

const owner = (extra: Partial<EventSubscriber> = {}): EventSubscriber => ({
  sub: 'bob',
  roles: [],
  permissions: [],
  scopes: [],
  claims: {},
  ...extra,
});

describe('subscriberAuthInfo', () => {
  it('names the issuer the subscription keeps, and the one of the sign-in on a server with several', () => {
    const stored = owner({ iss: 'https://gateway.example', principalIssuer: PARTNER });

    expect(subscriberAuthInfo(stored, { signInIssuer: 'https://desk.example' }).extra).toMatchObject({
      principalIssuer: PARTNER,
      signInIssuer: 'https://desk.example',
    });
  });
});

describe('namedSubscriber', () => {
  const auth = { options: { mode: 'transparent', provider: 'https://idp.example' }, issuer: 'https://idp.example' };

  it.each([
    ["one of the server's own users", {}, undefined],
    ['a user of another issuer', { principalIssuer: PARTNER }, PARTNER],
  ])('names %s by what the subscription says about its owner', (_label, stored, principalIssuer) => {
    const subscription = { subscriber: owner({ iss: 'urn:corp' }), owner: stored };

    expect(namedSubscriber({ auth }, subscription).principalIssuer).toBe(principalIssuer);
  });

  it.each([
    ["the provider's own user", 'https://idp.example/', undefined],
    ['a user of an additional issuer', `${PARTNER}/`, PARTNER],
  ])('reads from the issuer of the token who named %s, stored without it', (_label, iss, principalIssuer) => {
    expect(namedSubscriber({ auth }, { subscriber: owner({ iss }) }).principalIssuer).toBe(principalIssuer);
  });

  it('asks the auth of a server that issues its own tokens who named an owner stored without it', () => {
    const principalIssuerOf = jest.fn(() => PARTNER);
    const claims = { sub_id: { format: 'iss_sub', iss: PARTNER, sub: 'bob' } };
    const localAuth = { options: { mode: 'local' }, principalIssuerOf };
    const subscriber = owner({ iss: 'https://gateway.example', claims });

    expect(namedSubscriber({ auth: localAuth }, { subscriber }).principalIssuer).toBe(PARTNER);
    expect(principalIssuerOf).toHaveBeenCalledWith(claims);
  });
});
