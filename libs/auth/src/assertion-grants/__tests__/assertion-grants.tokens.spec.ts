/** What tells the token of an assertion grant, and that nothing outliving it is made from its claims. */
import { GrantFromAssertionError } from '../../errors/auth-internal.errors';
import { idJagAccessTokenClaims, providersPerson } from '../../id-jag/id-jag.token';
import { buildCodeRecord, buildRefreshTokenRecord } from '../../session/authorization.store';
import { signIncrementalAuthTicket } from '../../session/incremental-auth-ticket';
import { signInClaimsOf } from '../../utils/sign-in-claims';
import { JWT_BEARER_GRANT_TYPE } from '../assertion-grants.constants';
import { isAssertionGrantToken, isIdJagToken } from '../assertion-grants.tokens';
import type { IdJagGrantEntry } from '../assertion-grants.types';
import { wagAccessTokenClaims } from '../wag/wag.redemption';

const IDP = 'https://acme.idp.example';
const CLIENT = 'agent';
const APP_CALLBACK = 'http://127.0.0.1:5555/cb';

const idJagEntry: IdJagGrantEntry = { profile: 'id-jag', issuer: IDP };
const idJagToken = idJagAccessTokenClaims({
  entry: idJagEntry,
  entryKey: 'entry-1',
  person: providersPerson(idJagEntry, 'dana', {}),
  clientId: CLIENT,
  scopes: ['read'],
});
const wagToken = wagAccessTokenClaims({
  issuer: 'https://chat.example.com',
  audience: 'https://chat.example.com',
  entry: { id: 'agents', issuer: IDP },
  grantSubject: 'agent-7',
  scopes: ['read'],
  issuedAt: 1_800_000_000,
  ttlSeconds: 300,
  jti: 'j1',
});
const signedIn = { sub: 'dana', iss: 'https://chat.example.com', team: 'crm' };

describe('the token of an assertion grant', () => {
  it('is told by the entry it names or by its grant', () => {
    const { gty, ...withoutGrant } = idJagToken;
    const { id_jag, ...withoutEntry } = idJagToken;
    expect([idJagToken, withoutGrant, withoutEntry, wagToken, signedIn].map(isIdJagToken)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
    expect([idJagToken, wagToken, signedIn].map(isAssertionGrantToken)).toEqual([true, true, false]);
    expect({ gty, names: typeof id_jag }).toEqual({ gty: JWT_BEARER_GRANT_TYPE, names: 'object' });
  });

  const makers: Array<[string, (claims: Record<string, unknown>) => unknown]> = [
    ['the claims of a sign-in', signInClaimsOf],
    [
      'an "authorize this app" ticket',
      (claims) => signIncrementalAuthTicket({ sub: 'dana', appId: 'crm', claims }, 'unit-test-signing-secret'),
    ],
    [
      'an authorization code',
      (customClaims) =>
        buildCodeRecord({
          clientId: CLIENT,
          redirectUri: APP_CALLBACK,
          scopes: ['read'],
          pkce: { challenge: 'challenge', method: 'S256' },
          userSub: 'dana',
          customClaims,
        }),
    ],
    [
      'a refresh token',
      (customClaims) => buildRefreshTokenRecord({ clientId: CLIENT, userSub: 'dana', scopes: ['read'], customClaims }),
    ],
  ];

  it('signs no ticket that its verification would refuse, as for a token that names its grant alone', () => {
    const { id_jag: _entry, ...grantOnly } = idJagToken;
    const { wag: _wag, ...wagOnly } = wagToken as Record<string, unknown>;
    for (const claims of [grantOnly, wagOnly]) {
      const ticket = { sub: 'dana', appId: 'crm', claims };
      expect(() => signIncrementalAuthTicket(ticket, 'unit-test-signing-secret')).toThrow(GrantFromAssertionError);
    }
  });

  it.each(makers)('gives %s only from the claims of a sign-in', (_case, make) => {
    for (const claims of [idJagToken, wagToken]) expect(() => make(claims)).toThrow(GrantFromAssertionError);
    expect(() => make(signedIn)).not.toThrow();
  });
});
