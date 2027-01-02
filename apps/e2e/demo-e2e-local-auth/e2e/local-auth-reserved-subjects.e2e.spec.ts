/**
 * A code or refresh token a server of 1.x issued to a person whose subject starts with `client:`, the namespace 2.0 keeps
 * for clients, is not redeemed; the SQLite auth.tokenStorage keeps both across the restart. A refused
 * refresh token stays refused after a later restart turns the grant off, also one stored without a family.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildCodeRecord,
  buildRefreshTokenRecord,
  createTokenStorageAdapter,
  StorageAuthorizationStore,
  tokenStorageKeyHashSecret,
} from '@frontmcp/auth';
import { expect, TestServer } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch } from './browser-fetch';
import { refreshAt } from './sign-in';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-local-auth/src/main.ts';
const JWT_SECRET = 'reserved-subjects-e2e-jwt-secret-32-bytes';
const CLIENT_ID = 'reserved-subjects-app';
const REDIRECT_URI = 'http://127.0.0.1:5599/cb';

interface PendingCode {
  code: string;
  codeVerifier: string;
}

function startServer(sqlitePath: string, clientCredentials: boolean, port?: number): Promise<TestServer> {
  return TestServer.start({
    command: `npx tsx ${SERVER_ENTRY}`,
    project: 'demo-e2e-local-auth',
    port,
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env: {
      TOKEN_STORAGE_SQLITE_PATH: sqlitePath,
      JWT_SECRET,
      USERNAME_LOGIN: '1',
      ...(clientCredentials && { CLIENT_CREDENTIALS: '1' }),
    },
  });
}

/** Sign in on the login page as `username` and return the code it issued, not yet exchanged. */
async function codeFor(baseUrl: string, username: string): Promise<PendingCode> {
  const codeVerifier = generateCodeVerifier();
  const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    code_challenge: sha256Base64url(codeVerifier),
    code_challenge_method: 'S256',
    scope: 'read',
  }).toString();
  const loginPage = await browserFetch(authorizeUrl.toString(), { method: 'GET', redirect: 'manual' });
  expect(loginPage.status).toBe(200);
  const pendingAuthId = (await loginPage.text()).match(/name="pending_auth_id"\s+value="([^"]+)"/)?.[1] ?? '';
  expect(pendingAuthId).not.toBe('');

  const callbackUrl = new URL(`${baseUrl}/oauth/callback`);
  callbackUrl.search = new URLSearchParams({ pending_auth_id: pendingAuthId, username }).toString();
  const callback = await browserFetch(callbackUrl.toString(), { method: 'GET', redirect: 'manual' });
  expect([302, 303]).toContain(callback.status);
  const code = new URL(callback.headers.get('location') ?? baseUrl).searchParams.get('code') ?? '';
  expect(code).not.toBe('');
  return { code, codeVerifier };
}

/** Write to the token storage of a server that is not running, as an earlier version of it did. */
async function seed<T>(sqlitePath: string, write: (store: StorageAuthorizationStore) => Promise<T>): Promise<T> {
  const tokenStorage = { sqlite: { path: sqlitePath } };
  const adapter = await createTokenStorageAdapter(tokenStorage);
  try {
    return await write(
      new StorageAuthorizationStore(adapter, {
        keyHashSecret: tokenStorageKeyHashSecret(tokenStorage, new TextEncoder().encode(JWT_SECRET)),
        serverName: 'Demo E2E Local Auth',
      }),
    );
  } finally {
    await adapter.disconnect();
  }
}

/** The refresh token a sign-in of `userSub` ends with. */
const refreshTokenRecord = (userSub: string) =>
  buildRefreshTokenRecord({ clientId: CLIENT_ID, userSub, scopes: ['openid'], clientAuthMethod: 'none' });

