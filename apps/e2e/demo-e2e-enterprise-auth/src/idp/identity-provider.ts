/**
 * A test identity provider for enterprise-managed authorization. People sign in with OpenID Connect (code and PKCE),
 * and a client exchanges their ID token, refresh token or SAML assertion for an ID-JAG, as
 * draft-ietf-oauth-identity-assertion-authz-grant-04 says in sections 4.3 and 4.5. `rules` is the administrator's
 * policy, and `fault` makes an endpoint misbehave. It listens on 127.0.0.1 only and uses nothing but Node and jose.
 *
 * Its SAML assertions have no XML signature: the provider knows the ones it issued by their exact text.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createLocalJWKSet, jwtVerify } from 'jose';

import { authenticateClient } from './idp.client-auth';
import { IdpError } from './idp.error';
import { IdpKeys } from './idp.keys';
import { grantedScopes } from './idp.policy';
import { samlAssertion } from './idp.saml';
import type {
  IdentityProviderOptions,
  IdpClient,
  IdpEndpoint,
  IdpFault,
  IdpPerson,
  IdpRequest,
  IdpRule,
  SignedIn,
} from './idp.types';

const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
const TOKEN_TYPE = {
  idJag: 'urn:ietf:params:oauth:token-type:id-jag',
  idToken: 'urn:ietf:params:oauth:token-type:id_token',
  refreshToken: 'urn:ietf:params:oauth:token-type:refresh_token',
  accessToken: 'urn:ietf:params:oauth:token-type:access_token',
  saml2: 'urn:ietf:params:oauth:token-type:saml2',
};
const ID_JAG_TYPE = 'oauth-id-jag+jwt';
const PADDING_BYTES = 32 * 1024 * 1024;
const REFRESH_TOKEN_SECONDS = 1_209_600;
const MAX_REQUESTS_KEPT = 1000;

const ENDPOINTS: Record<string, IdpEndpoint> = {
  '/.well-known/openid-configuration': 'metadata',
  '/.well-known/oauth-authorization-server': 'metadata',
  '/jwks': 'jwks',
  '/authorize': 'authorize',
  '/token': 'token',
  '/userinfo': 'userinfo',
};

interface Answer {
  status: number;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
}

/** Someone's sign-in at one client. */
interface SignInRecord {
  clientId: string;
  login: string;
  scope: string;
  authTime: number;
  expiresAt: number;
}

interface CodeRecord extends SignInRecord {
  redirectUri: string;
  challenge: string;
  nonce?: string;
}

export class IdentityProvider {
  readonly clients: Map<string, IdpClient>;
  /** By login. A person taken out gets no further token, also not with a refresh token from before. */
  readonly people: Map<string, IdpPerson>;
  rules: IdpRule[];
  /** Who is signed in at the provider in the browser; a `login_hint` goes first. */
  signedInAs: string | undefined;
  /** Merged into the published metadata; a member that is undefined is left out. */
  metadataOverrides: Record<string, unknown> = {};
  /** What the provider was asked, oldest first. */
  readonly requests: IdpRequest[] = [];
  /** The bodies that followed a `redirect` fault to the other origin. */
  readonly elsewhere: string[] = [];

  private server: Server | undefined;
  private port: number;
  private readonly faults = new Map<IdpEndpoint, { fault: IdpFault; times: number }>();
  private readonly holds = new Map<IdpEndpoint, { reached: () => void; released: Promise<void> }>();
  private readonly codes = new Map<string, CodeRecord>();
  private readonly refreshTokens = new Map<string, SignInRecord>();
  private readonly samlAssertions = new Map<string, SignInRecord>();
  private readonly usedAssertions = new Set<string>();

  private constructor(
    private readonly options: IdentityProviderOptions,
    private readonly keys: IdpKeys,
  ) {
    this.clients = new Map(options.clients.map((client) => [client.clientId, client]));
    this.people = new Map(options.people.map((person) => [person.login, person]));
    this.rules = options.rules ?? [];
    this.port = options.port ?? 0;
  }

  static async start(options: IdentityProviderOptions): Promise<IdentityProvider> {
    const provider = new IdentityProvider(options, await IdpKeys.create(options.alg ?? 'ES256'));
    await provider.listen();
    return provider;
  }

