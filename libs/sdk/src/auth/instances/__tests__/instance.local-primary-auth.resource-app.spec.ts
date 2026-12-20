/**
 * LocalPrimaryAuth — a code or refresh token is redeemed only at the app whose authorize endpoint recorded its resource.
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
    verbose: jest.fn(),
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

const CLIENT_ID = 'desk-client';
const REDIRECT_URI = 'http://127.0.0.1:9999/cb';
const DESK = 'https://gateway.example.com/desk';
const PAYROLL = 'https://gateway.example.com/payroll';

async function codeFor(auth: LocalPrimaryAuth, resource: string | undefined) {
  const verifier = generateCodeVerifier();
  const code = await auth.createAuthorizationCode({
    clientId: CLIENT_ID,
    clientAuthMethod: 'none',
    redirectUri: REDIRECT_URI,
    scopes: ['openid'],
    codeChallenge: sha256Base64url(verifier),
    userSub: 'user-1',
    resource,
  } as never);
  return { code, verifier };
}

describe('LocalPrimaryAuth — the app a grant belongs to', () => {
  let auth: LocalPrimaryAuth;

  beforeEach(async () => {
    auth = new LocalPrimaryAuth({ fullPath: '', onDispose: jest.fn() } as never, createProviders(), {
      mode: 'local',
    } as never);
    await auth.ready;
  });

  it("refuses a code recorded for another app's resource", async () => {
    const { code, verifier } = await codeFor(auth, DESK);
    const result = await auth.exchangeCode(code, CLIENT_ID, REDIRECT_URI, verifier, undefined, PAYROLL);
    expect(result).toMatchObject({ error: 'invalid_grant' });
  });

  it("exchanges a code recorded for this app's resource, reached on another host", async () => {
    const { code, verifier } = await codeFor(auth, DESK);
    const result = await auth.exchangeCode(code, CLIENT_ID, REDIRECT_URI, verifier, undefined, 'http://10.0.0.5/desk/');
    expect(result).toHaveProperty('access_token');
  });

  it("refuses a refresh token recorded for another app's resource, and refreshes one of this app", async () => {
    const { code, verifier } = await codeFor(auth, DESK);
    const tokens = await auth.exchangeCode(code, CLIENT_ID, REDIRECT_URI, verifier, undefined, DESK);
    if (!('refresh_token' in tokens) || !tokens.refresh_token) throw new Error('expected a refresh token');

    expect(await auth.refreshAccessToken(tokens.refresh_token, CLIENT_ID, undefined, PAYROLL)).toMatchObject({
      error: 'invalid_grant',
    });
    expect(await auth.refreshAccessToken(tokens.refresh_token, CLIENT_ID, undefined, DESK)).toHaveProperty(
      'access_token',
    );
  });
});
