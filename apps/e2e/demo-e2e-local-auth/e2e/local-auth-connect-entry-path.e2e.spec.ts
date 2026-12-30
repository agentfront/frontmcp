/**
 * E2E: the connect link of a missing credential on a server behind a public address with its MCP endpoint at `/mcp`.
 * The user must be able to open the link and send its form.
 */
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';
import { generatePkcePair } from '@frontmcp/utils';

import { browserFetch } from './browser-fetch';

const PUBLIC_URL = 'https://desk.example.com';
const REDIRECT_URI = 'http://127.0.0.1:9877/callback';
const CLIENT_ID = 'connect-entry-path-client';
const API_KEY = 'sk-test-credentials-secret';

describe('the connect link of a server with an entry path E2E', () => {
  let server: TestServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-local-auth/src/main.credentials.ts',
      project: 'demo-e2e-local-auth',
      startupTimeout: 60000,
      env: { ENTRY_PATH: '/mcp', FRONTMCP_PUBLIC_URL: PUBLIC_URL },
    });
    baseUrl = server.info.baseUrl;
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  async function signIn(): Promise<string> {
    const { codeVerifier, codeChallenge } = await generatePkcePair();
    const authorize = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    const page = await (await browserFetch(`${baseUrl}/oauth/authorize?${authorize}`)).text();
    const pendingAuthId = /name="pending_auth_id"\s+value="([^"]+)"/.exec(page)?.[1] ?? '';
    const submitted = await browserFetch(
      `${baseUrl}/oauth/callback?${new URLSearchParams({ pending_auth_id: pendingAuthId, apiKey: API_KEY })}`,
      { redirect: 'manual' },
    );
    const code = new URL(submitted.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const exchanged = await browserFetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        client_id: CLIENT_ID,
        code_verifier: codeVerifier,
      }),
    });
    return ((await exchanged.json()) as { access_token: string }).access_token;
  }

  it('opens, takes the credential, and the tool runs', async () => {
    const client = await McpTestClient.create({
      baseUrl,
      entryPath: '/mcp',
      transport: 'streamable-http',
      auth: { token: await signIn() },
    }).buildAndConnect();
    try {
      const refused = await client.tools.call('gated-globex', {});
      const { authUrl } = refused.error?.data as { authUrl: string };
      expect(authUrl.startsWith(`${PUBLIC_URL}/oauth/connect?token=`)).toBe(true);

      // What a proxy at the public address does
      const page = await browserFetch(authUrl.replace(PUBLIC_URL, baseUrl));
      expect(page.status).toBe(200);
      const action = /<form[^>]* action="([^"]*)"/.exec(await page.text())?.[1] ?? '';
      const connected = await browserFetch(new URL(action, baseUrl), {
        method: 'POST',
        body: new URLSearchParams({ token: new URL(authUrl).searchParams.get('token') ?? '', apiKey: API_KEY }),
      });
      expect(await connected.text()).toContain('connected');

      expect((await client.tools.call('gated-globex', {})).isError).toBe(false);
    } finally {
      await client.disconnect();
    }
  });
});
