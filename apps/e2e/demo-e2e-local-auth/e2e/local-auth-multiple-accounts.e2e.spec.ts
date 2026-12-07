/**
 * Several connected accounts of one user with one provider (#1678), on a real local-mode server: the user connects a
 * work and a personal CRM account on their own connect pages, each tool uses its account, and revoking one leaves the
 * other.
 */
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import { newBrowser, type BrowserFetch } from './browser-fetch';
import { signInWithApiKey } from './sign-in';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-local-auth/src/main.multiple-accounts.ts';
const CLIENT_ID = 'local-multiple-accounts-client';
const REDIRECT_URI = 'http://127.0.0.1:9883/callback';

interface ConnectAnswer {
  authUrl?: string;
  providers?: string[];
}

async function signedInClient(baseUrl: string, browser: BrowserFetch, apiKey: string): Promise<McpTestClient> {
  const token = await signInWithApiKey(baseUrl, { clientId: CLIENT_ID, redirectUri: REDIRECT_URI, apiKey, browser });
  return McpTestClient.create({ baseUrl, transport: 'streamable-http', auth: { token } }).buildAndConnect();
}

/** The answer of a call refused for a missing credential: the providers it names and the connect link. */
async function refusalOf(client: McpTestClient, tool: string): Promise<ConnectAnswer> {
  const result = await client.tools.call(tool, {});
  expect(result.isError).toBe(true);
  return (result.raw._meta as ConnectAnswer | undefined) ?? {};
}

/** Opens a connect link in the browser and submits a value: the page's and the answer's HTML. */
async function connect(
  browser: BrowserFetch,
  baseUrl: string,
  connectUrl: string,
  value: string,
): Promise<{ page: string; answer: Response }> {
  const page = await (await browser(connectUrl, { redirect: 'manual' })).text();
  const token = new URL(connectUrl).searchParams.get('token') ?? '';
  const answer = await browser(`${baseUrl}/oauth/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, value }).toString(),
    redirect: 'manual',
  });
  return { page, answer };
}

describe('several CRM accounts of one user (authProvidersVault connections)', () => {
  let server: TestServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-local-auth',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
    });
    baseUrl = server.info.baseUrl;
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('connects a work and a personal account on pages of their own, and each tool uses its account', async () => {
    const browser = newBrowser();
    const alice = await signedInClient(baseUrl, browser, 'sk-test-alice');
    try {
      const workRefusal = await refusalOf(alice, 'crm-work');
      const work = await connect(browser, baseUrl, workRefusal.authUrl ?? '', 'ck_work_w0rk');
      const personalRefusal = await refusalOf(alice, 'crm-personal');
      const personal = await connect(browser, baseUrl, personalRefusal.authUrl ?? '', 'ck_personal_p3rs');

      expect(workRefusal.providers).toEqual(['crm:work']);
      expect(personalRefusal.providers).toEqual(['crm:personal']);
      expect(work.page).toContain('Connect crm (work)');
      expect(work.answer.status).toBe(200);
      expect(personal.page).toContain('Connect crm (personal)');
      expect(personal.answer.status).toBe(200);
      expect((await alice.tools.call('crm-work', {})).json<{ keyEndsWith: string }>()).toEqual({ keyEndsWith: 'w0rk' });
      expect((await alice.tools.call('crm-personal', {})).json<{ keyEndsWith: string }>()).toEqual({
        keyEndsWith: 'p3rs',
      });
      expect((await refusalOf(alice, 'crm-default')).providers).toEqual(['crm']);
    } finally {
      await alice.disconnect();
    }
  });

  it("revokes one account and keeps the other, and never shows one user's accounts to another", async () => {
    const aliceBrowser = newBrowser();
    const alice = await signedInClient(baseUrl, aliceBrowser, 'sk-test-alice');
    const bob = await signedInClient(baseUrl, newBrowser(), 'sk-test-bob');
    try {
      for (const [tool, value] of [
        ['crm-work', 'ck_work_w0rk'],
        ['crm-personal', 'ck_personal_p3rs'],
      ]) {
        const refusal = await alice.tools.call(tool, {});
        const authUrl = (refusal.raw._meta as ConnectAnswer | undefined)?.authUrl;
        if (refusal.isError && authUrl) await connect(aliceBrowser, baseUrl, authUrl, value);
      }

      const disconnected = await alice.tools.call('crm-disconnect', { account: 'work' });

      expect(disconnected.json<{ revoked: string }>()).toEqual({ revoked: 'work' });
      expect((await refusalOf(alice, 'crm-work')).providers).toEqual(['crm:work']);
      expect((await alice.tools.call('crm-personal', {})).json<{ keyEndsWith: string }>()).toEqual({
        keyEndsWith: 'p3rs',
      });
      expect((await refusalOf(bob, 'crm-personal')).providers).toEqual(['crm:personal']);
      expect((await alice.tools.call('crm-disconnect', { account: 'not:an-id' })).isError).toBe(true);
    } finally {
      await alice.disconnect();
      await bob.disconnect();
    }
  });
});
