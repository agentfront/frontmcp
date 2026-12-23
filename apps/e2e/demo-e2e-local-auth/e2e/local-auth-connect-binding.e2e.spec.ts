/**
 * Connect links bound to the browser their user signed in with, with an optional confirmation code (#1694), on a real
 * local-mode server whose authProvidersVault provider `ticketing` has a connect page.
 */
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import { newBrowser, type BrowserFetch } from './browser-fetch';
import { signInWithApiKey } from './sign-in';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-local-auth/src/main.connect-binding.ts';
const CLIENT_ID = 'local-connect-binding-client';
const REDIRECT_URI = 'http://127.0.0.1:9882/callback';
const URL_ELICITATION = { elicitation: { form: {}, url: {} } };

interface ConnectAnswerData {
  authUrl?: string;
  elicitations?: Array<{ url: string; message: string }>;
}

function startServer(env: Record<string, string> = {}): Promise<TestServer> {
  return TestServer.start({
    command: `npx tsx ${SERVER_ENTRY}`,
    project: 'demo-e2e-local-auth',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env,
  });
}

async function signedInClient(
  baseUrl: string,
  browser: BrowserFetch,
  apiKey: string,
  capabilities?: Record<string, unknown>,
): Promise<McpTestClient> {
  const token = await signInWithApiKey(baseUrl, { clientId: CLIENT_ID, redirectUri: REDIRECT_URI, apiKey, browser });
  const builder = McpTestClient.create({ baseUrl, transport: 'streamable-http', auth: { token } });
  return (capabilities ? builder.withCapabilities(capabilities) : builder).buildAndConnect();
}

/** The connect link the model is given for the `ticketing-status` call of a client without URL elicitation. */
async function connectLinkFor(client: McpTestClient): Promise<string> {
  const result = await client.tools.call('ticketing-status', {});
  expect(result.isError).toBe(true);
  const authUrl = (result.raw._meta as ConnectAnswerData | undefined)?.authUrl ?? '';
  expect(authUrl).toContain('/oauth/connect?token=');
  return authUrl;
}

/** One raw 2026-07-28 request (no session), signed in with a bearer token. */
async function call20260728(
  baseUrl: string,
  token: string,
  params: Record<string, unknown>,
  capabilities: Record<string, unknown> = URL_ELICITATION,
): Promise<{ result?: Record<string, unknown>; error?: { code: number } }> {
  const response = await fetch(baseUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': String(params['name']),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': capabilities,
          'io.modelcontextprotocol/clientInfo': { name: 'connect-binding-e2e', version: '1.0.0' },
        },
      },
    }),
  });
  const text = (await response.text()).trim();
  const frames = text.startsWith('event:') || text.startsWith('data:') ? text.split(/\r?\n/) : [];
  const last = frames.filter((line) => line.startsWith('data:')).pop();
  return JSON.parse(last ? last.slice('data:'.length) : text);
}

/** The input of the confirmation code on a connect page, named after the link. */
const CODE_INPUT = /<input[^>]* name="(confirmationCode-[^"]+)"/;