/** Store the code of a sign-in as `userSub`, not yet exchanged. */
function seedCode(sqlitePath: string, userSub: string): Promise<PendingCode> {
  return seed(sqlitePath, async (store) => {
    const codeVerifier = generateCodeVerifier();
    const record = buildCodeRecord({
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      scopes: ['openid'],
      pkce: { challenge: sha256Base64url(codeVerifier), method: 'S256' },
      userSub,
      clientAuthMethod: 'none',
    });
    await store.storeAuthorizationCode(record);
    return { code: record.code, codeVerifier };
  });
}

/** Store a refresh token for `userSub` as a server before 1.14 did: no family, and no family prefix on the token. */
function seedRefreshTokenWithoutFamily(sqlitePath: string, userSub: string): Promise<string> {
  return seed(sqlitePath, async (store) => {
    const token = `legacy-${randomUUID()}`;
    await store.storeRefreshToken({ ...refreshTokenRecord(userSub), token, familyId: undefined });
    return token;
  });
}

async function exchange(
  baseUrl: string,
  pending: PendingCode,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await browserFetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: pending.code,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      code_verifier: pending.codeVerifier,
    }).toString(),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe('codes and refresh tokens of a person with a subject kept for clients, across a restart', () => {
  let directory: string;

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'frontmcp-reserved-subjects-'));
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('refuses the code and the refresh token of client:legacy, and keeps those of another person', async () => {
    const sqlitePath = join(directory, 'reserved-subjects.sqlite');
    const legacy = refreshTokenRecord('client:legacy');
    await seed(sqlitePath, (store) => store.storeRefreshToken(legacy));
    const unusedCode = await seedCode(sqlitePath, 'client:legacy');
    const seededCode = await seedCode(sqlitePath, 'dana');

    const before = await startServer(sqlitePath, false);
    const port = before.info.port;
    let otherRefreshToken: string;
    let otherUnusedCode: PendingCode;
    try {
      const other = await exchange(before.info.baseUrl, await codeFor(before.info.baseUrl, 'dana'));
      expect(other.status).toBe(200);
      otherRefreshToken = String(other.body['refresh_token']);
      otherUnusedCode = await codeFor(before.info.baseUrl, 'dana');
    } finally {
      await before.stop();
    }

    const after = await startServer(sqlitePath, true, port);
    try {
      const exchanged = await exchange(after.info.baseUrl, unusedCode);
      expect(exchanged.status).toBe(400);
      expect(exchanged.body['error']).toBe('invalid_grant');
      expect(exchanged.body).not.toHaveProperty('access_token');

      const refreshed = await refreshAt(after.info.baseUrl, CLIENT_ID, legacy.token);
      expect(refreshed.status).toBe(400);
      expect(((await refreshed.json()) as Record<string, unknown>)['error']).toBe('invalid_grant');

      expect((await refreshAt(after.info.baseUrl, CLIENT_ID, otherRefreshToken)).status).toBe(200);
      expect((await exchange(after.info.baseUrl, otherUnusedCode)).status).toBe(200);
      expect((await exchange(after.info.baseUrl, seededCode)).status).toBe(200);
    } finally {
      await after.stop();
    }
  }, 180000);

  it('keeps a refused refresh token stored without a family refused after a restart turns the grant off', async () => {
    const sqlitePath = join(directory, 'reserved-subjects-without-family.sqlite');
    const refreshToken = await seedRefreshTokenWithoutFamily(sqlitePath, 'client:old');

    const reserved = await startServer(sqlitePath, true);
    try {
      const refused = await refreshAt(reserved.info.baseUrl, CLIENT_ID, refreshToken);
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as Record<string, unknown>)['error']).toBe('invalid_grant');
    } finally {
      await reserved.stop();
    }

    const unreserved = await startServer(sqlitePath, false);
    try {
      const refusedAgain = await refreshAt(unreserved.info.baseUrl, CLIENT_ID, refreshToken);
      expect(refusedAgain.status).toBe(400);
      expect(((await refusedAgain.json()) as Record<string, unknown>)['error']).toBe('invalid_grant');
    } finally {
      await unreserved.stop();
    }
  }, 180000);
});
