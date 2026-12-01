import { expect, MockOAuthServer, TestTokenFactory } from '@frontmcp/testing';

/** A framework's request entry, as the framework calls the recipe's route files. */
export type FrameworkFetch = (request: Request) => Promise<Response>;

const ORIGIN = 'http://localhost';
const AUDIENCE = 'web-frameworks-demo';
const STATELESS_PROTOCOL = '2026-07-28';

interface JsonRpcReply {
  result?: { structuredContent?: { sum?: number }; [key: string]: unknown };
}

async function readJsonRpc(response: Response): Promise<JsonRpcReply> {
  const text = await response.text();
  if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) return JSON.parse(text);
  const dataLines = text.split('\n').filter((line) => line.startsWith('data:'));
  return JSON.parse(dataLines[dataLines.length - 1].slice('data:'.length));
}

function mcpPost(token: string | undefined, body: object, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...body }),
  });
}

/** The checks every recipe passes: auth discovery, Streamable HTTP, a 2026-07-28 request and the fetch routes. */
export function describeRecipe(framework: string, frameworkFetch: FrameworkFetch): void {
  describe(`${framework} recipe`, () => {
    const tokenFactory = new TestTokenFactory();
    const oauthServer = new MockOAuthServer(tokenFactory);
    let token: string;

    beforeAll(async () => {
      const { issuer } = await oauthServer.start();
      process.env['IDP_PROVIDER_URL'] = issuer;
      process.env['IDP_EXPECTED_AUDIENCE'] = AUDIENCE;
      token = await tokenFactory.createTestToken({ sub: 'user-42', iss: issuer, aud: AUDIENCE });
    });

    afterAll(() => oauthServer.stop());

    it('refuses a call without a token and serves the resource metadata it points to', async () => {
      const refused = await frameworkFetch(mcpPost(undefined, { id: 1, method: 'tools/list' }));
      const challenge = refused.headers.get('www-authenticate') ?? '';
      const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];

      expect(refused.status).toBe(401);
      expect(metadataUrl).toBe(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);

      const metadata = await frameworkFetch(new Request(metadataUrl as string));
      expect(metadata.status).toBe(200);
      expect((await metadata.json()).resource).toBe(`${ORIGIN}/mcp`);
    });

    it('serves Streamable HTTP without a session: initialize, then tools/call', async () => {
      const initialized = await frameworkFetch(
        mcpPost(token, {
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'recipe-e2e', version: '1' } },
        }),
      );
      expect(initialized.status).toBe(200);
      expect(initialized.headers.get('mcp-session-id')).toBeNull();
      expect((await readJsonRpc(initialized)).result?.['serverInfo']).toMatchObject({ name: 'web-frameworks-demo' });

      const versionHeader = { 'mcp-protocol-version': '2025-11-25' };
      const acknowledged = await frameworkFetch(mcpPost(token, { method: 'notifications/initialized' }, versionHeader));
      const called = await frameworkFetch(
        mcpPost(
          token,
          { id: 2, method: 'tools/call', params: { name: 'add', arguments: { a: 2, b: 3 } } },
          versionHeader,
        ),
      );

      expect(acknowledged.status).toBe(202);
      expect((await readJsonRpc(called)).result?.structuredContent).toEqual({ sum: 5 });
    });

    it('answers a 2026-07-28 stateless tools/call with no session', async () => {
      const called = await frameworkFetch(
        mcpPost(
          token,
          {
            id: 3,
            method: 'tools/call',
            params: {
              name: 'add',
              arguments: { a: 40, b: 2 },
              _meta: {
                'io.modelcontextprotocol/protocolVersion': STATELESS_PROTOCOL,
                'io.modelcontextprotocol/clientCapabilities': {},
                'io.modelcontextprotocol/clientInfo': { name: 'recipe-e2e', version: '1' },
              },
            },
          },
          { 'mcp-protocol-version': STATELESS_PROTOCOL, 'mcp-method': 'tools/call', 'mcp-name': 'add' },
        ),
      );

      expect(called.status).toBe(200);
      expect(called.headers.get('mcp-session-id')).toBeNull();
      expect((await readJsonRpc(called)).result?.structuredContent).toEqual({ sum: 42 });
    });

    it('serves fetch routes, public and behind the MCP auth', async () => {
      const status = await frameworkFetch(new Request(`${ORIGIN}/mcp/status`));
      const anonymous = await frameworkFetch(new Request(`${ORIGIN}/mcp/me`));
      const signedIn = await frameworkFetch(
        new Request(`${ORIGIN}/mcp/me`, { headers: { authorization: `Bearer ${token}` } }),
      );

      expect(await status.json()).toEqual({ status: 'ok' });
      expect(anonymous.status).toBe(401);
      expect(await signedIn.json()).toEqual({ sub: 'user-42' });
    });
  });
}