async function submit(
  browser: BrowserFetch,
  baseUrl: string,
  connectUrl: string,
  value: string,
  confirmationCode?: string,
): Promise<Response> {
  const token = new URL(connectUrl).searchParams.get('token') ?? '';
  const form: Record<string, string> = { token, value };
  if (confirmationCode !== undefined) {
    const page = await (await browser(connectUrl, { redirect: 'manual' })).text();
    form[CODE_INPUT.exec(page)?.[1] ?? ''] = confirmationCode;
  }
  return browser(`${baseUrl}/oauth/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    redirect: 'manual',
  });
}

describe('a connect link bound to the signed-in browser (default in local mode)', () => {
  let server: TestServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = await startServer();
    baseUrl = server.info.baseUrl;
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('is refused in a browser not signed in, or signed in as another user, and stays usable for its user', async () => {
    const aliceBrowser = newBrowser();
    const bobBrowser = newBrowser();
    const strangerBrowser = newBrowser();
    const alice = await signedInClient(baseUrl, aliceBrowser, 'sk-test-alice');
    const bob = await signedInClient(baseUrl, bobBrowser, 'sk-test-bob');
    try {
      const connectUrl = await connectLinkFor(alice);

      const strangerPage = await strangerBrowser(connectUrl, { redirect: 'manual' });
      const bobPage = await bobBrowser(connectUrl, { redirect: 'manual' });
      for (let attempt = 1; attempt <= 6; attempt++) {
        expect((await submit(strangerBrowser, baseUrl, connectUrl, 'tk_stranger_0000')).status).toBe(403);
        expect((await submit(bobBrowser, baseUrl, connectUrl, 'tk_bob_b0b0')).status).toBe(403);
      }
      const alicePage = await aliceBrowser(connectUrl, { redirect: 'manual' });
      const connected = await submit(aliceBrowser, baseUrl, connectUrl, 'tk_alice_a1ce');

      expect(strangerPage.status).toBe(403);
      expect(await strangerPage.text()).toContain('signed_in_browser_required');
      expect(bobPage.status).toBe(403);
      expect(alicePage.status).toBe(200);
      expect(connected.status).toBe(200);
      expect(await connected.text()).toContain('is now connected');
      const after = await alice.tools.call('ticketing-status', {});
      expect(after.json<{ keyEndsWith: string }>()).toEqual({ keyEndsWith: 'a1ce' });
      expect((await bob.tools.call('ticketing-status', {})).isError).toBe(true);
    } finally {
      await alice.disconnect();
      await bob.disconnect();
    }
  });

  it("is signed as a 2.0 link, a kind a 1.x server, which checks no browser, doesn't accept", async () => {
    const bob = await signedInClient(baseUrl, newBrowser(), 'sk-test-bob');
    try {
      const token = new URL(await connectLinkFor(bob)).searchParams.get('token') ?? '';
      const signed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as { data: { kind: string } };

      expect(signed.data.kind).toBe('authproviders-connect.v2');
    } finally {
      await bob.disconnect();
    }
  });
});

describe('a connect link with connect.requireSignedInBrowser: false and confirmationCode: false', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer({ REQUIRE_SIGNED_IN_BROWSER: 'false', CONFIRMATION_CODE: 'false' });
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('opens in any browser and asks for no code', async () => {
    const baseUrl = server.info.baseUrl;
    const strangerBrowser = newBrowser();
    const alice = await signedInClient(baseUrl, newBrowser(), 'sk-test-alice');
    try {
      const connectUrl = await connectLinkFor(alice);

      const page = await strangerBrowser(connectUrl, { redirect: 'manual' });
      const connected = await submit(strangerBrowser, baseUrl, connectUrl, 'tk_alice_open');

      expect(page.status).toBe(200);
      expect(await connected.text()).toContain('is now connected');
    } finally {
      await alice.disconnect();
    }
  });
});

describe('a connect link with connect.requireSignedInBrowser: false alone', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer({ REQUIRE_SIGNED_IN_BROWSER: 'false' });
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('opens in any browser and asks for the code its URL elicitation shows', async () => {
    const baseUrl = server.info.baseUrl;
    const browser = newBrowser();
    const alice = await signedInClient(baseUrl, newBrowser(), 'sk-test-alice', URL_ELICITATION);
    try {
      const refused = await alice.tools.call('ticketing-status', {});
      const asked = (refused.error?.data as ConnectAnswerData | undefined)?.elicitations?.[0];
      const code = asked?.message.match(/confirmation code: (\S+)$/)?.[1] ?? '';
      const page = await browser(asked?.url ?? '', { redirect: 'manual' });

      expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
      expect(await page.text()).toMatch(CODE_INPUT);
      expect(await (await submit(browser, baseUrl, asked?.url ?? '', 'tk_alice_c0d3', code)).text()).toContain(
        'is now connected',
      );
    } finally {
      await alice.disconnect();
    }
  });
});

describe('a connect link with authProvidersVault.confirmationCode', () => {
  let server: TestServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = await startServer({ CONFIRMATION_CODE: 'true' });
    baseUrl = server.info.baseUrl;
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  async function askedPage(client: McpTestClient): Promise<{ url: string; code: string }> {
    const refused = await client.tools.call('ticketing-status', {});
    expect(refused.error?.code).toBe(-32042);
    const asked = (refused.error?.data as ConnectAnswerData | undefined)?.elicitations?.[0];
    const code = asked?.message.match(/confirmation code: (\S+)$/)?.[1] ?? '';
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    return { url: asked?.url ?? '', code };
  }

  it('shows the code with the URL elicitation, and the page takes a value only with it', async () => {
    const browser = newBrowser();
    const alice = await signedInClient(baseUrl, browser, 'sk-test-alice', URL_ELICITATION);
    try {
      const { url, code } = await askedPage(alice);

      const page = await browser(url, { redirect: 'manual' });
      const wrong = await submit(browser, baseUrl, url, 'tk_alice_c0de', 'AAAA-AAAA');
      const right = await submit(browser, baseUrl, url, 'tk_alice_c0de', code);

      expect(await page.text()).toMatch(CODE_INPUT);
      expect(await wrong.text()).toContain('The confirmation code does not match this link.');
      expect(await right.text()).toContain('is now connected');
      const retried = await alice.tools.call('ticketing-status', {});
      expect(retried.json<{ keyEndsWith: string }>()).toEqual({ keyEndsWith: 'c0de' });
    } finally {
      await alice.disconnect();
    }
  });

  it('counts a wrong code as one of the five attempts', async () => {
    const browser = newBrowser();
    const bob = await signedInClient(baseUrl, browser, 'sk-test-bob', URL_ELICITATION);
    try {
      const { url, code } = await askedPage(bob);
      for (let attempt = 1; attempt <= 5; attempt++) {
        await submit(browser, baseUrl, url, 'tk_bob_b0b0', `WRNG-000${attempt}`);
      }

      expect(await (await submit(browser, baseUrl, url, 'tk_bob_b0b0', code)).text()).toContain('tried too many times');
    } finally {
      await bob.disconnect();
    }
  });

  it("isn't asked for by the link a client without URL-mode elicitation gives the model", async () => {
    const browser = newBrowser();
    const bob = await signedInClient(baseUrl, browser, 'sk-test-bob');
    try {
      const result = await bob.tools.call('ticketing-status', {});
      const connectUrl = await connectLinkFor(bob);

      expect(JSON.stringify(result.raw)).not.toMatch(/confirmation code/i);
      expect(await (await browser(connectUrl, { redirect: 'manual' })).text()).not.toContain('confirmationCode');
    } finally {
      await bob.disconnect();
    }
  });

  it('gives a 2026-07-28 retry that carries the answer to its URL elicitation a link that asks for no code', async () => {
    const browser = newBrowser();
    const token = await signInWithApiKey(baseUrl, {
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      apiKey: 'sk-test-bob',
      browser,
    });
    const first = await call20260728(baseUrl, token, { name: 'ticketing-status', arguments: {} });

    const retry = await call20260728(baseUrl, token, {
      name: 'ticketing-status',
      arguments: {},
      inputResponses: { 'connect-ticketing': { action: 'accept', content: {} } },
      requestState: first.result?.['requestState'],
    });
    const connectUrl = String((retry.result?.['_meta'] as ConnectAnswerData | undefined)?.authUrl);

    expect(retry.result?.['isError']).toBe(true);
    expect(JSON.stringify(retry.result)).not.toMatch(/confirmation code/i);
    expect(await (await browser(connectUrl, { redirect: 'manual' })).text()).not.toContain('confirmationCode');
    expect(await (await submit(browser, baseUrl, connectUrl, 'tk_bob_r3tr')).text()).toContain('is now connected');
  });
});

describe('a connect link of a user in a tenant (auth.tenant)', () => {
  let server: TestServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = await startServer({ TENANT: 'true' });
    baseUrl = server.info.baseUrl;
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('is refused in a browser signed in as the same subject in another tenant', async () => {
    const tenantABrowser = newBrowser();
    const tenantBBrowser = newBrowser();
    const inTenantA = await signedInClient(baseUrl, tenantABrowser, 'sk-tenant-a');
    const inTenantB = await signedInClient(baseUrl, tenantBBrowser, 'sk-tenant-b');
    try {
      const connectUrl = await connectLinkFor(inTenantB);

      const pageInTenantA = await tenantABrowser(connectUrl, { redirect: 'manual' });
      const plantedInTenantA = await submit(tenantABrowser, baseUrl, connectUrl, 'tk_planted_0000');
      const connected = await submit(tenantBBrowser, baseUrl, connectUrl, 'tk_tenant_b0b0');

      expect(pageInTenantA.status).toBe(403);
      expect(plantedInTenantA.status).toBe(403);
      expect(await connected.text()).toContain('is now connected');
      expect((await inTenantB.tools.call('ticketing-status', {})).json<{ keyEndsWith: string }>()).toEqual({
        keyEndsWith: 'b0b0',
      });
      expect((await inTenantA.tools.call('ticketing-status', {})).isError).toBe(true);
    } finally {
      await inTenantA.disconnect();
      await inTenantB.disconnect();
    }
  });
});

describe('a connect link with confirmationCode on a server that binds no link to a browser', () => {
  let server: TestServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = await startServer({ REQUIRE_SIGNED_IN_BROWSER: 'false', CONFIRMATION_CODE: 'true' });
    baseUrl = server.info.baseUrl;
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('gives a client that shows no elicitation at all no link that skips the code', async () => {
    const alice = await signedInClient(baseUrl, newBrowser(), 'sk-test-alice', {});
    try {
      const result = await alice.tools.call('ticketing-status', {});

      expect(result.isError).toBe(true);
      expect((result.raw._meta as ConnectAnswerData | undefined)?.authUrl).toBeUndefined();
      expect(JSON.stringify(result.raw)).not.toContain('/oauth/connect');
    } finally {
      await alice.disconnect();
    }
  });

  it('shows a client without URL elicitation the code by form, then gives the model a link that needs it (#1849)', async () => {
    const strangerBrowser = newBrowser();
    const carol = await signedInClient(baseUrl, newBrowser(), 'sk-test-carol', { elicitation: { form: {} } });
    const shown: Array<{ mode?: string; message: string }> = [];
    carol.onElicitation(async (request) => {
      shown.push({ mode: request.mode, message: request.message });
      return { action: 'accept', content: {} };
    });
    try {
      const result = await carol.tools.call('ticketing-status', {});
      const connectUrl = (result.raw._meta as ConnectAnswerData | undefined)?.authUrl ?? '';
      const code = shown[0]?.message.match(/confirmation code: ([0-9A-Z]{4}-[0-9A-Z]{4})/)?.[1] ?? '';

      expect(shown).toHaveLength(1);
      expect(shown[0].mode).toBe('form');
      expect(result.isError).toBe(true);
      expect(connectUrl).toContain('/oauth/connect?token=');
      expect(JSON.stringify(result.raw)).not.toContain(code);
      expect(await (await submit(strangerBrowser, baseUrl, connectUrl, 'tk_planted_0000', '')).text()).toContain(
        'The confirmation code does not match this link.',
      );
      expect(await (await submit(strangerBrowser, baseUrl, connectUrl, 'tk_carol_f0rm', code)).text()).toContain(
        'is now connected',
      );
      expect((await carol.tools.call('ticketing-status', {})).json<{ keyEndsWith: string }>()).toEqual({
        keyEndsWith: 'f0rm',
      });
    } finally {
      await carol.disconnect();
    }
  });

  it('takes an accepted code form whose answer carries no content', async () => {
    const frank = await signedInClient(baseUrl, newBrowser(), 'sk-test-frank', { elicitation: { form: {} } });
    let message = '';
    frank.onElicitation(async (request) => {
      message = request.message;
      return { action: 'accept' };
    });
    try {
      const result = await frank.tools.call('ticketing-status', {});
      const connectUrl = (result.raw._meta as ConnectAnswerData | undefined)?.authUrl ?? '';
      const code = message.match(/confirmation code: ([0-9A-Z]{4}-[0-9A-Z]{4})/)?.[1] ?? '';

      expect(code).not.toBe('');
      expect(connectUrl).toContain('/oauth/connect?token=');
      expect(await (await submit(newBrowser(), baseUrl, connectUrl, 'tk_frank_n0ct', code)).text()).toContain(
        'is now connected',
      );
    } finally {
      await frank.disconnect();
    }
  });

  it('gives no link to a client whose user declines the code', async () => {
    const dave = await signedInClient(baseUrl, newBrowser(), 'sk-test-dave', { elicitation: { form: {} } });
    dave.onElicitation(async () => ({ action: 'decline' }));
    try {
      const result = await dave.tools.call('ticketing-status', {});

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.raw)).not.toContain('/oauth/connect');
    } finally {
      await dave.disconnect();
    }
  });

  it('shows a 2026-07-28 client the code by form, and its retry gets the link of that code (#1849)', async () => {
    const browser = newBrowser();
    const token = await signInWithApiKey(baseUrl, {
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URI,
      apiKey: 'sk-test-erin',
      browser,
    });
    const formOnly = { elicitation: { form: {} } };
    const first = await call20260728(baseUrl, token, { name: 'ticketing-status', arguments: {} }, formOnly);
    const [key, asked] = Object.entries(
      first.result?.['inputRequests'] as Record<string, { params: { mode: string; message: string } }>,
    )[0];
    const code = asked.params.message.match(/confirmation code: ([0-9A-Z]{4}-[0-9A-Z]{4})/)?.[1] ?? '';

    const retry = await call20260728(
      baseUrl,
      token,
      {
        name: 'ticketing-status',
        arguments: {},
        inputResponses: { [key]: { action: 'accept', content: {} } },
        requestState: first.result?.['requestState'],
      },
      formOnly,
    );
    const connectUrl = String((retry.result?.['_meta'] as ConnectAnswerData | undefined)?.authUrl);

    expect(asked.params.mode).toBe('form');
    expect(JSON.stringify(first.result)).not.toContain('/oauth/connect');
    expect(retry.result?.['isError']).toBe(true);
    expect(await (await submit(newBrowser(), baseUrl, connectUrl, 'tk_erin_mrtr', code)).text()).toContain(
      'is now connected',
    );
  });

  it('takes a value through the elicited link only with its code, in any browser', async () => {
    const strangerBrowser = newBrowser();
    const bob = await signedInClient(baseUrl, newBrowser(), 'sk-test-bob', URL_ELICITATION);
    try {
      const refused = await bob.tools.call('ticketing-status', {});
      expect(refused.error?.code).toBe(-32042);
      const asked = (refused.error?.data as ConnectAnswerData | undefined)?.elicitations?.[0];
      const code = asked?.message.match(/confirmation code: (\S+)$/)?.[1] ?? '';
      const url = asked?.url ?? '';

      const withoutCode = await submit(strangerBrowser, baseUrl, url, 'tk_planted_0000', '');
      const withCode = await submit(strangerBrowser, baseUrl, url, 'tk_bob_c0de', code);

      expect(await withoutCode.text()).toContain('The confirmation code does not match this link.');
      expect(await withCode.text()).toContain('is now connected');
      expect((await bob.tools.call('ticketing-status', {})).json<{ keyEndsWith: string }>()).toEqual({
        keyEndsWith: 'c0de',
      });
    } finally {
      await bob.disconnect();
    }
  });
});

describe("a connect link of a user whose tenant is the token's audience (auth.tenant: 'aud')", () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer({ TENANT: 'aud' });
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('opens in the browser its user signed in with', async () => {
    const baseUrl = server.info.baseUrl;
    const browser = newBrowser();
    const alice = await signedInClient(baseUrl, browser, 'sk-test-alice');
    try {
      const connectUrl = await connectLinkFor(alice);

      const page = await browser(connectUrl, { redirect: 'manual' });
      const connected = await submit(browser, baseUrl, connectUrl, 'tk_alice_aud0');

      expect(page.status).toBe(200);
      expect(await connected.text()).toContain('is now connected');
      expect((await alice.tools.call('ticketing-status', {})).json<{ keyEndsWith: string }>()).toEqual({
        keyEndsWith: 'aud0',
      });
    } finally {
      await alice.disconnect();
    }
  });
});
