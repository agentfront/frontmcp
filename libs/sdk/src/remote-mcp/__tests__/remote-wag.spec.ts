/**
 * `RemoteWagTokenSource`: discovery of the remote's authorization server, the token request with a new Workload
 * Authorization Grant each time, DPoP-bound tokens, the token cache, renewal and backoff, and remote error text.
 *
 * Only `fetch` is replaced: by the remote's metadata, its authorization server and a remote that wants its token.
 */
import { decodeJwt, decodeProtectedHeader } from 'jose';

import { dpopAccessTokenHash, JWT_BEARER_GRANT_TYPE, WAG_GRANT_PROFILE } from '@frontmcp/auth';

import type { RemoteWagAssertionRequest, RemoteWagAuthConfig } from '../../common/metadata/app.metadata';
import { FrontMcpContextStorage } from '../../context';
import { RemoteAuthError } from '../../errors';
import { RemoteWagTokenSource } from '../remote-wag';

const REMOTE = 'https://mcp.example/mcp';
const ISSUER = 'https://as.example';
const TOKEN_ENDPOINT = 'https://as.example/token';

interface SentRequest {
  url: string;
  method: string;
  headers: Headers;
  form: Record<string, string>;
}

interface FakeOptions {
  /** The authorization server the remote's metadata names. */
  named?: string;
  /** The `issuer` the authorization server's metadata states; default: the name it is fetched for. */
  metadataIssuer?: string;
  tokenEndpoint?: string;
  grantTypes?: string[];
  profiles?: string[] | null;
  /** Answers a token request; default: a Bearer token that lives 300 s. */
  tokenAnswer?: (request: SentRequest, count: number) => Response | Promise<Response>;
  /** Whether the remote accepts a token it has seen issued; default: yes. */
  remoteAccepts?: (token: string) => boolean;
  /** The first MCP request a DPoP token makes is answered with `use_dpop_nonce`. */
  remoteAsksNonce?: boolean;
  /** Serves the protected resource metadata at the origin's root instead of the remote's path. */
  metadataAtRoot?: boolean;
  /** The `resource` the protected resource metadata names; default: the remote's URL. */
  resource?: string;
  /** `grant_types_supported` of the authorization server, when it is not a list. */
  grantTypesValue?: unknown;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

async function sentOf(input: string | URL | Request, init?: RequestInit): Promise<SentRequest> {
  if (input instanceof Request) {
    const body = await input.clone().text();
    return {
      url: input.url,
      method: input.method,
      headers: new Headers(input.headers),
      form: Object.fromEntries(new URLSearchParams(body)),
    };
  }
  return {
    url: String(input),
    method: init?.method ?? 'GET',
    headers: new Headers(init?.headers),
    form: Object.fromEntries(
      new URLSearchParams(typeof init?.body === 'string' ? init.body : String(init?.body ?? '')),
    ),
  };
}

function fakeNetwork(options: FakeOptions = {}) {
  const named = options.named ?? ISSUER;
  const tokenEndpoint = options.tokenEndpoint ?? `${new URL(named).origin}/token`;
  const asked: string[] = [];
  const tokenRequests: SentRequest[] = [];
  const mcpRequests: SentRequest[] = [];
  const issued = new Set<string>();
  const noncesAsked = new Set<string>();
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const sent = await sentOf(input, init);
    asked.push(sent.url);
    const url = new URL(sent.url);
    const metadataPath = options.metadataAtRoot ? '' : '/mcp';
    if (sent.url === `https://mcp.example/.well-known/oauth-protected-resource${metadataPath}`) {
      return json({ resource: options.resource ?? REMOTE, authorization_servers: [named] });
    }
    if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
      const issuer = `${url.origin}${url.pathname.slice('/.well-known/oauth-authorization-server'.length)}`;
      return json({
        issuer: options.metadataIssuer ?? issuer,
        token_endpoint: tokenEndpoint,
        grant_types_supported: options.grantTypesValue ?? options.grantTypes ?? [JWT_BEARER_GRANT_TYPE],
        ...(options.profiles !== null && {
          authorization_grant_profiles_supported: options.profiles ?? [WAG_GRANT_PROFILE],
        }),
      });
    }
    if (sent.url === tokenEndpoint) {
      tokenRequests.push(sent);
      const answer = options.tokenAnswer
        ? await options.tokenAnswer(sent, tokenRequests.length)
        : json({ access_token: `token-${tokenRequests.length}`, token_type: 'Bearer', expires_in: 300, scope: '' });
      const body = (await answer
        .clone()
        .json()
        .catch(() => ({}))) as { access_token?: string };
      if (answer.ok && body.access_token) issued.add(body.access_token);
      return answer;
    }
    if (sent.url === REMOTE) {
      // The one request without a token, which gets the remote's challenge
      if (!sent.headers.has('authorization') && String(init?.body).includes('"ping"')) return json({}, 401);
      mcpRequests.push(sent);
      const [scheme, token] = (sent.headers.get('authorization') ?? '').split(' ');
      if (options.remoteAsksNonce && scheme === 'DPoP' && !noncesAsked.has(token ?? '')) {
        noncesAsked.add(token ?? '');
        return new Response(null, {
          status: 401,
          headers: { 'www-authenticate': 'DPoP error="use_dpop_nonce"', 'dpop-nonce': 'remote-nonce' },
        });
      }
      const accepts = options.remoteAccepts ?? (() => true);
      if (!token || !issued.has(token) || !accepts(token)) return new Response(null, { status: 401 });
      return json({ jsonrpc: '2.0', id: 1, result: {} });
    }
    return new Response(null, { status: 404 });
  });
  return { fetchMock, asked, tokenRequests, mcpRequests };
}

