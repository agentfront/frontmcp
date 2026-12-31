/**
 * What a remote app with `remoteAuth: { mode: 'enterprise' }` talks to, behind one `fetch`: an identity provider, the
 * remote's authorization server, and the remote MCP server, which lists and answers by the person of the access token
 * and notes every request that brings one person's token to another person's session.
 */
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JSONWebKeySet } from 'jose';

import { deriveAuthorizationId, InMemoryOrchestratedTokenStore, type OrchestratedTokenStore } from '@frontmcp/auth';
import type { AuthInfo } from '@frontmcp/protocol';
import { parseBearerToken } from '@frontmcp/utils';

import type { RemoteEnterpriseAuthConfig } from '../../common/metadata/app.metadata';

export const IDP = 'https://idp.example';
export const REMOTE_AS = 'https://as.example';
export const REMOTE = 'https://remote.example/mcp';
const GATEWAY = 'https://gateway.example';
const PROVIDER_ID = 'idp';

type Claims = Record<string, unknown>;

export interface Person {
  sub: string;
  tenant?: string;
}

interface Token extends Person {
  value: string;
  endsAt: number;
}

const seconds = () => Math.floor(Date.now() / 1000);
const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (typ: string, claims: Claims, signature: string) =>
  `${encoded({ alg: 'ES256', typ })}.${encoded(claims)}.${Buffer.from(signature).toString('base64url')}`;
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as Claims;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** The authorization code (or refresh token) the identity provider answers with this person's tokens. */
export const codeOf = (person: Person, kind = 'code') => jwt(kind, { ...person }, kind);

export const nameOf = ({ sub, tenant }: Person) => (tenant ? `${sub}@${tenant}` : sub);

export class EnterpriseWorld {
  /** Requests by where they went, in order: `idp`, `as` or `remote <JSON-RPC method> <person>`. */
  readonly sent: string[] = [];
  /** The forms the two token endpoints received. */
  readonly forms: { idp: URLSearchParams[]; as: URLSearchParams[] } = { idp: [], as: [] };
  /** What reached a session of somebody else, or presented an ID-JAG a second time. */
  readonly mixUps: string[] = [];
  /** The client capabilities the remote was told. */
  readonly clientCapabilities: unknown[] = [];

  /** Changes the claims of the next ID-JAGs. */
  idJagClaims: Claims = {};
  /** Changes the token exchange's answer. */
  exchangeAnswer: Claims = {};
  /** The OAuth error the identity provider or the authorization server refuses with. */
  idpRefuses?: string;
  asRefuses?: string;
  /** The identity provider's token endpoint gives no answer. */
  idpIsDown = false;
  /** Changes the authorization server's answer. */
  tokenAnswer: Claims = {};
  tokenSeconds = 600;
  /** The headers of each request that asked the remote for its challenge, and that challenge. */
  readonly unsigned: Array<Record<string, string>> = [];
  challenge?: string;
  /** The remote does not answer. */
  remoteIsDown = false;
  /** The remote refuses every token (HTTP 401). */
  remoteRefuses = false;
  asMetadata: Claims = {};
  /** Where the authorization server's token endpoint is, and how often its metadata was read. */
  tokenPath = '/token';
  metadataReads = 0;
  resourceMetadata: Claims = {};
  stateless = false;
  /** The input schema of the remote's tools. */
  toolSchema: Claims = { type: 'object' };
  /** How long the ID tokens of a sign-in in a browser live, and whether a renewal gives a new one. */
  idTokenSeconds = 3600;
  renewsIdToken = true;
  /** The annotations of the remote's tools. */
  toolAnnotations: Claims = {};
  /** Answers tool calls and the requests about their tasks, where it gives an answer. */
  answerCall?: (method: string, params: Claims, person: string) => Claims | undefined;
  /** Holds tool calls at the remote until it resolves. */
  holdCalls?: Promise<void>;

  readonly vault: InMemoryOrchestratedTokenStore;
  private readonly tokens = new Map<string, Token>();
  private readonly sessions = new Map<string, string>();
  private readonly usedIdJags = new Set<string>();
  private count = 0;
  private signingKey?: { privateKey: CryptoKey; jwks: JSONWebKeySet };

  constructor() {
    this.vault = new InMemoryOrchestratedTokenStore({ encryptionKey: new Uint8Array(32).fill(3) });
  }

  /** The keys the identity provider signs the ID tokens of sign-ins in a browser with, made on the first call. */
  async publicKeys(): Promise<JSONWebKeySet> {
    if (!this.signingKey) {
      const { privateKey, publicKey } = await generateKeyPair('ES256');
      const key = { ...(await exportJWK(publicKey)), alg: 'ES256', kid: 'idp-key' };
      this.signingKey = { privateKey, jwks: { keys: [key] } };
    }
    return this.signingKey.jwks;
  }

  /** The auth instance of a server that signs people in through the identity provider. */
  get auth() {
    return {
      options: { mode: 'remote', provider: IDP, clientId: 'gateway' },
      orchestratedTokenStore: this.vault as OrchestratedTokenStore,
      remoteProviderId: PROVIDER_ID,
      getProviderConfig: (id: string) => (id === PROVIDER_ID ? { issuer: IDP, clientId: 'gateway' } : undefined),
      providerTokenRefresher: () => undefined,
    };
  }

