import { randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';

import { createMcpHandler, McpServer, type AuthInfo, type McpRequestContext } from '@modelcontextprotocol/server';
import { createLocalJWKSet, createRemoteJWKSet, decodeJwt, jwtVerify, type JSONWebKeySet, type JWTPayload } from 'jose';

import type { IdentityProvider } from '../../src/idp';

const ID_JAG_PROFILE = 'urn:ietf:params:oauth:grant-profile:id-jag';
const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

/** A request as it arrived. */
export interface PeerRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A client registered at the authorization server, with a secret or with public keys. */
export interface PeerClient {
  secret?: string;
  jwks?: JSONWebKeySet;
  scopes: string[];
}

/** Whom an access token names. */
export interface PeerCaller {
  sub: string;
  tenant?: string;
  scopes: string[];
}

interface Answer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

class Refusal extends Error {
  constructor(
    readonly error: string,
    readonly status = 400,
  ) {
    super(error);
  }
}

/**
 * An MCP server and its authorization server that have no code of FrontMCP: the official server SDK and `jose`, each on
 * an origin of its own. They keep what they were sent, and a test decides what they publish and how they answer.
 */
export class RemotePeer {
  /** What it publishes, by address. `publish` fills in the usual documents. */
  readonly documents = new Map<string, unknown>();
  /** Every request to either origin, oldest first. */
  sent: PeerRequest[] = [];
  /** The access tokens issued so far. */
  readonly tokens = new Map<string, PeerCaller>();
  readonly clients = new Map<string, PeerClient>();
  /** The `WWW-Authenticate` of a 401 for a call without a valid token. */
  challenge = 'Bearer';
  /** The answer to every tool call with a valid token, instead of the tool's. */
  toolAnswer: Answer | undefined;
  /** How many of the next requests for its tools it is too busy to answer (HTTP 503). */
  busyToolLists = 0;
  /** The OAuth error the token endpoint answers with. */
  tokenError: string | undefined;
  /** The tools a caller has besides `whoami`. */
  toolsOf: (caller: PeerCaller) => string[] = () => [];
  issuer = '';
  /** Where the token endpoint is: `publish` names it. */
  tokenPath = '/token';
  /** Where the authorization server is, unless it shares the origin of the MCP server. */
  asOrigin = '';
  mcpOrigin = '';

  private readonly usedAssertions = new Set<string>();
  private readonly servers: Server[] = [];
  private readonly mcp = createMcpHandler((context) => this.serverFor(context));

  private constructor(private readonly idp: IdentityProvider) {}

  static async start(idp: IdentityProvider): Promise<RemotePeer> {
    const peer = new RemotePeer(idp);
    peer.asOrigin = await peer.serve();
    peer.mcpOrigin = await peer.serve();
    peer.publish();
    return peer;
  }

  get url(): string {
    return `${this.mcpOrigin}/mcp`;
  }

  get resourceMetadata(): object {
    return { resource: this.url, authorization_servers: [this.issuer] };
  }

  /** The metadata of the authorization server, with these members replaced. */
  metadata(overrides: object = {}): Record<string, unknown> {
    return {
      issuer: this.issuer,
      token_endpoint: `${new URL(this.issuer).origin}${this.tokenPath}`,
      response_types_supported: ['code'],
      grant_types_supported: ['client_credentials', JWT_BEARER],
      authorization_grant_profiles_supported: [ID_JAG_PROFILE],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'private_key_jwt'],
      token_endpoint_auth_signing_alg_values_supported: ['ES256'],
      ...overrides,
    };
  }

  /**
   * Publish the usual documents and nothing else, forget what was sent, and answer as usual. The authorization server is
   * at `issuerPath` on its own origin, or on that of the MCP server.
   */
  publish({ metadata = {}, issuerPath = '', sharesOrigin = false } = {}): void {
    const origin = sharesOrigin ? this.mcpOrigin : this.asOrigin;
    this.issuer = `${origin}${issuerPath}`;
    this.documents.clear();
    this.documents.set(`${origin}/.well-known/oauth-authorization-server${issuerPath}`, this.metadata(metadata));
    this.documents.set(`${this.mcpOrigin}/.well-known/oauth-protected-resource/mcp`, this.resourceMetadata);
    this.sent = [];
    this.challenge = 'Bearer';
    this.toolAnswer = this.tokenError = undefined;
    this.busyToolLists = 0;
  }

  /** The addresses that were asked for a document, in order. */
  asked = () => this.sent.filter(({ method }) => method === 'GET').map(({ url }) => url);

  /** The token requests, as their forms. */
  tokenRequests = () => this.postedTo('/token').map(({ body }) => new URLSearchParams(body));

  /** The JSON-RPC messages the MCP server was sent, or those of one method. */
  messages(method?: string): Array<{ method: string; params?: Record<string, unknown> }> {
    const all = this.postedTo('/mcp').map(({ body }) => JSON.parse(body));
    return all.filter((message) => method === undefined || message.method === method);
  }

  private postedTo(path: string): PeerRequest[] {
    return this.sent.filter(({ method, url }) => method === 'POST' && new URL(url).pathname === path);
  }

  async stop(): Promise<void> {
    await this.mcp.close();
    for (const server of this.servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  private async serve(): Promise<string> {
    const server = createServer((request, response) => {
      void this.answer(request)
        .then((answer) => write(response, answer))
        .catch(() => response.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  private async answer(incoming: IncomingMessage): Promise<Answer | Response> {
    const request = await readRequest(incoming);
    this.sent.push(request);
    if (request.url === this.url) return this.answerMcp(request);
    if (request.method === 'POST' && new URL(request.url).pathname === this.tokenPath) return this.answerToken(request);
    const document = this.documents.get(request.url);
    return document === undefined ? { status: 404 } : { status: 200, body: document };
  }

  private async answerToken(request: PeerRequest): Promise<Answer> {
    try {
      return { status: 200, body: await this.token(request) };
    } catch (error) {
      const refusal = error instanceof Refusal ? error : new Refusal('invalid_grant');
      return { status: refusal.status, body: { error: refusal.error } };
    }
  }

  private async token({ body, headers }: PeerRequest): Promise<object> {
    if (this.tokenError) throw new Refusal(this.tokenError);
    const form = new URLSearchParams(body);
    const { clientId, client } = await this.authenticate(form, headers.authorization);
    if (form.get('resource') !== this.url) throw new Refusal('invalid_target');
    const grant = form.get('grant_type');
    if (grant !== 'client_credentials' && grant !== JWT_BEARER) throw new Refusal('unsupported_grant_type');
    const person = grant === JWT_BEARER ? await this.personOf(form.get('assertion') ?? '', clientId) : undefined;
    const scopes = String(person?.['scope'] ?? form.get('scope') ?? client.scopes.join(' ')).split(' ');
    if (scopes.some((scope) => !client.scopes.includes(scope))) throw new Refusal('invalid_scope');
    const token = `token-${randomUUID()}`;
    this.tokens.set(token, {
      sub: person?.sub ?? `client:${clientId}`,
      tenant: person?.['tenant'] as string | undefined,
      scopes,
    });
    return { access_token: token, token_type: 'Bearer', expires_in: 90, scope: scopes.join(' ') };
  }

  /** The client of a token request, which authenticates in one way that the metadata lists. */
  private async authenticate(form: URLSearchParams, authorization: string | undefined) {
    const [basicId, basicSecret] = basicPair(authorization);
    const ways = {
      client_secret_basic: authorization !== undefined,
      client_secret_post: form.has('client_secret'),
      private_key_jwt: form.has('client_assertion'),
    };
    const used = Object.entries(ways).filter(([, isUsed]) => isUsed);
    const [way] = used[0] ?? [];
    if (used.length !== 1 || !this.takes(String(way))) {
      throw new Refusal('invalid_client', 401);
    }
    const assertion = form.get('client_assertion') ?? '';
    // `client_id` is optional beside an assertion, which names the client itself (RFC 7521, section 4.2)
    const clientId = basicId ?? form.get('client_id') ?? decodeJwt(assertion).sub ?? '';
    const client = this.clients.get(clientId);
    const isKnown =
      way === 'private_key_jwt'
        ? await this.isSigned(assertion, clientId, client?.jwks)
        : client?.secret !== undefined && client.secret === (basicSecret ?? form.get('client_secret'));
    if (!client || !isKnown) throw new Refusal('invalid_client', 401);
    return { clientId, client };
  }

  /** Whether the published metadata lists this way to authenticate. */
  private takes(way: string): boolean {
    const documents = [...this.documents.values()] as Array<{ token_endpoint_auth_methods_supported?: string[] }>;
    return documents.some((document) => document.token_endpoint_auth_methods_supported?.includes(way));
  }

  /** Whether a client assertion is right for this server alone, short-lived and new (RFC 10070, section 4). */
  private async isSigned(assertion: string, clientId: string, jwks: JSONWebKeySet | undefined): Promise<boolean> {
    if (!jwks) return false;
    const { payload } = await jwtVerify(assertion, createLocalJWKSet(jwks), {
      issuer: clientId,
      subject: clientId,
      typ: 'client-authentication+jwt',
      requiredClaims: ['iat', 'exp', 'jti'],
    }).catch(() => ({ payload: undefined }));
    if (!payload || payload.aud !== this.issuer || Number(payload.exp) - Number(payload.iat) > 300) return false;
    return this.isNew(payload);
  }

  /** The person an ID-JAG of the identity provider names, for this client at this server. */
  private async personOf(idJag: string, clientId: string): Promise<JWTPayload> {
    const { payload } = await jwtVerify(idJag, createRemoteJWKSet(new URL(`${this.idp.issuer}/jwks`)), {
      issuer: this.idp.issuer,
      audience: this.issuer,
      typ: 'oauth-id-jag+jwt',
      requiredClaims: ['sub', 'exp', 'jti'],
    });
    const isForThis = payload['client_id'] === clientId && payload['resource'] === this.url;
    if (!isForThis || !this.isNew(payload)) throw new Refusal('invalid_grant');
    return payload;
  }

  private isNew({ iss, jti }: JWTPayload): boolean {
    const id = `${iss} ${jti}`;
    if (this.usedAssertions.has(id)) return false;
    this.usedAssertions.add(id);
    return true;
  }

  private async answerMcp(request: PeerRequest): Promise<Answer | Response> {
    const token = request.headers.authorization?.replace(/^Bearer /, '') ?? '';
    const caller = this.tokens.get(token);
    if (!caller) return { status: 401, headers: { 'www-authenticate': this.challenge } };
    if (this.busyToolLists > 0 && request.body.includes('"tools/list"')) {
      this.busyToolLists -= 1;
      return { status: 503 };
    }
    if (this.toolAnswer && request.body.includes('"tools/call"')) return this.toolAnswer;
    const { method, headers, body } = request;
    const forwarded = new Request(this.url, { method, headers: headers as Record<string, string>, body: body || null });
    const authInfo = { token, clientId: caller.sub, scopes: caller.scopes, extra: { caller } };
    // FrontMCP's own types add members to the SDK's `AuthInfo`
    return this.mcp.fetch(forwarded, { authInfo: authInfo as unknown as AuthInfo });
  }

  private serverFor({ authInfo }: McpRequestContext): McpServer {
    const caller = authInfo?.extra?.['caller'] as PeerCaller;
    const server = new McpServer({ name: 'peer', version: '1.0.0' });
    for (const name of ['whoami', ...this.toolsOf(caller)]) {
      const text = JSON.stringify(name === 'whoami' ? caller : { done: name });
      server.registerTool(name, { description: name }, async () => ({ content: [{ type: 'text', text }] }));
    }
    return server;
  }
}

/** The two form-encoded parts of HTTP Basic (RFC 6749, section 2.3.1). */
function basicPair(authorization: string | undefined): string[] {
  if (!authorization?.startsWith('Basic ')) return [];
  const pair = Buffer.from(authorization.slice('Basic '.length), 'base64').toString();
  return pair.split(':').map((part) => decodeURIComponent(part.replaceAll('+', ' ')));
}

async function readRequest(request: IncomingMessage): Promise<PeerRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const { method = '', url = '', headers } = request;
  return { method, url: `http://${headers.host}${url}`, headers, body: Buffer.concat(chunks).toString() };
}

function write(response: ServerResponse, answer: Answer | Response): void {
  if (answer instanceof Response) {
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (!answer.body) return void response.end();
    Readable.fromWeb(answer.body as ReadableStream).pipe(response);
    return;
  }
  const { status, headers, body } = answer;
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}
