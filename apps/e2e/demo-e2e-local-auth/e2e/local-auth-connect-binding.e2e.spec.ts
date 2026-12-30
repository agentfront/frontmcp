/**
 * Connect links on a real local-mode server whose authProvidersVault provider `ticketing` has a connect page: opened in
 * any browser, and with `auth.connect.requireSignedInBrowser` only in the browser their user signed in with.
 */
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import { newBrowser, type BrowserFetch } from './browser-fetch';
import { signInWithApiKey } from './sign-in';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-local-auth/src/main.connect-binding.ts';
const CLIENT_ID = 'local-connect-binding-client';
const REDIRECT_URI = 'http://127.0.0.1:9882/callback';

function startServer(env: Record<string, string> = {}): Promise<TestServer> {
  return TestServer.start({
    command: `npx tsx ${SERVER_ENTRY}`,
    project: 'demo-e2e-local-auth',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env,
  });
}

async function signedInClient(baseUrl: string, browser: BrowserFetch, apiKey: string): Promise<McpTestClient> {
  const token = await signInWithApiKey(baseUrl, { clientId: CLIENT_ID, redirectUri: REDIRECT_URI, apiKey, browser });
  return McpTestClient.create({ baseUrl, transport: 'streamable-http', auth: { token } }).buildAndConnect();
}

/** The connect link the model is given for the `ticketing-status` call. */
async function connectLinkFor(client: McpTestClient): Promise<string> {
  const result = await client.tools.call('ticketing-status', {});
  const { authUrl } = result.error?.data as { authUrl: string };
  expect(authUrl).toContain('/oauth/connect?token=');
  return authUrl;
}

function submit(browser: BrowserFetch, baseUrl: string, connectUrl: string, value: string): Promise<Response> {
  const token = new URL(connectUrl).searchParams.get('token') ?? '';
  return browser(`${baseUrl}/oauth/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, value }).toString(),
    redirect: 'manual',
  });
}

describe('a connect link with connect.requireSignedInBrowser: true', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer({ REQUIRE_SIGNED_IN_BROWSER: 'true' });
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('is refused in a browser not signed in, or signed in as another user, and stays usable for its user', async () => {
    const baseUrl = server.info.baseUrl;
    const aliceBrowser = newBrowser();
    const bobBrowser = newBrowser();
    const strangerBrowser = newBrowser();
    const alice = await signedInClient(baseUrl, aliceBrowser, 'sk-test-alice');
    const bob = await signedInClient(baseUrl, bobBrowser, 'sk-test-bob');
    try {
      const connectUrl = await connectLinkFor(alice);

      const strangerPage = await strangerBrowser(connectUrl, { redirect: 'manual' });
      for (let attempt = 1; attempt <= 6; attempt++) {
        expect((await submit(strangerBrowser, baseUrl, connectUrl, 'tk_stranger_0000')).status).toBe(403);
        expect((await submit(bobBrowser, baseUrl, connectUrl, 'tk_bob_b0b0')).status).toBe(403);
      }
      const connected = await submit(aliceBrowser, baseUrl, connectUrl, 'tk_alice_a1ce');

      expect(strangerPage.status).toBe(403);
      expect(await strangerPage.text()).toContain('signed_in_browser_required');
      expect(connected.status).toBe(200);
      const after = await alice.tools.call('ticketing-status', {});
      expect(after.json<{ keyEndsWith: string }>()).toEqual({ keyEndsWith: 'a1ce' });
    } finally {
      await alice.disconnect();
      await bob.disconnect();
    }
  });
});

describe('a connect link without the option', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer();
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('opens in any browser, and the server names the option at startup', async () => {
    const baseUrl = server.info.baseUrl;
    const alice = await signedInClient(baseUrl, newBrowser(), 'sk-test-alice');
    try {
      const connected = await submit(newBrowser(), baseUrl, await connectLinkFor(alice), 'tk_alice_open');

      expect(connected.status).toBe(200);
      expect(server.getLogs().join('\n')).toContain('auth.connect.requireSignedInBrowser');
    } finally {
      await alice.disconnect();
    }
  });
});
