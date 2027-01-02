/**
 * LocalPrimaryAuth — a code or refresh token whose subject is in a reserved namespace (`wag:` for workloads) is not
 * redeemed for a person, even when it was issued before the namespace was reserved.
 */
import 'reflect-metadata';

import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

function createProviders() {
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn().mockReturnThis(),
  };
  const activeScope = {
    logger,
    metadata: { http: { port: 3001 } },
    registryFlows: jest.fn().mockResolvedValue(undefined),
  };
  return {
    getActiveScope: () => activeScope,
    injectProvider: jest.fn(),
    addDynamicProviders: jest.fn().mockResolvedValue(undefined),
  } as never;
}

async function makeAuth(): Promise<LocalPrimaryAuth> {
  const scope = { fullPath: '', onDispose: jest.fn() } as never;
  const auth = new LocalPrimaryAuth(scope, createProviders(), { mode: 'local' } as never);
  await auth.ready;
  return auth;
}

const CLIENT_ID = 'desktop-app';
const REDIRECT_URI = 'http://127.0.0.1:9999/cb';

/** Store an authorization code for `userSub` as the sign-in callback does, and return it with its PKCE verifier. */
async function codeFor(auth: LocalPrimaryAuth, userSub: string): Promise<{ code: string; verifier: string }> {
  const verifier = generateCodeVerifier();
  const code = await auth.createAuthorizationCode({
    clientId: CLIENT_ID,
    clientAuthMethod: 'none',
    redirectUri: REDIRECT_URI,
    scopes: ['openid'],
    codeChallenge: sha256Base64url(verifier),
    userSub,
  });
  return { code, verifier };
}

describe('LocalPrimaryAuth: reserved subjects at code exchange and refresh', () => {
  it('refuses a code whose subject starts with wag:, and the code is gone afterwards', async () => {
    const auth = await makeAuth();
    const { code, verifier } = await codeFor(auth, 'wag:acme:a1');

    const refused = await auth.exchangeCode(code, CLIENT_ID, REDIRECT_URI, verifier);

    expect(refused).toEqual({ error: 'invalid_grant', error_description: 'Authorization code is invalid or expired' });
    expect(await auth.authorizationStore.getAuthorizationCode(code)).toBeNull();
  });

  it('refuses a federated code whose subject starts with wag:, and deletes the provider tokens its sign-in stored', async () => {
    const auth = await makeAuth();
    const verifier = generateCodeVerifier();
    await auth.orchestratedTokenStore.storeTokens('pending:pending-1', 'github', {
      accessToken: 'upstream-access',
      refreshToken: 'upstream-refresh',
      expiresAt: Date.now() + 60_000,
    });
    const code = await auth.createAuthorizationCode({
      clientId: CLIENT_ID,
      clientAuthMethod: 'none',
      redirectUri: REDIRECT_URI,
      scopes: ['openid'],
      codeChallenge: sha256Base64url(verifier),
      userSub: 'wag:acme:a1',
      pendingAuthId: 'pending-1',
      federatedLoginUsed: true,
    });

    const refused = await auth.exchangeCode(code, CLIENT_ID, REDIRECT_URI, verifier);

    expect(refused).toEqual({ error: 'invalid_grant', error_description: 'Authorization code is invalid or expired' });
    expect(await auth.orchestratedTokenStore.getProviderIds('pending:pending-1')).toEqual([]);
  });

  it('redeems a code for any other subject', async () => {
    const auth = await makeAuth();
    const { code, verifier } = await codeFor(auth, 'acme:a1');

    const issued = await auth.exchangeCode(code, CLIENT_ID, REDIRECT_URI, verifier);

    expect('access_token' in issued).toBe(true);
  });

  it('refuses a refresh token whose subject starts with wag:, and ends its family', async () => {
    const auth = await makeAuth();
    const { code, verifier } = await codeFor(auth, 'person-1');
    const issued = await auth.exchangeCode(code, CLIENT_ID, REDIRECT_URI, verifier);
    if (!('refresh_token' in issued) || !issued.refresh_token) throw new Error('no refresh token');
    const record = await auth.authorizationStore.getRefreshToken(issued.refresh_token);
    if (!record) throw new Error('refresh token not stored');
    await auth.authorizationStore.storeRefreshToken({ ...record, userSub: 'wag:acme:a1' });

    const refused = await auth.refreshAccessToken(issued.refresh_token, CLIENT_ID);

    expect(refused).toEqual({ error: 'invalid_grant', error_description: 'Refresh token is invalid or expired' });
    expect(await auth.authorizationStore.getRefreshToken(issued.refresh_token)).toBeNull();
  });

  it('refuses a refresh token stored without a family for a reserved subject, and revokes the token itself', async () => {
    const auth = await makeAuth();
    const { code, verifier } = await codeFor(auth, 'person-1');
    const issued = await auth.exchangeCode(code, CLIENT_ID, REDIRECT_URI, verifier);
    if (!('refresh_token' in issued) || !issued.refresh_token) throw new Error('no refresh token');
    const record = await auth.authorizationStore.getRefreshToken(issued.refresh_token);
    if (!record) throw new Error('refresh token not stored');
    const legacyToken = 'legacy-refresh-token-without-a-family';
    await auth.authorizationStore.storeRefreshToken({
      ...record,
      token: legacyToken,
      familyId: undefined,
      userSub: 'wag:acme:a1',
    });

    const refused = await auth.refreshAccessToken(legacyToken, CLIENT_ID);

    expect(refused).toEqual({ error: 'invalid_grant', error_description: 'Refresh token is invalid or expired' });
    expect(await auth.authorizationStore.getRefreshToken(legacyToken)).toBeNull();
    expect(await auth.authorizationStore.getRefreshToken(issued.refresh_token)).not.toBeNull();
  });

  it('refreshes a token for any other subject', async () => {
    const auth = await makeAuth();
    const { code, verifier } = await codeFor(auth, 'person-1');
    const issued = await auth.exchangeCode(code, CLIENT_ID, REDIRECT_URI, verifier);
    if (!('refresh_token' in issued) || !issued.refresh_token) throw new Error('no refresh token');

    const refreshed = await auth.refreshAccessToken(issued.refresh_token, CLIENT_ID);

    expect('access_token' in refreshed).toBe(true);
  });
});
