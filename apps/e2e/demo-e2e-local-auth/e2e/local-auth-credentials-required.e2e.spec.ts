/**
 * What a caller missing a credential sees (#1704 D4), over real sessions against the `auth.mode: 'local'` credentials
 * server (main.credentials.ts), where `gated-globex` needs a `globex` credential no sign-in stores:
 *   - a client without URL-mode elicitation gets an isError result telling the model what to ask the user, with the
 *     connect link in the text and `_meta.authUrl` (never -32001);
 *   - a 2025-11-25 client that declared URL-mode elicitation gets -32042 listing the connect page, opens it, and the
 *     retry runs;
 *   - a 2026-07-28 request that declares URL-mode elicitation gets an `input_required` result asking to open it;
 *   - a tool that passes the error to `this.fail()` answers the same;
 *   - an anonymous caller is told to sign in, with no link (none works before sign-in).
 */
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import { browserFetch } from './browser-fetch';
import { signInWithApiKey } from './sign-in';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-local-auth/src/main.credentials.ts';
const CLIENT_ID = 'local-credentials-required-client';
const REDIRECT_URI = 'http://127.0.0.1:9881/callback';
const API_KEY = 'sk-test-credentials-secret';

interface CredentialsRequiredData {
  code?: string;
  tool?: string;
  providers?: string[];
  authUrl?: string;
  signInRequired?: boolean;
  elicitations?: Array<{ mode: string; elicitationId: string; url: string; message: string }>;
}

const URL_ELICITATION = { elicitation: { form: {}, url: {} } };

/** One raw 2026-07-28 request (no session), signed in with a bearer token. */
async function call20260728(
  baseUrl: string,
  token: string,
  method: string,
  params: Record<string, unknown>,
  clientCapabilities: Record<string, unknown>,
): Promise<{ result?: Record<string, any>; error?: { code: number; message: string; data?: any } }> {
  const response = await fetch(baseUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof params['name'] === 'string' ? { 'mcp-name': params['name'] as string } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': clientCapabilities,
          'io.modelcontextprotocol/clientInfo': { name: 'local-auth-e2e', version: '1.0.0' },
        },
      },
    }),
  });
  const text = (await response.text()).trim();
  const frames = text.startsWith('event:') || text.startsWith('data:') ? text.split(/\r?\n/) : [];
  const last = frames.filter((line) => line.startsWith('data:')).pop();
  return JSON.parse(last ? last.slice('data:'.length) : text);
}