function grantCallback(prefix = 'wag') {
  let count = 0;
  return jest.fn(async (_request: RemoteWagAssertionRequest) => `${prefix}-${++count}`);
}

function sourceOf(
  config: Partial<RemoteWagAuthConfig> = {},
  deps: { production?: boolean; now?: () => number; warn?: jest.Mock } = {},
) {
  const assertion = (config.assertion as jest.Mock | undefined) ?? grantCallback();
  const warn = deps.warn ?? jest.fn();
  const source = new RemoteWagTokenSource(
    'status',
    REMOTE,
    { mode: 'wag', ...config, assertion },
    { logger: { warn }, production: deps.production ?? false, now: deps.now },
  );
  return { source, assertion, warn };
}

const call = (source: RemoteWagTokenSource, authInfo?: { clientId: string }) =>
  source.send(REMOTE, { method: 'POST', body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' }, {}, authInfo as never);

afterEach(() => jest.restoreAllMocks());

describe('RemoteWagTokenSource: the authorization server a grant is for', () => {
  it('refuses metadata whose issuer is the named one with a trailing slash', async () => {
    const { tokenRequests } = fakeNetwork({ metadataIssuer: 'https://as.example/' });
    const { source, assertion } = sourceOf();

    await expect(call(source)).rejects.toThrow(
      /no authorization server metadata names the issuer https:\/\/as\.example exactly/,
    );
    expect(assertion).not.toHaveBeenCalled();
    expect(tokenRequests).toHaveLength(0);
  });

  it('accepts an authorization server on another origin and passes its exact issuer as the audience', async () => {
    const named = 'https://login.idp.example/tenants/acme';
    const { tokenRequests } = fakeNetwork({ named, tokenEndpoint: 'https://login.idp.example/tenants/acme/token' });
    const { source, assertion } = sourceOf();

    const response = await call(source);

    expect(response.status).toBe(200);
    expect(assertion).toHaveBeenCalledWith(
      expect.objectContaining({ audience: named, resource: REMOTE, identity: 'gateway' }),
    );
    expect(tokenRequests[0]?.url).toBe('https://login.idp.example/tenants/acme/token');
  });

  it('with remoteAuth.issuer set, refuses a remote that names another server before calling the callback', async () => {
    const { asked, tokenRequests } = fakeNetwork({ named: 'https://attacker.example' });
    const { source, assertion } = sourceOf({ issuer: ISSUER });

    await expect(call(source)).rejects.toThrow(
      /names the authorization server https:\/\/attacker\.example, which is not remoteAuth\.issuer https:\/\/as\.example/,
    );
    expect(assertion).not.toHaveBeenCalled();
    expect(tokenRequests).toHaveLength(0);
    expect(asked.some((url) => url.startsWith('https://attacker.example'))).toBe(false);
  });

  it('is looked up once for all callers, in no request; the grant is asked for in the request of the call', async () => {
    const storage = new FrontMcpContextStorage();
    const requests: Record<string, Array<string | undefined>> = { metadata: [], grant: [] };
    const note = (step: string) => requests[step].push(storage.getStore()?.sessionId);
    const { fetchMock } = fakeNetwork();
    const answer = fetchMock.getMockImplementation() as typeof fetch;
    fetchMock.mockImplementation((input, init) => {
      if (String(input).includes('/.well-known/')) note('metadata');
      return answer(input, init);
    });
    const { source } = sourceOf({
      assertion: jest.fn(async () => {
        note('grant');
        return 'wag';
      }),
    });

    for (const sessionId of ['first', 'second']) {
      await storage.run({ sessionId, scopeId: 'desk' }, () => call(source));
    }

    expect(requests).toEqual({ metadata: [undefined, undefined], grant: ['first'] });
  });

  it('with remoteAuth.issuer set to the named server, sends the grant there', async () => {
    fakeNetwork();
    const { source, assertion } = sourceOf({ issuer: ISSUER });

    await expect(call(source)).resolves.toMatchObject({ status: 200 });
    expect(assertion).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an http token endpoint in production', { tokenEndpoint: 'http://as.example/token' }, true],
    ['an http loopback token endpoint in production', { tokenEndpoint: 'http://127.0.0.1:4000/token' }, true],
    ['an http token endpoint on another host', { tokenEndpoint: 'http://as.example/token' }, false],
  ])('refuses %s before calling the callback', async (_case, options, production) => {
    const { tokenRequests } = fakeNetwork(options);
    const { source, assertion } = sourceOf({}, { production });

    await expect(call(source)).rejects.toThrow(/the token endpoint http:\/\/.* must be an https URL/);
    expect(assertion).not.toHaveBeenCalled();
    expect(tokenRequests).toHaveLength(0);
  });

  it('refuses a redirect from the token endpoint', async () => {
    fakeNetwork({
      tokenAnswer: () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/token' } }),
    });
    const { source } = sourceOf();

    const calling = call(source);

    await expect(calling).rejects.toThrow(RemoteAuthError);
    await expect(calling).rejects.toThrow(/redirect \(HTTP 307\), which is not followed/);
  });

  it('sends the token request with redirects refused', async () => {
    const { fetchMock } = fakeNetwork();
    const { source } = sourceOf();

    await call(source);

    const tokenCall = fetchMock.mock.calls.find(([input]) => String(input) === TOKEN_ENDPOINT);
    expect(tokenCall?.[1]?.redirect).toBe('manual');
  });

  it('asks for a token, and warns once, when the server lists jwt-bearer but not the WAG profile', async () => {
    const { tokenRequests } = fakeNetwork({ profiles: null });
    const { source, warn } = sourceOf();

    await call(source);
    await call(source);

    expect(tokenRequests).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`does not list the grant profile ${WAG_GRANT_PROFILE}`));
  });

  it('refuses a server without the WAG profile when requireAdvertisedProfile is set', async () => {
    const { tokenRequests } = fakeNetwork({ profiles: ['urn:ietf:params:oauth:grant-profile:id-jag'] });
    const { source, assertion } = sourceOf({ requireAdvertisedProfile: true });

    await expect(call(source)).rejects.toThrow(/remoteAuth\.requireAdvertisedProfile is set/);
    expect(assertion).not.toHaveBeenCalled();
    expect(tokenRequests).toHaveLength(0);
  });

  it('refuses a server whose grant_types_supported lacks jwt-bearer, before calling the callback', async () => {
    const { tokenRequests } = fakeNetwork({ grantTypes: ['client_credentials'] });
    const { source, assertion } = sourceOf();

    await expect(call(source)).rejects.toThrow(/does not list the jwt-bearer grant type/);
    expect(assertion).not.toHaveBeenCalled();
    expect(tokenRequests).toHaveLength(0);
  });

  it('refuses a grant_types_supported that is not a list, before calling the callback', async () => {
    const { tokenRequests } = fakeNetwork({ grantTypesValue: JWT_BEARER_GRANT_TYPE });
    const { source, assertion } = sourceOf();

    await expect(call(source)).rejects.toThrow(/does not list the jwt-bearer grant type/);
    expect(assertion).not.toHaveBeenCalled();
    expect(tokenRequests).toHaveLength(0);
  });

  it("refuses metadata at the remote's path that names the origin as its resource", async () => {
    const { tokenRequests } = fakeNetwork({ resource: 'https://mcp.example' });
    const { source, assertion } = sourceOf();

    await expect(call(source)).rejects.toThrow(/names no resource that is https:\/\/mcp\.example\/mcp/);
    expect(assertion).not.toHaveBeenCalled();
    expect(tokenRequests).toHaveLength(0);
  });

  it("asks for the origin when the origin's root metadata names it, and refuses root metadata naming the path", async () => {
    const atOrigin = fakeNetwork({ metadataAtRoot: true, resource: 'https://mcp.example' });
    await expect(call(sourceOf().source)).resolves.toMatchObject({ status: 200 });
    expect(atOrigin.tokenRequests[0]?.form['resource']).toBe('https://mcp.example');
    jest.restoreAllMocks();

    const atPath = fakeNetwork({ metadataAtRoot: true });
    await expect(call(sourceOf().source)).rejects.toThrow(/names no resource that is https:\/\/mcp\.example,/);
    expect(atPath.tokenRequests).toHaveLength(0);
  });

  it.each([
    ['a plain http remote in production', 'http://mcp.example/mcp', true],
    ['a plain http loopback remote in production', 'http://127.0.0.1:4000/mcp', true],
    ['a plain http remote on another host', 'http://mcp.example/mcp', false],
  ])('refuses %s before any request', async (_case, remoteUrl, production) => {
    const { asked } = fakeNetwork();
    const assertion = grantCallback();
    const source = new RemoteWagTokenSource('status', remoteUrl, { mode: 'wag', assertion }, { production });

    await expect(source.send(remoteUrl, { method: 'POST' }, {})).rejects.toThrow(
      /the remote URL must be an https URL.*, so no grant is asked for it/,
    );
    expect(asked).toHaveLength(0);
    expect(assertion).not.toHaveBeenCalled();
  });

  it('refuses a remote without protected resource metadata', async () => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 404 }));
    const { source, assertion } = sourceOf();

    await expect(call(source)).rejects.toThrow(/publishes no protected resource metadata/);
    expect(assertion).not.toHaveBeenCalled();
  });
});

