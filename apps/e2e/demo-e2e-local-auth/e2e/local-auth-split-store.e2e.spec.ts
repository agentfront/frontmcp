/**
 * E2E: a `splitByApp` server whose two apps each sign users in with their own local auth, on one shared SQLite store.
 *
 * A sign-in continues only at the app whose authorize endpoint started it: the other app's login page does not finish
 * it. The secrets a user keeps at one app are not read by the same subject signed in at the other app. And a
 * credential a sign-in keeps at an app with `auth.tenant` is read back when the token names no tenant.
 */
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';
import { generateCodeVerifier, sha256Base64url } from '@frontmcp/utils';

import { browserFetch } from './browser-fetch';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-local-auth/src/main.split-store.ts';
const REDIRECT_URI = 'http://127.0.0.1:9880/callback';
const CLIENT_ID = 'split-store-client';
const JWT_SECRET = 'split-store-e2e-jwt-secret-32-bytes-min';
const STORE_PATH = join(tmpdir(), `frontmcp-split-store-e2e-${process.pid}-${Date.now()}`);

async function startSignIn(appUrl: string): Promise<{ pendingAuthId: string; verifier: string }> {
  const verifier = generateCodeVerifier();
  const url = new URL(`${appUrl}/oauth/authorize`);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    code_challenge: sha256Base64url(verifier),
    code_challenge_method: 'S256',
    scope: 'read write',
  }).toString();
  const page = await browserFetch(url.toString(), { method: 'GET', redirect: 'manual' });
  expect(page.status).toBe(200);
  const pendingAuthId = (await page.text()).match(/name="pending_auth_id"\s+value="([^"]+)"/)?.[1] ?? '';
  expect(pendingAuthId).not.toBe('');
  return { pendingAuthId, verifier };
}

function submitLogin(appUrl: string, pendingAuthId: string, apiKey: string): Promise<Response> {
  const url = new URL(`${appUrl}/oauth/callback`);
  // An app with its own auth signs in through the provider picker; this signs in with the app's own login.
  url.search = new URLSearchParams({
    pending_auth_id: pendingAuthId,
    federated: 'true',
    providers: '__parent__',
    email: 'user-1042@example.com',
    apiKey,
  }).toString();
  return browserFetch(url.toString(), { method: 'GET', redirect: 'manual' });
}

async function signIn(appUrl: string, apiKey: string): Promise<string> {
  const { pendingAuthId, verifier } = await startSignIn(appUrl);
  const callback = await submitLogin(appUrl, pendingAuthId, apiKey);
  expect([302, 303]).toContain(callback.status);
  const code = new URL(callback.headers.get('location') ?? appUrl).searchParams.get('code') ?? '';
  const token = await browserFetch(`${appUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT_URI,
      client_id: CLIENT_ID,
      code_verifier: verifier,
    }).toString(),
  });
  expect(token.status).toBe(200);
  return ((await token.json()) as { access_token: string }).access_token;
}

async function callAt(
  appUrl: string,
  apiKey: string,
  tool: string,
  args: Record<string, string>,
): Promise<{ present?: boolean }> {
  const client = await McpTestClient.create({
    baseUrl: appUrl,
    transport: 'streamable-http',
    auth: { token: await signIn(appUrl, apiKey) },
  }).buildAndConnect();
  try {
    return (await client.tools.call(tool, args)).json<{ present?: boolean }>();
  } finally {
    await client.disconnect();
  }
}

function secretAt(appUrl: string, apiKey: string, args: Record<string, string>): Promise<{ present?: boolean }> {
  return callAt(appUrl, apiKey, 'secret', args);
}

describe('apps with their own local auth on one shared store', () => {
  let server: TestServer;
  let deskUrl: string;
  let payrollUrl: string;

  beforeAll(async () => {
    server = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-local-auth',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: { JWT_SECRET, SPLIT_STORE_PATH: STORE_PATH },
    });
    deskUrl = `${server.info.baseUrl}/desk`;
    payrollUrl = `${server.info.baseUrl}/payroll`;
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
    for (const suffix of ['.tokens', '.secrets']) {
      for (const file of ['', '-wal', '-shm'].map((ending) => `${STORE_PATH}${suffix}${ending}`)) {
        if (existsSync(file)) rmSync(file, { force: true });
      }
    }
  });

  it("does not finish a sign-in started at one app with the other app's login", async () => {
    const { pendingAuthId } = await startSignIn(deskUrl);

    const callback = await submitLogin(payrollUrl, pendingAuthId, 'sk-payroll');

    expect(callback.status).toBe(400);
    expect(callback.headers.get('location')).toBeNull();
    expect(await callback.text()).toContain('another app');
  });

  it("does not show one app's secrets to the same subject signed in at the other app", async () => {
    await secretAt(deskUrl, 'sk-desk', { op: 'set', key: 'desk.note', value: 'synthetic-value' });

    expect(await secretAt(payrollUrl, 'sk-payroll', { op: 'get', key: 'desk.note' })).toMatchObject({ present: false });
    expect(await secretAt(deskUrl, 'sk-desk', { op: 'get', key: 'desk.note' })).toMatchObject({ present: true });
  }, 60000);

  it('reads the credential a sign-in kept at an app with auth.tenant, when the token names no tenant', async () => {
    const ledgerUrl = `${server.info.baseUrl}/ledger`;

    expect(await callAt(ledgerUrl, 'sk-ledger', 'read-credential', { key: 'ledger' })).toMatchObject({ present: true });
  }, 60000);
});