async function connectThroughPage(baseUrl: string, connectUrl: string): Promise<void> {
  const connectToken = new URL(connectUrl).searchParams.get('token') ?? '';
  const submit = await browserFetch(`${baseUrl}/oauth/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: connectToken, apiKey: API_KEY }).toString(),
    redirect: 'manual',
  });
  expect(submit.status).toBe(200);
}

async function anonymousToken(baseUrl: string): Promise<string> {
  const response = await browserFetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'anonymous', client_id: CLIENT_ID }).toString(),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { access_token: string }).access_token;
}

describe('LOCAL-mode credentials-required answer', () => {
  let server: TestServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-local-auth',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: { ALLOW_ANONYMOUS: 'true' },
    });
    baseUrl = server.info.baseUrl;
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  async function signInToken(): Promise<string> {
    return signInWithApiKey(baseUrl, { clientId: CLIENT_ID, redirectUri: REDIRECT_URI, apiKey: API_KEY });
  }

  async function signedInClient(capabilities?: Record<string, unknown>): Promise<McpTestClient> {
    const token = await signInToken();
    const builder = McpTestClient.create({ baseUrl, transport: 'streamable-http', auth: { token } });
    return (capabilities ? builder.withCapabilities(capabilities) : builder).buildAndConnect();
  }

  it.each([['gated-globex'], ['fail-without-globex']])(
    'answers %s with an isError result that tells the model what to ask the user, never -32001',
    async (tool) => {
      const client = await signedInClient();
      try {
        const result = await client.tools.call(tool, {});

        expect(result.isError).toBe(true);
        const text = result.text() ?? '';
        expect(text).toMatch(/^Connect globex to use \S+: http:\/\/\S+\/oauth\/connect\?token=/);
        const meta = (result.raw as { _meta?: CredentialsRequiredData })._meta;
        expect(meta).toEqual(expect.objectContaining({ code: 'TOOL_CREDENTIALS_REQUIRED', providers: ['globex'] }));
        expect(meta?.authUrl).toContain('/oauth/connect?token=');
        expect(text).toContain(meta?.authUrl ?? 'no link');
        expect(meta).not.toHaveProperty('auth_url');
      } finally {
        await client.disconnect();
      }
    },
  );

  it.each([['gated-globex'], ['fail-without-globex']])(
    'answers %s to a 2025-11-25 client that declared URL-mode elicitation with -32042, and the retry runs once connected',
    async (tool) => {
      const client = await signedInClient(URL_ELICITATION);
      const asked: unknown[] = [];
      client.onElicitation(async (request) => {
        asked.push(request);
        return { action: 'accept' };
      });
      try {
        const refused = await client.tools.call(tool, {});

        expect(refused.error?.code).toBe(-32042);
        const data = refused.error?.data as CredentialsRequiredData | undefined;
        expect(data?.code).toBe('TOOL_CREDENTIALS_REQUIRED');
        expect(data?.elicitations).toEqual([
          {
            mode: 'url',
            elicitationId: expect.any(String),
            url: expect.stringContaining('/oauth/connect?token='),
            message: expect.stringMatching(/^Connect globex to continue: tool "\S+" needs it\.$/),
          },
        ]);
        // The page is in the error: nothing is asked in band
        expect(asked).toEqual([]);

        await connectThroughPage(baseUrl, data?.elicitations?.[0]?.url ?? '');
        const retried = await client.tools.call(tool, {});
        expect(retried.isError).toBe(false);
        expect(retried.json<{ ok: boolean; provider: string }>()).toEqual({ ok: true, provider: 'globex' });
      } finally {
        await client.disconnect();
      }
    },
  );

  it('answers a 2026-07-28 request that declares URL-mode elicitation with an input_required URL elicitation', async () => {
    const token = await signInToken();

    const first = await call20260728(
      baseUrl,
      token,
      'tools/call',
      { name: 'gated-globex', arguments: {} },
      URL_ELICITATION,
    );

    expect(first.error).toBeUndefined();
    expect(first.result?.['resultType']).toBe('input_required');
    const inputRequests = first.result?.['inputRequests'] as Record<
      string,
      { method: string; params: Record<string, unknown> }
    >;
    expect(Object.keys(inputRequests)).toEqual(['connect-globex']);
    expect(inputRequests['connect-globex']).toEqual({
      method: 'elicitation/create',
      params: expect.objectContaining({ mode: 'url', url: expect.stringContaining('/oauth/connect?token=') }),
    });
  });

  it('answers a 2026-07-28 retry the user declined with the isError result, not another question', async () => {
    const token = await signInToken();
    const first = await call20260728(
      baseUrl,
      token,
      'tools/call',
      { name: 'gated-globex', arguments: {} },
      URL_ELICITATION,
    );

    const retry = await call20260728(
      baseUrl,
      token,
      'tools/call',
      {
        name: 'gated-globex',
        arguments: {},
        inputResponses: { 'connect-globex': { action: 'decline' } },
        requestState: first.result?.['requestState'],
      },
      URL_ELICITATION,
    );

    expect(retry.error).toBeUndefined();
    expect(retry.result).toEqual(
      expect.objectContaining({
        isError: true,
        _meta: expect.objectContaining({ code: 'TOOL_CREDENTIALS_REQUIRED', providers: ['globex'] }),
      }),
    );
  });

  it('answers a 2026-07-28 request without URL-mode elicitation with the isError result', async () => {
    const token = await signInToken();

    const answer = await call20260728(baseUrl, token, 'tools/call', { name: 'gated-globex', arguments: {} }, {});

    expect(answer.error).toBeUndefined();
    expect(answer.result?.['isError']).toBe(true);
    expect(answer.result?.['content']?.[0]?.text).toMatch(/^Connect globex to use \S+: http/);
  });

  it('tells an anonymous caller to sign in, with no connect link, even when it takes URL-mode elicitation', async () => {
    const client = await McpTestClient.create({
      baseUrl,
      transport: 'streamable-http',
      auth: { token: await anonymousToken(baseUrl) },
    })
      .withCapabilities(URL_ELICITATION)
      .buildAndConnect();
    try {
      const result = await client.tools.call('gated-globex', {});

      expect(result.isError).toBe(true);
      expect(result.text()).toBe('Sign in to this server, then connect globex to use Credentials:gated-globex.');
      const meta = (result.raw as { _meta?: CredentialsRequiredData })._meta;
      expect(meta).toEqual(
        expect.objectContaining({ tool: 'Credentials:gated-globex', providers: ['globex'], signInRequired: true }),
      );
      expect(meta?.authUrl).toBeUndefined();
    } finally {
      await client.disconnect();
    }
  });
});