describe('RemoteWagTokenSource: the token request', () => {
  it('posts jwt-bearer with a new grant, the resource and the scope, and no client authentication', async () => {
    const { tokenRequests } = fakeNetwork();
    const { source } = sourceOf({ scope: 'status:read' });

    await call(source);

    expect(tokenRequests[0]?.form).toEqual({
      grant_type: JWT_BEARER_GRANT_TYPE,
      assertion: 'wag-1',
      resource: REMOTE,
      scope: 'status:read',
    });
    expect(tokenRequests[0]?.headers.get('authorization')).toBeNull();
    expect(tokenRequests[0]?.headers.get('dpop')).toBeNull();
  });

  it('calls the callback again after a network error, so a grant is never sent twice', async () => {
    let failNext = true;
    const { tokenRequests } = fakeNetwork({
      tokenAnswer: (_request, count) => {
        if (failNext) {
          failNext = false;
          throw new TypeError('fetch failed');
        }
        return json({ access_token: `token-${count}`, token_type: 'Bearer', expires_in: 300 });
      },
    });
    const { source, assertion } = sourceOf();

    await expect(call(source)).rejects.toThrow('fetch failed');
    await expect(call(source)).resolves.toMatchObject({ status: 200 });

    expect(assertion).toHaveBeenCalledTimes(2);
    expect(tokenRequests.map((request) => request.form['assertion'])).toEqual(['wag-1', 'wag-2']);
  });

  it('refuses a callback answer for another identity than the call', async () => {
    fakeNetwork();
    const assertion = jest.fn(async () => ({ assertion: 'wag-1', identity: 'tenant-b' }));
    const { source } = sourceOf({ assertion, identity: () => 'tenant-a' });

    await expect(call(source)).rejects.toThrow(/a grant for another identity/);
  });

  it('refuses a callback that returns no grant, and one that throws', async () => {
    fakeNetwork();
    const empty = sourceOf({ assertion: jest.fn(async () => '') });
    const failing = sourceOf({
      assertion: jest.fn(async () => {
        throw new Error('provider down');
      }),
    });

    await expect(call(empty.source)).rejects.toThrow(/returned no usable grant/);
    await expect(call(failing.source)).rejects.toThrow(/the assertion callback failed/);
    expect(failing.warn).toHaveBeenCalledWith(expect.stringContaining('provider down'));
  });

  it('refuses a callback that returns null, or a plain string grant for a caller identity', async () => {
    fakeNetwork();
    const empty = sourceOf({ assertion: jest.fn(async () => null as never) });
    const plain = sourceOf({ assertion: grantCallback(), identity: () => 'tenant-a' });

    await expect(call(empty.source)).rejects.toThrow(RemoteAuthError);
    await expect(call(empty.source)).rejects.toThrow(/returned no usable grant/);
    await expect(call(plain.source)).rejects.toThrow(/a grant for another identity/);
  });

  it('gives the callers waiting on a failed token request its failure, without another grant', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    fakeNetwork({
      tokenAnswer: async () => {
        await held;
        throw new TypeError('fetch failed');
      },
    });
    const { source, assertion } = sourceOf();

    const first = call(source);
    const waiting = call(source);
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();

    await expect(first).rejects.toThrow('fetch failed');
    await expect(waiting).rejects.toThrow('fetch failed');
    expect(assertion).toHaveBeenCalledTimes(1);
  });

  it("keeps a remote server's error code only when well formed, and cuts its description to one line of 200", async () => {
    fakeNetwork({
      tokenAnswer: () => json({ error: 'Bad Thing', error_description: `line one\n${'x'.repeat(5_000)}` }, 400),
    });
    const { source } = sourceOf();

    const refusal = (await call(source).catch((error: unknown) => error)) as RemoteAuthError;

    expect(refusal).toBeInstanceOf(RemoteAuthError);
    expect(refusal.error).toBeUndefined();
    expect(refusal.errorDescription).toHaveLength(200);
    expect(refusal.errorDescription).not.toContain('\n');
    expect(refusal.message).not.toContain('\n');
    expect(refusal.message).toContain(
      'the token endpoint answered HTTP 400, with this text from the remote server: "line one',
    );
  });

  it("keeps a well-formed error code of the remote's authorization server", async () => {
    fakeNetwork({ tokenAnswer: () => json({ error: 'invalid_grant', error_description: 'grant expired' }, 400) });
    const { source } = sourceOf();

    await expect(call(source)).rejects.toMatchObject({ error: 'invalid_grant', errorDescription: 'grant expired' });
  });
});