  get issuer(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get tokenEndpoint(): string {
    return `${this.issuer}/token`;
  }

  /** Listen again after `stop`, at the same address and with everything the provider knew. */
  async listen(): Promise<void> {
    const server = createServer((request, response) => {
      this.handle(request, response).catch(() => response.destroy());
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', resolve);
    });
    this.port = (server.address() as AddressInfo).port;
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }

  /** Make an endpoint misbehave for the next `times` requests, or until `clearFaults`. */
  fault(endpoint: IdpEndpoint, fault: IdpFault, times = Number.MAX_SAFE_INTEGER): void {
    this.faults.set(endpoint, { fault, times });
  }

  clearFaults(): void {
    this.faults.clear();
  }

  /** Keep the next request to an endpoint waiting: `reached` resolves when it is there, `release` answers it. */
  hold(endpoint: IdpEndpoint): { reached: Promise<void>; release: () => void } {
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => this.holds.set(endpoint, { reached: resolve, released }));
    return { reached, release };
  }

  /** Sign with a new key. The old keys stay published unless `dropOld` is set. */
  rotateKeys(dropOld = false): Promise<void> {
    return this.keys.rotate(dropOld);
  }

  /** What the client holds after this person signed in, without a browser. */
  signIn(clientId: string, login: string, scope = 'openid offline_access', nonce?: string): Promise<SignedIn> {
    return this.issueSignIn({ clientId, login, scope, authTime: seconds(), expiresAt: 0 }, nonce);
  }

  /** A SAML assertion for this person, addressed to the client's service provider. */
  samlAssertion(clientId: string, login: string, lifetimeSeconds = 300): string {
    const person = this.personOf(login);
    const audience = this.clients.get(clientId)?.samlAudience ?? clientId;
    const now = seconds();
    const expiresAt = now + lifetimeSeconds;
    const assertion = samlAssertion({
      id: `_${randomUUID()}`,
      issuer: this.issuer,
      nameId: person.samlNameId ?? person.email ?? person.login,
      audience,
      issuedAt: new Date(now * 1000),
      expiresAt: new Date(expiresAt * 1000),
    });
    this.samlAssertions.set(assertion, { clientId, login, scope: '', authTime: now, expiresAt });
    return assertion;
  }

  /** An ID-JAG with these claims, whatever the rules say. `iss`, `jti`, `iat` and `exp` are filled in when absent. */
  idJag(claims: Record<string, unknown>, typ = ID_JAG_TYPE): Promise<string> {
    return this.keys.sign(typ, { ...this.assertionTimes(), ...claims });
  }

  private assertionTimes(): Record<string, unknown> {
    const now = seconds();
    return { iss: this.issuer, jti: randomUUID(), iat: now, exp: now + (this.options.idJagSeconds ?? 300) };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', this.issuer);
    const body = await readBody(request);
    if (url.pathname === '/elsewhere') {
      this.elsewhere.push(body);
      return send(response, { status: 400, body: { error: 'invalid_request' } });
    }
    if (this.options.remoteControl && url.pathname.startsWith('/test/')) {
      return send(response, await this.control(url.pathname.slice('/test/'.length), body).catch(errorAnswer));
    }
    const endpoint = ENDPOINTS[url.pathname];
    if (!endpoint) return send(response, { status: 404, body: { error: 'not_found' } });

    const params = request.method === 'POST' ? new URLSearchParams(body) : url.searchParams;
    const received = { endpoint, method: request.method ?? '', params, authorization: request.headers.authorization };
    this.requests.push(received);
    if (this.requests.length > MAX_REQUESTS_KEPT) this.requests.shift();

    const hold = this.holds.get(endpoint);
    this.holds.delete(endpoint);
    hold?.reached();
    await hold?.released;

    const fault = this.nextFault(endpoint);
    if (fault === 'slow') return;
    if (fault === 'stalled') return void response.writeHead(200, { 'content-type': 'application/json' }).write('{');
    if (fault === 'down') return void request.socket.destroy();
    if (fault === 'unavailable') return send(response, { status: 503, body: { error: 'temporarily_unavailable' } });
    if (fault === 'redirect') {
      return send(response, { status: 307, headers: { location: `http://localhost:${this.port}/elsewhere` } });
    }
    const answer = await this.answer(received, fault).catch(errorAnswer);
    if (fault === 'huge') answer.body = { ...answer.body, padding: 'x'.repeat(PADDING_BYTES) };
    send(response, answer);
  }

  private nextFault(endpoint: IdpEndpoint): IdpFault | undefined {
    const planned = this.faults.get(endpoint);
    if (!planned) return undefined;
    planned.times -= 1;
    if (planned.times <= 0) this.faults.delete(endpoint);
    return planned.fault;
  }