  /** A person who signed in here, as one of their sign-ins; `keep: false` keeps nothing in the vault. */
  async signIn(person: Person, signIn = 'one', { keep = true, endsIn = 3600, idToken = {} as Claims } = {}) {
    const { sub, tenant } = person;
    const user = { iss: GATEWAY, sub, exp: seconds() + endsIn };
    const token = jwt('at+jwt', user, `${nameOf(person)}/${signIn}`);
    if (keep) {
      const claims = { iss: IDP, sub, tenant, aud: 'gateway', exp: seconds() + 3600, ...idToken };
      await this.vault.storeTokens(deriveAuthorizationId(token), PROVIDER_ID, {
        accessToken: `upstream-${nameOf(person)}`,
        idToken: jwt('JWT', claims, `${nameOf(person)}/${signIn}`),
      });
    }
    return {
      token,
      clientId: sub,
      scopes: [],
      expiresAt: user.exp,
      user,
      sessionId: `client-session-${nameOf(person)}-${signIn}`,
      extra: { user, principal: { kind: 'person', sub }, ...(tenant && { tenant }) },
    } as unknown as AuthInfo & { token: string; sessionId: string };
  }

  /** The sign-in is over: its record is gone from the vault. */
  async signOut(authInfo: { token?: string }): Promise<void> {
    await this.vault.deleteTokens(deriveAuthorizationId(String(authInfo.token)), PROVIDER_ID);
  }

  /** Every access token the remote's authorization server issued so far ends now. */
  endTokens(): void {
    for (const token of this.tokens.values()) token.endsAt = 0;
  }

  /** How many access tokens were issued to a person. */
  issuedTo(person: Person): number {
    return [...this.tokens.values()].filter((token) => nameOf(token) === nameOf(person)).length;
  }

  issuedTokens(): string[] {
    return [...this.tokens.keys()];
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const { origin, pathname } = new URL(request.url);
    if (origin === IDP) return this.identityProvider(pathname, request);
    if (origin === REMOTE_AS) return this.authorizationServer(pathname, request);
    if (request.url === 'https://remote.example/.well-known/oauth-protected-resource/mcp') {
      return json({ resource: REMOTE, authorization_servers: [REMOTE_AS], ...this.resourceMetadata });
    }
    if (this.remoteIsDown) throw new TypeError('fetch failed: connect ECONNREFUSED 10.1.2.3:443');
    return request.url === REMOTE ? this.remote(request) : json({}, 404);
  };

  private async identityProvider(path: string, request: Request): Promise<Response> {
    if (path === '/.well-known/openid-configuration') return json({ issuer: IDP, token_endpoint: `${IDP}/token` });
    if (path === '/jwks') return json(await this.publicKeys());
    if (path !== '/token') return json({}, 404);
    const form = new URLSearchParams(await request.text());
    if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:token-exchange') return this.browserSignIn(form);
    this.sent.push('idp');
    if (this.idpIsDown) throw new TypeError('fetch failed');
    this.forms.idp.push(form);
    if (this.idpRefuses) return json({ error: this.idpRefuses, error_description: 'secret-detail' }, 400);
    const { sub, tenant } = claimsOf(String(form.get('subject_token')));
    const idJag = {
      iss: IDP,
      sub,
      tenant,
      aud: form.get('audience'),
      client_id: 'gateway-at-remote',
      resource: form.get('resource'),
      jti: `jag-${++this.count}`,
      exp: seconds() + 300,
      ...this.idJagClaims,
    };
    return json({
      access_token: jwt('oauth-id-jag+jwt', idJag, 'idp'),
      issued_token_type: 'urn:ietf:params:oauth:token-type:id-jag',
      token_type: 'N_A',
      ...this.exchangeAnswer,
    });
  }

  /** Answers the code and the refresh token of a sign-in in a browser: both name the person. */
  private async browserSignIn(form: URLSearchParams): Promise<Response> {
    const code = form.get('code');
    const { sub, tenant } = claimsOf(String(code ?? form.get('refresh_token'))) as unknown as Person;
    await this.publicKeys();
    const idToken = await new SignJWT({ sub, tenant, email: `${sub}@example.com` })
      .setProtectedHeader({ alg: 'ES256', kid: 'idp-key' })
      .setIssuer(IDP)
      .setAudience('gateway')
      .setIssuedAt()
      .setExpirationTime(seconds() + (code ? this.idTokenSeconds : 3600))
      .sign((this.signingKey as { privateKey: CryptoKey }).privateKey);
    return json({
      access_token: `upstream-${++this.count}`,
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: codeOf({ sub, tenant }, 'refresh'),
      ...((code || this.renewsIdToken) && { id_token: idToken }),
    });
  }