describe('RemoteWagTokenSource: DPoP-bound tokens', () => {
  const dpopAnswer = (request: SentRequest, count: number) =>
    request.headers.get('dpop')
      ? json({ access_token: `dpop-token-${count}`, token_type: 'DPoP', expires_in: 300, scope: '' })
      : json({ access_token: `token-${count}`, token_type: 'Bearer', expires_in: 300, scope: '' });

  it('sends every request with the DPoP scheme and a proof from the key that bound the token, never as Bearer', async () => {
    const { tokenRequests, mcpRequests } = fakeNetwork({ tokenAnswer: dpopAnswer });
    const { source } = sourceOf({ dpop: true });

    await call(source);
    await call(source);

    const tokenProof = tokenRequests[0]?.headers.get('dpop') ?? '';
    expect(decodeJwt(tokenProof)).toMatchObject({ htm: 'POST', htu: TOKEN_ENDPOINT });
    expect(mcpRequests).toHaveLength(2);
    for (const request of mcpRequests) {
      expect(request.headers.get('authorization')).toBe('DPoP dpop-token-1');
      const proof = request.headers.get('dpop') ?? '';
      expect(decodeProtectedHeader(proof).jwk).toEqual(decodeProtectedHeader(tokenProof).jwk);
      expect(decodeJwt(proof)).toMatchObject({ htm: 'POST', htu: REMOTE, ath: dpopAccessTokenHash('dpop-token-1') });
    }
    expect(mcpRequests.some((request) => request.headers.get('authorization')?.startsWith('Bearer'))).toBe(false);
  });

  it("answers the remote's use_dpop_nonce with the same token and a proof carrying the nonce", async () => {
    const { tokenRequests, mcpRequests } = fakeNetwork({ tokenAnswer: dpopAnswer, remoteAsksNonce: true });
    const { source } = sourceOf({ dpop: true });

    await expect(call(source)).resolves.toMatchObject({ status: 200 });

    expect(tokenRequests).toHaveLength(1);
    expect(mcpRequests).toHaveLength(2);
    expect(decodeJwt(mcpRequests[1]?.headers.get('dpop') ?? '')['nonce']).toBe('remote-nonce');
  });

  it("answers the token endpoint's use_dpop_nonce with a new grant and the nonce", async () => {
    const { tokenRequests } = fakeNetwork({
      tokenAnswer: (request, count) =>
        decodeJwt(request.headers.get('dpop') ?? '')['nonce'] === 'as-nonce'
          ? dpopAnswer(request, count)
          : json({ error: 'use_dpop_nonce' }, 400, { 'DPoP-Nonce': 'as-nonce' }),
    });
    const { source, assertion } = sourceOf({ dpop: true });

    await expect(call(source)).resolves.toMatchObject({ status: 200 });

    expect(assertion).toHaveBeenCalledTimes(2);
    expect(tokenRequests.map((request) => request.form['assertion'])).toEqual(['wag-1', 'wag-2']);
  });

  it("uses the nonce a successful token answer sent for the next token request's proof", async () => {
    let expectedNonce = 'as-nonce-1';
    let issuedNonces = 1;
    const { tokenRequests } = fakeNetwork({
      tokenAnswer: (request, count) => {
        if (decodeJwt(request.headers.get('dpop') ?? '')['nonce'] !== expectedNonce) {
          return json({ error: 'use_dpop_nonce' }, 400, { 'DPoP-Nonce': expectedNonce });
        }
        expectedNonce = `as-nonce-${++issuedNonces}`;
        return json({ access_token: `dpop-token-${count}`, token_type: 'DPoP', expires_in: 60 }, 200, {
          'DPoP-Nonce': expectedNonce,
        });
      },
    });
    let clock = 1_000_000;
    const { source } = sourceOf({ dpop: true }, { now: () => clock });

    await expect(call(source)).resolves.toMatchObject({ status: 200 });
    clock += 60_000;
    await expect(call(source)).resolves.toMatchObject({ status: 200 });

    expect(tokenRequests).toHaveLength(3);
    expect(decodeJwt(tokenRequests[2]?.headers.get('dpop') ?? '')['nonce']).toBe('as-nonce-2');
  });

  it('refuses a DPoP token when no proof was sent', async () => {
    fakeNetwork({ tokenAnswer: () => json({ access_token: 'bound', token_type: 'DPoP', expires_in: 300 }) });
    const { source } = sourceOf();

    await expect(call(source)).rejects.toThrow(/answered with a DPoP token, but no proof was sent/);
  });

  it('uses a Bearer token as Bearer when the server did not bind it', async () => {
    const { mcpRequests } = fakeNetwork();
    const { source } = sourceOf({ dpop: true });

    await call(source);

    expect(mcpRequests[0]?.headers.get('authorization')).toBe('Bearer token-1');
    expect(mcpRequests[0]?.headers.get('dpop')).toBeNull();
  });
});

