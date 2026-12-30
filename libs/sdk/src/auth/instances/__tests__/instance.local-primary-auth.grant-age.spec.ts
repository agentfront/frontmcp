/** `future.limitGrantAge`: the refresh tokens of a sign-in end 90 days after it, and each one still lasts 30 days. */
import 'reflect-metadata';

import { decodeJwtPayload, PKCE_CHALLENGE, PKCE_VERIFIER } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { LocalPrimaryAuth } from '../instance.local-primary-auth';

const DAY_MS = 24 * 60 * 60 * 1000;
const START = Date.parse('2027-01-01T00:00:00Z');
const CLIENT_ID = 'desk-client';
const REDIRECT_URI = 'http://127.0.0.1:5555/cb';

beforeEach(() => {
  jest.useFakeTimers({ now: START, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'queueMicrotask'] });
});

afterEach(() => jest.useRealTimers());

async function authWith(limitGrantAge?: boolean): Promise<LocalPrimaryAuth> {
  const logger: Record<string, unknown> = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    verbose: jest.fn(),
  };
  logger['child'] = () => logger;
  const activeScope = {
    logger,
    metadata: { http: { port: 3001 }, future: { limitGrantAge } },
    registryFlows: jest.fn().mockResolvedValue(undefined),
  };
  const providers = {
    getActiveScope: () => activeScope,
    injectProvider: jest.fn(),
    addDynamicProviders: jest.fn().mockResolvedValue(undefined),
  };
  const auth = new LocalPrimaryAuth(
    { fullPath: '', onDispose: jest.fn() } as never,
    providers as never,
    {
      mode: 'local',
      authenticate: async () => ({ ok: true }),
      dcr: { clients: [{ clientId: CLIENT_ID, redirectUris: [REDIRECT_URI] }] },
    } as never,
  );
  await auth.ready;
  return auth;
}

interface Tokens {
  access_token: string;
  refresh_token: string;
}

async function signIn(auth: LocalPrimaryAuth, grantStartedAt?: number): Promise<Tokens> {
  const code = await auth.createAuthorizationCode({
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    scopes: [],
    codeChallenge: PKCE_CHALLENGE,
    userSub: 'nour',
    subjectOrigin: 'server',
    clientAuthMethod: 'none',
    grantStartedAt,
  });
  return (await auth.exchangeCode(code, CLIENT_ID, REDIRECT_URI, PKCE_VERIFIER)) as Tokens;
}

const refreshOn = (auth: LocalPrimaryAuth, day: number, tokens: Tokens) => {
  jest.setSystemTime(START + day * DAY_MS);
  return auth.refreshAccessToken(tokens.refresh_token, CLIENT_ID) as Promise<Tokens & { error?: string }>;
};

it('ends a sign-in 90 days after it started, and names its start in the access tokens', async () => {
  const auth = await authWith(true);
  let tokens = await signIn(auth);
  for (const day of [29, 58, 87]) {
    tokens = await refreshOn(auth, day, tokens);
    expect(decodeJwtPayload(tokens.access_token)['frontmcp_grant_start']).toBe(START / 1000);
  }

  const record = await auth.authorizationStore.getRefreshToken(tokens.refresh_token);
  expect(record?.expiresAt).toBe(START + 90 * DAY_MS);
  expect(await refreshOn(auth, 90, tokens)).toMatchObject({ error: 'invalid_grant' });
});

it('counts a grant that goes on without a sign-in from its start', async () => {
  const auth = await authWith(true);
  jest.setSystemTime(START + 80 * DAY_MS);
  const tokens = await signIn(auth, START);

  expect(await refreshOn(auth, 91, tokens)).toMatchObject({ error: 'invalid_grant' });
});

it('counts a refresh token stored before the start was kept from when it was issued', async () => {
  const auth = await authWith(true);
  const tokens = await signIn(auth);
  const record = await auth.authorizationStore.getRefreshToken(tokens.refresh_token);
  await auth.authorizationStore.storeRefreshToken({ ...record!, grantStartedAt: undefined });

  const refreshed = await refreshOn(auth, 20, tokens);

  expect(await auth.authorizationStore.getRefreshToken(refreshed.refresh_token)).toMatchObject({
    grantStartedAt: START,
  });
});

it('goes on without the option, as before, and leaves the access tokens as they were', async () => {
  const auth = await authWith();
  let tokens = await signIn(auth);
  for (const day of [29, 58, 87, 116, 145]) tokens = await refreshOn(auth, day, tokens);

  expect(tokens.refresh_token).toEqual(expect.any(String));
  expect(decodeJwtPayload(tokens.access_token)).not.toHaveProperty('frontmcp_grant_start');
});