  private async authorizationServer(path: string, request: Request): Promise<Response> {
    if (path === '/.well-known/oauth-authorization-server') {
      this.metadataReads += 1;
      return json({
        issuer: REMOTE_AS,
        token_endpoint: `${REMOTE_AS}${this.tokenPath}`,
        authorization_grant_profiles_supported: ['urn:ietf:params:oauth:grant-profile:id-jag'],
        ...this.asMetadata,
      });
    }
    if (path !== this.tokenPath) return json({}, 404);
    this.sent.push('as');
    const form = new URLSearchParams(await request.text());
    this.forms.as.push(form);
    const { sub, tenant, jti } = claimsOf(String(form.get('assertion'))) as {
      sub: string;
      tenant?: string;
      jti: string;
    };
    if (this.usedIdJags.has(jti)) this.mixUps.push(`ID-JAG ${jti} presented twice`);
    this.usedIdJags.add(jti);
    if (this.asRefuses) return json({ error: this.asRefuses }, 400);
    const token = { sub, tenant, value: `remote-token-${++this.count}`, endsAt: Date.now() + this.tokenSeconds * 1000 };
    this.tokens.set(token.value, token);
    return json({
      access_token: token.value,
      token_type: 'Bearer',
      expires_in: this.tokenSeconds,
      ...this.tokenAnswer,
    });
  }

  private async remote(request: Request): Promise<Response> {
    const token = this.tokens.get(parseBearerToken(request.headers.get('authorization') ?? undefined) ?? '');
    const message = request.method === 'POST' ? ((await request.json()) as RemoteMessage) : undefined;
    if (!request.headers.has('authorization') && message?.method === 'ping') {
      this.unsigned.push(Object.fromEntries(request.headers));
      return json({}, 401, this.challenge ? { 'www-authenticate': this.challenge } : {});
    }
    this.sent.push(`remote ${message?.method ?? request.method} ${token ? nameOf(token) : 'nobody'}`);
    if (!token || this.remoteRefuses || token.endsAt <= Date.now()) return json({}, 401);

    const sessionId = request.headers.get('mcp-session-id');
    const owner = sessionId && this.sessions.get(sessionId);
    if (owner && owner !== nameOf(token)) this.mixUps.push(`${nameOf(token)} in the session of ${owner}`);
    if (request.method === 'DELETE') {
      this.sessions.delete(String(sessionId));
      return new Response(null, { status: 200 });
    }
    if (!message) return new Response(null, { status: 405 });
    if (message.id === undefined) return new Response(null, { status: 202 });
    if (message.method === 'tools/call') await this.holdCalls;
    const headers: Record<string, string> = {};
    if (message.method === 'initialize') {
      headers['mcp-session-id'] = `remote-session-${++this.count}`;
      this.sessions.set(headers['mcp-session-id'], nameOf(token));
      this.clientCapabilities.push(message.params?.['capabilities']);
    } else if (this.stateless) {
      const meta = message.params?.['_meta'] as Claims | undefined;
      this.clientCapabilities.push(meta?.['io.modelcontextprotocol/clientCapabilities']);
    }
    const result = this.answer(message, nameOf(token));
    if (result === undefined) return json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'no' } });
    return json({ jsonrpc: '2.0', id: message.id, result }, 200, headers);
  }

  private answer({ method, params }: RemoteMessage, person: string): unknown {
    const ofCall = /^(tools\/call|tasks\/)/.test(method) && this.answerCall?.(method, params ?? {}, person);
    if (ofCall) return ofCall;
    const capabilities = { tools: {}, resources: {}, prompts: {} };
    const text = `${person} reads ${String(params?.['name'] ?? params?.['uri'])}`;
    const file = person.replace('@', '-');
    switch (method) {
      case 'initialize':
        return { protocolVersion: '2025-06-18', capabilities, serverInfo: { name: 'remote', version: '1' } };
      case 'server/discover':
        return this.stateless ? { supportedVersions: ['2026-07-28'], capabilities } : undefined;
      case 'tools/list':
        return {
          tools: ['whoami', `only-${file}`].map((name) => ({
            name,
            inputSchema: this.toolSchema,
            annotations: this.toolAnnotations,
          })),
        };
      case 'resources/list':
        return { resources: [{ name: `inbox-${file}`, uri: `mail://${file}/inbox` }] };
      case 'resources/templates/list':
        return { resourceTemplates: [{ name: `mails-${file}`, uriTemplate: `mail://${file}/mails/{id}` }] };
      case 'prompts/list':
        return { prompts: [{ name: `greet-${file}` }] };
      case 'tools/call':
        return { content: [{ type: 'text', text }] };
      case 'resources/read':
        return { contents: [{ uri: params?.['uri'], text }] };
      case 'prompts/get':
        return { messages: [{ role: 'user', content: { type: 'text', text } }] };
      default:
        return {};
    }
  }
}

interface RemoteMessage {
  id?: number;
  method: string;
  params?: Claims;
}

/** `remoteAuth` for the world above. */
export const enterpriseAuth = (extra: Partial<RemoteEnterpriseAuthConfig> = {}): RemoteEnterpriseAuthConfig => ({
  mode: 'enterprise',
  idp: { issuer: IDP, clientId: 'gateway', clientSecret: 'idp-secret' },
  issuer: REMOTE_AS,
  clientId: 'gateway-at-remote',
  clientSecret: 'remote-secret',
  ...extra,
});