describe('RemoteWagTokenSource: the token cache', () => {
  let clock: number;
  const now = () => clock;

  beforeEach(() => {
    clock = 1_000_000;
  });

  it('renews a token of expires_in 20 with a 5 s margin', async () => {
    const { tokenRequests } = fakeNetwork({
      tokenAnswer: (_request, count) => json({ access_token: `token-${count}`, token_type: 'Bearer', expires_in: 20 }),
    });
    const { source } = sourceOf({}, { now });

    await call(source);
    clock += 14_999;
    await call(source);
    expect(tokenRequests).toHaveLength(1);

    clock += 1;
    await call(source);
    expect(tokenRequests).toHaveLength(2);
  });

  it('treats a token without expires_in as one that expires in 60 s', async () => {
    const { tokenRequests } = fakeNetwork({
      tokenAnswer: (_request, count) => json({ access_token: `token-${count}`, token_type: 'Bearer' }),
    });
    const { source } = sourceOf({}, { now });

    await call(source);
    clock += 44_999;
    await call(source);
    expect(tokenRequests).toHaveLength(1);

    clock += 1;
    await call(source);
    expect(tokenRequests).toHaveLength(2);
  });

  it('renews a long-lived token 30 s before it expires', async () => {
    const { tokenRequests } = fakeNetwork();
    const { source } = sourceOf({}, { now });

    await call(source);
    clock += 269_999;
    await call(source);
    expect(tokenRequests).toHaveLength(1);

    clock += 1;
    await call(source);
    expect(tokenRequests).toHaveLength(2);
  });

  it('gives callers with different identities different tokens', async () => {
    const { mcpRequests } = fakeNetwork();
    const assertion = jest.fn(async (request: RemoteWagAssertionRequest) => ({
      assertion: `wag-for-${request.identity}`,
      identity: request.identity,
    }));
    const { source } = sourceOf({
      assertion,
      identity: (authInfo) => `tenant-${authInfo?.clientId ?? 'none'}`,
    });

    await call(source, { clientId: 'a' });
    await call(source, { clientId: 'b' });
    await call(source, { clientId: 'a' });

    expect(assertion).toHaveBeenCalledTimes(2);
    expect(assertion.mock.calls.map(([request]) => request.identity)).toEqual(['tenant-a', 'tenant-b']);
    expect(mcpRequests.map((request) => request.headers.get('authorization'))).toEqual([
      'Bearer token-1',
      'Bearer token-2',
      'Bearer token-1',
    ]);
  });

  it('renews once when the remote refuses a token it accepted before, then surfaces the second 401', async () => {
    let accepting = true;
    const { tokenRequests, mcpRequests } = fakeNetwork({ remoteAccepts: () => accepting });
    const { source, assertion } = sourceOf({}, { now });

    await call(source);
    accepting = false;
    const response = await call(source);

    expect(response.status).toBe(401);
    expect(tokenRequests).toHaveLength(2);
    expect(assertion).toHaveBeenCalledTimes(2);
    expect(mcpRequests.map((request) => request.headers.get('authorization'))).toEqual([
      'Bearer token-1',
      'Bearer token-1',
      'Bearer token-2',
    ]);
  });

  it('renews a refused token that the remote accepted before, and keeps going with the new one', async () => {
    let refused: string | undefined;
    const { tokenRequests } = fakeNetwork({ remoteAccepts: (token) => token !== refused });
    const { source } = sourceOf({}, { now });

    await call(source);
    refused = 'token-1';

    await expect(call(source)).resolves.toMatchObject({ status: 200 });
    await expect(call(source)).resolves.toMatchObject({ status: 200 });
    expect(tokenRequests).toHaveLength(2);
  });

  it('backs off 1 s, 2 s, 4 s and so on up to 60 s while the remote refuses new tokens', async () => {
    fakeNetwork({ remoteAccepts: () => false });
    const { source, assertion } = sourceOf({}, { now });
    const waits: number[] = [];

    await expect(call(source)).resolves.toMatchObject({ status: 401 });
    for (const expected of [1, 2, 4, 8, 16, 32, 60, 60]) {
      const calls = assertion.mock.calls.length;
      clock += expected * 1000 - 1;
      await expect(call(source)).rejects.toThrow(RemoteAuthError);
      expect(assertion).toHaveBeenCalledTimes(calls);

      clock += 1;
      await expect(call(source)).resolves.toMatchObject({ status: 401 });
      expect(assertion).toHaveBeenCalledTimes(calls + 1);
      waits.push(expected);
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
  });

  it("keeps a newer token's backoff when a request with an older token succeeds later", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { fetchMock } = fakeNetwork({ remoteAccepts: (token) => token !== 'token-2' });
    const network = fetchMock.getMockImplementation() as typeof fetch;
    fetchMock.mockImplementation(async (input, init) => {
      const isFirstToken = new Headers(init?.headers).get('authorization') === 'Bearer token-1';
      if (String(input) === REMOTE && isFirstToken) await held;
      return network(input, init);
    });
    const { source, assertion } = sourceOf({}, { now });

    const slow = call(source);
    await new Promise((resolve) => setTimeout(resolve, 10));
    clock += 270_000;
    await expect(call(source)).resolves.toMatchObject({ status: 401 });
    release();
    await expect(slow).resolves.toMatchObject({ status: 200 });

    await expect(call(source)).rejects.toThrow(/no other one is asked for during the next 1 s/);
    expect(assertion).toHaveBeenCalledTimes(2);
  });

  it('keeps at most 1000 refusal records, dropping the ones whose wait ended first', async () => {
    fakeNetwork({ remoteAccepts: () => false });
    const assertion = jest.fn(async (request: RemoteWagAssertionRequest) => ({
      assertion: `wag-for-${request.identity}`,
      identity: request.identity,
    }));
    const { source } = sourceOf({ assertion, identity: (authInfo) => `caller-${authInfo?.clientId}` }, { now });
    const backoffs = (source as unknown as { backoffs: Map<string, unknown> }).backoffs;

    await call(source, { clientId: 'early' });
    clock += 120_000;
    for (let index = 0; index < 1_000; index++) await call(source, { clientId: String(index) });

    expect(backoffs.size).toBe(1_000);
    expect([...backoffs.keys()].some((key) => key.includes('caller-early'))).toBe(false);
    await expect(call(source, { clientId: '999' })).rejects.toThrow(/no other one is asked for/);
  });

  it('starts the backoff over once the remote accepts a token', async () => {
    let accepting = false;
    fakeNetwork({ remoteAccepts: () => accepting });
    const { source, assertion } = sourceOf({}, { now });

    await call(source);
    clock += 1_000;
    await call(source);
    clock += 2_000;
    accepting = true;
    await expect(call(source)).resolves.toMatchObject({ status: 200 });
    accepting = false;
    clock += 300_000;
    await call(source);

    const calls = assertion.mock.calls.length;
    clock += 1_000;
    await expect(call(source)).resolves.toMatchObject({ status: 401 });
    expect(assertion).toHaveBeenCalledTimes(calls + 1);
  });
});
