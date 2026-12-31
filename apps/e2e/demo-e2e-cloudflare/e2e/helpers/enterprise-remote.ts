import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

type Json = Record<string, unknown>;

const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as Json;

/**
 * A remote MCP server with an authorization server that redeems ID-JAGs, on a loopback port. It lists and answers by the
 * person of the access token, and keeps in `mixUps` every request that brings one person's token into another's session.
 */
export class EnterpriseRemote {
  readonly mixUps: string[] = [];
  /** The people ID-JAGs were redeemed for, in order. */
  readonly redeemed: string[] = [];
  /** The people whose requests arrived, by JSON-RPC method. */
  readonly calls: string[] = [];
  private readonly tokens = new Map<string, string>();
  private readonly sessions = new Map<string, string>();
  private readonly usedIdJags = new Set<unknown>();
  private server?: Server;

  get origin(): string {
    return `http://127.0.0.1:${(this.server?.address() as AddressInfo).port}`;
  }

  async start(): Promise<void> {
    this.server = createServer(async (request, response) => {
      const body = await textOf(request);
      const { status = 200, headers, json } = this.answer(request, body);
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(json === undefined ? undefined : JSON.stringify(json));
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }

  /** Every token issued so far is refused from now on. */
  endTokens(): void {
    this.tokens.clear();
  }

  private answer(
    request: IncomingMessage,
    body: string,
  ): { status?: number; headers?: Record<string, string>; json?: Json } {
    switch (request.url) {
      case '/.well-known/oauth-protected-resource/mcp':
        return { json: { resource: `${this.origin}/mcp`, authorization_servers: [this.origin] } };
      case '/.well-known/oauth-authorization-server':
        return {
          json: {
            issuer: this.origin,
            token_endpoint: `${this.origin}/token`,
            authorization_grant_profiles_supported: ['urn:ietf:params:oauth:grant-profile:id-jag'],
          },
        };
      case '/token':
        return this.redeem(new URLSearchParams(body));
      case '/mcp':
        return this.mcp(request, body);
      default:
        return { status: 404, json: {} };
    }
  }

  private redeem(form: URLSearchParams) {
    const { sub, aud, client_id: clientId, resource, jti } = claimsOf(String(form.get('assertion')));
    const fits = aud === this.origin && clientId === 'gateway-at-remote' && resource === `${this.origin}/mcp`;
    if (!fits || this.usedIdJags.has(jti)) return { status: 400, json: { error: 'invalid_grant' } };
    this.usedIdJags.add(jti);
    this.redeemed.push(String(sub));
    const token = `remote-token-${this.redeemed.length}`;
    this.tokens.set(token, String(sub));
    return { json: { access_token: token, token_type: 'Bearer', expires_in: 600 } };
  }

  private mcp(request: IncomingMessage, body: string) {
    const person = this.tokens.get(String(request.headers.authorization).replace('Bearer ', ''));
    if (!person) return { status: 401, json: {} };
    const sessionId = request.headers['mcp-session-id'];
    const owner = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined;
    if (owner && owner !== person) this.mixUps.push(`${person} in the session of ${owner}`);
    if (request.method !== 'POST') return { status: request.method === 'DELETE' ? 200 : 405, json: {} };

    const { id, method, params } = JSON.parse(body) as { id?: number; method: string; params?: Json };
    this.calls.push(`${method} ${person}`);
    if (id === undefined) return { status: 202 };
    const headers: Record<string, string> = {};
    if (method === 'initialize') {
      headers['mcp-session-id'] = `remote-session-${this.sessions.size + 1}`;
      this.sessions.set(headers['mcp-session-id'], person);
    }
    const serverInfo = { name: 'remote', version: '1.0.0' };
    const results: Record<string, Json> = {
      initialize: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo },
      'tools/list': { tools: ['whoami', `only-${person}`].map((name) => ({ name, inputSchema: { type: 'object' } })) },
      'tools/call': { content: [{ type: 'text', text: `${person} at the remote: ${String(params?.['name'])}` }] },
    };
    return { headers, json: { jsonrpc: '2.0', id, result: results[method] ?? {} } };
  }
}

async function textOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}