  private async answer(request: IdpRequest, fault: IdpFault | undefined): Promise<Answer> {
    switch (request.endpoint) {
      case 'metadata':
        return { status: 200, body: this.metadata(fault) };
      case 'jwks':
        return { status: 200, body: { ...this.keys.published() } };
      case 'authorize':
        return this.authorize(request.params);
      case 'userinfo':
        return this.userinfo(request.authorization);
      case 'token':
        return { status: 200, body: await this.token(request, fault), headers: { pragma: 'no-cache' } };
    }
  }

  private metadata(fault: IdpFault | undefined): Record<string, unknown> {
    return {
      issuer: fault === 'wrong-issuer' ? `${this.issuer}/other` : this.issuer,
      authorization_endpoint: `${this.issuer}/authorize`,
      token_endpoint: this.tokenEndpoint,
      userinfo_endpoint: `${this.issuer}/userinfo`,
      jwks_uri: `${this.issuer}/jwks`,
      scopes_supported: ['openid', 'email', 'profile', 'offline_access'],
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: [this.options.alg ?? 'ES256'],
      code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token', TOKEN_EXCHANGE_GRANT],
      identity_chaining_requested_token_types_supported: [TOKEN_TYPE.idJag],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'private_key_jwt', 'none'],
      token_endpoint_auth_signing_alg_values_supported: ['ES256', 'RS256'],
      authorization_response_iss_parameter_supported: true,
      ...this.metadataOverrides,
    };
  }

  /** Sign in at once as the person the browser is signed in as, and go back with a code. */
  private authorize(params: URLSearchParams): Answer {
    const clientId = params.get('client_id') ?? '';
    const redirectUri = params.get('redirect_uri') ?? '';
    const registered = this.clients.get(clientId)?.redirectUris ?? [];
    if (!registered.some((allowed) => isSameRedirect(allowed, redirectUri))) {
      throw new IdpError('invalid_request', `${clientId} is unknown, or may not go back to ${redirectUri}`);
    }
    const back = (answer: Record<string, string>): Answer => {
      const target = new URL(redirectUri);
      const state = params.get('state');
      const query = { ...answer, iss: this.issuer, ...(state !== null && { state }) };
      for (const [name, value] of Object.entries(query)) target.searchParams.set(name, value);
      return { status: 302, headers: { location: target.toString() } };
    };
    const challenge = params.get('code_challenge');
    if (params.get('response_type') !== 'code' || !challenge || params.get('code_challenge_method') !== 'S256') {
      return back({ error: 'invalid_request' });
    }
    const login = params.get('login_hint') ?? this.signedInAs ?? '';
    if (!this.people.has(login)) return back({ error: 'login_required' });

    const code = randomUUID();
    const now = seconds();
    const nonce = params.get('nonce') ?? undefined;
    const scope = params.get('scope') ?? 'openid';
    this.codes.set(code, { clientId, login, scope, authTime: now, expiresAt: now + 60, redirectUri, challenge, nonce });
    return back({ code });
  }

  private async userinfo(authorization: string | undefined): Promise<Answer> {
    const claims = await this.verified(authorization?.split(' ')[1] ?? '', 'at+jwt', this.issuer);
    return { status: 200, body: personClaims(this.personOf(String(claims['preferred_username']))) };
  }

  private async token(
    { params: form, authorization }: IdpRequest,
    fault: IdpFault | undefined,
  ): Promise<Record<string, unknown>> {
    const repeated = [...new Set(form.keys())].find((name) => name !== 'resource' && form.getAll(name).length > 1);
    if (repeated) throw new IdpError('invalid_request', `${repeated} is there more than once`);
    const { issuer, clients, usedAssertions } = this;
    const client = await authenticateClient({ form, authorization, issuer, clients, usedAssertions });
    switch (form.get('grant_type')) {
      case 'authorization_code':
        return this.redeemCode(client, form);
      case 'refresh_token':
        return this.refresh(client, form);
      case TOKEN_EXCHANGE_GRANT:
        return this.exchange(client, form, fault);
      default:
        throw new IdpError('unsupported_grant_type', 'unknown grant_type');
    }
  }

  private async redeemCode(client: IdpClient, form: URLSearchParams): Promise<Record<string, unknown>> {
    const code = form.get('code') ?? '';
    const record = this.codes.get(code);
    this.codes.delete(code);
    const verifier = createHash('sha256')
      .update(form.get('code_verifier') ?? '')
      .digest('base64url');
    const isUsable =
      record?.clientId === client.clientId &&
      record.redirectUri === form.get('redirect_uri') &&
      record.challenge === verifier &&
      record.expiresAt > seconds();
    if (!record || !isUsable) throw new IdpError('invalid_grant', 'the code is not valid');
    return this.signInAnswer(await this.issueSignIn(record, record.nonce));
  }

  private async refresh(client: IdpClient, form: URLSearchParams): Promise<Record<string, unknown>> {
    const refreshToken = form.get('refresh_token') ?? '';
    const record = this.usable(this.refreshTokens, client, refreshToken);
    this.refreshTokens.delete(refreshToken);
    return this.signInAnswer(await this.issueSignIn(record));
  }

  private signInAnswer({ idToken, accessToken, refreshToken, scope }: SignedIn): Record<string, unknown> {
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.options.idTokenSeconds ?? 3600,
      id_token: idToken,
      refresh_token: refreshToken,
      scope,
    };
  }

  private async issueSignIn(record: SignInRecord, nonce?: string): Promise<SignedIn> {
    const { clientId, login, scope, authTime } = record;
    const person = this.personOf(login);
    const iat = seconds();
    const exp = iat + (this.options.idTokenSeconds ?? 3600);
    const { acr, amr } = person;
    const own = { iss: this.issuer, ...personClaims(person), acr, amr, auth_time: authTime, iat, exp };
    const claims = { ...person.signInClaims, ...own };
    const idToken = await this.keys.sign('JWT', { ...claims, aud: clientId, nonce });
    const accessToken = await this.keys.sign('at+jwt', { ...claims, aud: this.issuer, client_id: clientId, scope });
    if (!scope.split(' ').includes('offline_access')) return { idToken, accessToken, scope };
    return { idToken, accessToken, scope, refreshToken: this.newRefreshToken({ clientId, login, scope, authTime }) };
  }

  private newRefreshToken(signIn: Omit<SignInRecord, 'expiresAt'>): string {
    const refreshToken = randomUUID();
    this.refreshTokens.set(refreshToken, { ...signIn, expiresAt: seconds() + REFRESH_TOKEN_SECONDS });
    return refreshToken;
  }

  /** The token exchange of draft 04: an ID-JAG (section 4.3), or a refresh token for a SAML assertion (section 4.5). */
  private async exchange(
    client: IdpClient,
    form: URLSearchParams,
    fault: IdpFault | undefined,
  ): Promise<Record<string, unknown>> {
    const { login, authTime } = await this.subjectOf(client, form);
    const requested = form.get('requested_token_type');
    if (requested === TOKEN_TYPE.refreshToken && form.get('subject_token_type') === TOKEN_TYPE.saml2) {
      const scope = form.get('scope') ?? 'openid offline_access';
      return {
        issued_token_type: TOKEN_TYPE.refreshToken,
        access_token: this.newRefreshToken({ clientId: client.clientId, login, scope, authTime }),
        token_type: 'N_A',
        scope,
        expires_in: REFRESH_TOKEN_SECONDS,
      };
    }
    if (requested !== TOKEN_TYPE.idJag) throw new IdpError('invalid_request', 'unknown requested_token_type');

    const person = this.personOf(login);
    const audience = form.get('audience');
    if (!audience) throw new IdpError('invalid_request', 'audience is missing');
    const resources = form.getAll('resource');
    const scopes = (form.get('scope') ?? '').split(' ').filter(Boolean);
    const scope = grantedScopes(this.rules, { client, person, audience, resources, scopes }).join(' ');
    const claims = {
      ...this.assertionTimes(),
      ...personClaims(person),
      aud: audience,
      client_id: client.clientIdAt?.[audience] ?? client.clientId,
      resource: resources.length > 1 ? resources : resources[0],
      scope,
      auth_time: authTime,
      acr: person.acr,
      amr: person.amr,
      authorization_details: requestedDetails(form),
      ...person.idJagClaims,
    };
    return {
      issued_token_type: fault === 'wrong-issued-token-type' ? TOKEN_TYPE.accessToken : TOKEN_TYPE.idJag,
      access_token: await this.signFaulty(claims, fault),
      token_type: fault === 'wrong-token-type' ? 'Bearer' : 'N_A',
      scope,
      expires_in: this.options.idJagSeconds ?? 300,
    };
  }

  /** The person a subject token names, when it was issued to this client. */
  private async subjectOf(client: IdpClient, form: URLSearchParams): Promise<{ login: string; authTime: number }> {
    const subjectToken = form.get('subject_token') ?? '';
    switch (form.get('subject_token_type')) {
      case TOKEN_TYPE.idToken: {
        const claims = await this.verified(subjectToken, 'JWT', client.clientId);
        return { login: String(claims['preferred_username']), authTime: Number(claims['auth_time']) };
      }
      case TOKEN_TYPE.refreshToken:
        return this.usable(this.refreshTokens, client, subjectToken);
      case TOKEN_TYPE.saml2:
        return this.usable(this.samlAssertions, client, subjectToken);
      default:
        throw new IdpError('invalid_request', 'unknown subject_token_type');
    }
  }

  private usable(records: Map<string, SignInRecord>, client: IdpClient, token: string): SignInRecord {
    const record = records.get(token);
    if (record?.clientId === client.clientId && record.expiresAt > seconds()) return record;
    throw new IdpError('invalid_grant', 'the token is not valid for this client');
  }

  private async verified(token: string, typ: string, audience: string): Promise<Record<string, unknown>> {
    const keys = createLocalJWKSet(this.keys.published());
    const { payload } = await jwtVerify(token, keys, { issuer: this.issuer, audience, typ }).catch(() => {
      throw new IdpError('invalid_grant', 'the token is not valid for this client');
    });
    return payload;
  }

  private personOf(login: string): IdpPerson {
    const person = this.people.get(login);
    if (!person) throw new IdpError('invalid_grant', 'the person is not known, or not any more');
    return person;
  }

  private signFaulty(claims: Record<string, unknown>, fault: IdpFault | undefined): Promise<string> {
    const past = seconds() - 3600;
    const changes: Partial<Record<IdpFault, Record<string, unknown>>> = {
      'wrong-issuer': { iss: `${this.issuer}/other` },
      'wrong-audience': { aud: 'https://other-as.example.test' },
      'wrong-client': { client_id: 'another-client' },
      'wrong-resource': { resource: 'https://other-mcp.example.test/mcp' },
      expired: { iat: past, exp: past + 300 },
    };
    const changed = { ...claims, ...(fault && changes[fault]) };
    if (fault === 'wrong-key') return this.keys.signWithUnknownKey(ID_JAG_TYPE, changed);
    return this.keys.sign(fault === 'wrong-type' ? 'JWT' : ID_JAG_TYPE, changed);
  }

  /** `POST /test/<method>`: the methods a test calls, for a provider in another process. */
  private async control(method: string, body: string): Promise<Answer> {
    const args = JSON.parse(body || '[]') as never[];
    const methods: Record<string, (...values: never[]) => unknown> = {
      signIn: this.signIn.bind(this),
      samlAssertion: this.samlAssertion.bind(this),
      idJag: this.idJag.bind(this),
      rotateKeys: this.rotateKeys.bind(this),
      fault: this.fault.bind(this),
      clearFaults: this.clearFaults.bind(this),
      setRules: (rules: IdpRule[]) => void (this.rules = rules),
      signInAs: (login: string) => void (this.signedInAs = login),
    };
    if (!Object.hasOwn(methods, method)) throw new IdpError('not_found', `no test method ${method}`, 404);
    return { status: 200, body: { result: (await methods[method](...args)) ?? null } };
  }
}

function personClaims({ login, sub, email, name, tenant }: IdpPerson): Record<string, unknown> {
  return { sub, preferred_username: login, email, email_verified: email ? true : undefined, name, tenant };
}

function requestedDetails(form: URLSearchParams): unknown[] | undefined {
  const text = form.get('authorization_details');
  if (text === null) return undefined;
  const details = parsedJson(text);
  if (!Array.isArray(details)) throw new IdpError('invalid_authorization_details', 'not a JSON array');
  return details;
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Whether a redirect address is the registered one, whose port may be a `*`. */
function isSameRedirect(registered: string, redirectUri: string): boolean {
  if (!registered.includes(':*')) return registered === redirectUri;
  const { port } = new URL(redirectUri);
  return registered.replace(':*', `:${port}`) === redirectUri;
}

function seconds(): number {
  return Math.floor(Date.now() / 1000);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function errorAnswer(error: unknown): Answer {
  if (!(error instanceof IdpError)) return { status: 500, body: { error: 'server_error' } };
  return { status: error.status, body: { error: error.error, error_description: error.description } };
}

function send(response: ServerResponse, { status, body, headers }: Answer): void {
  const text = body === undefined ? '' : JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }).end(text);
}
