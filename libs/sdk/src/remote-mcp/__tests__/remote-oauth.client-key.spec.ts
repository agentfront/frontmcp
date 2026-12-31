/**
 * `remoteAuth: { mode: 'oauth', clientId, clientKey }`: the client signs a new assertion for each token request, for
 * the issuer that the metadata it verified names, with that key or through `signClientAssertion`. A server gets only
 * the kind of credential its metadata lists. Only `fetch` is replaced.
 */
import { decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, type JWK } from 'jose';

import { ClientAssertionKey, type SignClientAssertion } from '@frontmcp/auth';

import { frontMcpRemoteAppMetadataSchema } from '../../common';
import { annotatedFrontMcpAppSchema } from '../../common/schemas';
import { RemoteAuthError } from '../../errors';
import { RemoteOAuthTokenSource, type RemoteOAuthClientCredentials } from '../remote-oauth';

interface Server {
  metadata?: Record<string, unknown>;
  /** The authorization server the remote names. */
  named?: string;
  expiresIn?: number;
}

/** A remote at `http://remote.test/mcp` whose authorization servers publish `metadata`; records each token request. */
function fakeNetwork({ metadata = {}, named = 'http://auth.test', expiresIn = 600 }: Server = {}) {
  const tokenRequests: Array<{ url: string; headers: Headers; form: Record<string, string> }> = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return json({ resource: 'http://remote.test/mcp', authorization_servers: [named] });
    }
    if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
      return json({
        issuer: url.origin,
        token_endpoint: `${url.origin}/token`,
        token_endpoint_auth_methods_supported: ['private_key_jwt', 'client_secret_basic'],
        token_endpoint_auth_signing_alg_values_supported: ['RS256', 'ES256'],
        ...metadata,
      });
    }
    if (init?.method !== 'POST' || url.pathname === '/mcp') return json({}, 404);
    tokenRequests.push({
      url: url.href,
      headers: new Headers(init.headers),
      form: Object.fromEntries(new URLSearchParams(String(init.body))),
    });
    return json({ access_token: `token-${tokenRequests.length}`, token_type: 'Bearer', expires_in: expiresIn });
  });
  return tokenRequests;
}

let clientKey: JWK;

beforeAll(async () => {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  clientKey = { ...(await exportJWK(privateKey)), kid: 'key-1' };
});

afterEach(() => jest.restoreAllMocks());

const source = (extra: Partial<RemoteOAuthClientCredentials> = {}) =>
  new RemoteOAuthTokenSource('status', 'http://remote.test/mcp', {
    clientId: 'help-desk',
    clientKey,
    issuer: 'http://auth.test',
    ...extra,
  });

describe('RemoteOAuthTokenSource with a client key', () => {
  it('authenticates with an assertion for the issuer, and with nothing else', async () => {
    const tokenRequests = fakeNetwork();

    await expect(source({ scope: 'status:read' }).authorization()).resolves.toBe('Bearer token-1');

    const [{ headers, form }] = tokenRequests;
    expect(headers.has('authorization')).toBe(false);
    expect(form).toEqual({
      grant_type: 'client_credentials',
      resource: 'http://remote.test/mcp',
      scope: 'status:read',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: expect.any(String),
    });
    const assertion = form['client_assertion'] ?? '';
    expect(decodeProtectedHeader(assertion)).toEqual({ alg: 'ES256', typ: 'client-authentication+jwt', kid: 'key-1' });
    expect(decodeJwt(assertion)).toMatchObject({ iss: 'help-desk', sub: 'help-desk', aud: 'http://auth.test' });
  });

  it('names the issuer exactly as the metadata and the option spell it', async () => {
    const tokenRequests = fakeNetwork({ metadata: { issuer: 'http://auth.test/' } });

    await source({ issuer: 'http://auth.test/' }).authorization();

    expect(decodeJwt(tokenRequests[0]?.form['client_assertion'] ?? '').aud).toBe('http://auth.test/');
  });

  it('signs a new assertion for each token request', async () => {
    const tokenRequests = fakeNetwork({ expiresIn: 1 });
    const tokens = source();

    await tokens.authorization();
    await tokens.authorization();

    const ids = tokenRequests.map(({ form }) => decodeJwt(form['client_assertion'] ?? '').jti);
    expect(new Set(ids).size).toBe(2);
  });

  it("needs no issuer for the server on the remote's own origin", async () => {
    const tokenRequests = fakeNetwork({ named: 'http://remote.test' });

    await source({ issuer: undefined }).authorization();

    expect(decodeJwt(tokenRequests[0]?.form['client_assertion'] ?? '').aud).toBe('http://remote.test');
  });

  it('sends the assertion of a verified issuer to a tokenUrl set beside it', async () => {
    const tokenRequests = fakeNetwork();

    await source({ tokenUrl: 'http://tokens.test/issue' }).authorization();

    expect(tokenRequests[0]?.url).toBe('http://tokens.test/issue');
    expect(decodeJwt(tokenRequests[0]?.form['client_assertion'] ?? '').aud).toBe('http://auth.test');
  });

  it.each([
    ['another issuer', { metadata: { issuer: 'http://elsewhere.test' } }, {}, /no token endpoint found/],
    ['a server off the origin that the remote names', {}, { issuer: undefined }, /no client assertion goes there/],
    [
      'no private_key_jwt',
      { metadata: { token_endpoint_auth_methods_supported: ['client_secret_basic'] } },
      {},
      /does not list private_key_jwt/,
    ],
    [
      'only other algorithms',
      { metadata: { token_endpoint_auth_signing_alg_values_supported: ['RS256', 'PS256'] } },
      {},
      /does not list ES256/,
    ],
    [
      'nothing said of client assertions',
      { metadata: { token_endpoint_auth_methods_supported: undefined } },
      {},
      /set tokenEndpointAuthMethod to private_key_jwt/,
    ],
    ['an issuer that differs by a trailing slash', { metadata: { issuer: 'http://auth.test/' } }, {}, /exactly that/],
  ] as Array<[string, Server, Partial<RemoteOAuthClientCredentials>, RegExp]>)(
    'sends nothing with %s',
    async (_name, server, extra, reason) => {
      const tokenRequests = fakeNetwork(server);

      const asking = source(extra).authorization();

      await expect(asking).rejects.toThrow(RemoteAuthError);
      await expect(asking).rejects.toThrow(reason);
      expect(tokenRequests).toHaveLength(0);
    },
  );

  it('is refused when it is made with a tokenUrl alone or a key that cannot sign', () => {
    const tokenUrl = 'http://tokens.test/issue';
    const { d: _d, ...publicHalf } = clientKey;

    expect(() => source({ issuer: undefined, tokenUrl })).toThrow(/clientKey and .* need remoteAuth\.issuer/);
    expect(() => source({ clientKey: publicHalf })).toThrow(/remoteAuth\.clientKey is a public key/);
  });
});

describe('RemoteOAuthTokenSource with signClientAssertion', () => {
  const warn = jest.fn();
  const signedBy = (signClientAssertion: SignClientAssertion, extra: Partial<RemoteOAuthClientCredentials> = {}) =>
    new RemoteOAuthTokenSource(
      'status',
      'http://remote.test/mcp',
      { clientId: 'help-desk', signClientAssertion, issuer: 'http://auth.test', ...extra },
      { warn },
    );
  const keyStore: SignClientAssertion = (request) => new ClientAssertionKey(clientKey).sign(request);

  beforeEach(() => warn.mockClear());

  it('asks it for each token request, and says which algorithms the server takes', async () => {
    const tokenRequests = fakeNetwork({ expiresIn: 1 });
    const sign = jest.fn(keyStore);
    const tokens = signedBy(sign);

    await tokens.authorization();
    await tokens.authorization();

    expect(sign).toHaveBeenCalledTimes(2);
    expect(sign.mock.calls[0]?.[0]).toMatchObject({
      issuer: 'http://auth.test',
      clientId: 'help-desk',
      allowedAlgorithms: ['RS256', 'ES256'],
    });
    expect(tokenRequests.map(({ form }) => decodeJwt(form['client_assertion'] ?? '').jti)).toEqual(
      sign.mock.calls.map(([{ jwtId }]) => jwtId),
    );
  });

  it.each([
    ['fails', () => Promise.reject(new Error('the key store does not answer')), 'the key store does not answer'],
    ['returns a JWT for another server', (request) => keyStore({ ...request, issuer: 'http://a.test' }), 'another aud'],
  ] as Array<[string, SignClientAssertion, string]>)(
    'sends nothing when it %s; the log says why, and the caller only that it failed',
    async (_name, sign, reason) => {
      const tokenRequests = fakeNetwork();

      const refusal = (await signedBy(sign)
        .authorization()
        .catch((error: Error) => error)) as Error;

      expect(refusal).toBeInstanceOf(RemoteAuthError);
      expect(refusal.message).toContain('remoteAuth.signClientAssertion gave no client assertion that can be sent');
      expect(refusal.message).not.toContain(reason);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(reason));
      expect(tokenRequests).toHaveLength(0);
    },
  );
});

describe('RemoteOAuthTokenSource with a secret, at a server that takes only signed clients', () => {
  const signedOnly = { metadata: { token_endpoint_auth_methods_supported: ['private_key_jwt'] } };
  const withSecret = { clientKey: undefined, clientSecret: 's3cret' };

  it.each([
    ['the issuer', {}],
    ['a tokenUrl beside the issuer', { tokenUrl: 'http://tokens.test/issue' }],
    ['tokenEndpointAuthMethod client_secret_post', { tokenEndpointAuthMethod: 'client_secret_post' as const }],
    ['tokenEndpointAuthMethod client_secret_basic', { tokenEndpointAuthMethod: 'client_secret_basic' as const }],
  ])('sends the secret nowhere with %s', async (_name, extra) => {
    const tokenRequests = fakeNetwork(signedOnly);

    const asking = source({ ...withSecret, ...extra }).authorization();

    await expect(asking).rejects.toThrow(/remoteAuth does not fit http:\/\/auth\.test: .* does not list client_secret/);
    expect(tokenRequests).toHaveLength(0);
  });

  it("sends it nowhere at the remote's own server", async () => {
    const tokenRequests = fakeNetwork({ ...signedOnly, named: 'http://remote.test' });

    await expect(source({ ...withSecret, issuer: undefined }).authorization()).rejects.toThrow(RemoteAuthError);
    expect(tokenRequests).toHaveLength(0);
  });

  it('sends it in the body to a tokenUrl alone when tokenEndpointAuthMethod says so', async () => {
    const tokenRequests = fakeNetwork();
    const tokenUrl = 'http://tokens.test/issue';

    await source({
      ...withSecret,
      issuer: undefined,
      tokenUrl,
      tokenEndpointAuthMethod: 'client_secret_post',
    }).authorization();

    expect(tokenRequests[0]?.headers.has('authorization')).toBe(false);
    expect(tokenRequests[0]?.form).toMatchObject({ client_id: 'help-desk', client_secret: 's3cret' });
  });
});

describe('remoteAuth.clientKey at start', () => {
  const appWith = (remoteAuth: object) => ({
    name: 'status',
    urlType: 'url',
    url: 'https://status.example/mcp',
    standalone: false,
    remoteAuth: { mode: 'oauth', ...remoteAuth },
  });
  const refusalOf = (remoteAuth: object) =>
    annotatedFrontMcpAppSchema.safeParse(appWith(remoteAuth)).error?.message ?? '';

  it('is kept as it was given', () => {
    const remoteAuth = { clientId: 'help-desk', clientKey };

    expect(frontMcpRemoteAppMetadataSchema.parse(appWith(remoteAuth)).remoteAuth).toEqual({
      mode: 'oauth',
      ...remoteAuth,
    });
  });

  it('is refused beside a secret, without a client id, and with a tokenUrl alone, by an error that names the app', () => {
    const tokenUrl = 'https://auth.example/token';

    expect(refusalOf({ clientId: 'a', clientKey, clientSecret: 's3cret' })).toMatch(/Remote app .*status.*clientKey/);
    expect(refusalOf({ clientKey })).toMatch(/clientKey or signClientAssertion may take the place of clientSecret/);
    expect(refusalOf({ clientId: 'a', clientKey, tokenUrl })).toMatch(/needs issuer beside tokenUrl/);
    expect(refusalOf({ clientId: 'a', clientKey, tokenUrl, issuer: 'https://auth.example' })).toBe('');
    expect(refusalOf({ tokenUrl })).toBe('');
  });

  it('refuses a second credential, a signer that is none, and a method that does not fit, by the name of the option', () => {
    const signClientAssertion = () => 'a JWT';

    expect(refusalOf({ clientId: 'a', signClientAssertion })).toBe('');
    expect(refusalOf({ clientId: 'a', clientKey, signClientAssertion })).toMatch(/takes only one of clientSecret/);
    expect(refusalOf({ clientId: 'a', signClientAssertion: 'https://kms.example' })).toMatch(
      /remoteAuth\.signClientAssertion: it must be a function/,
    );
    expect(refusalOf({ clientId: 'a', clientKey, tokenEndpointAuthMethod: 'client_secret_basic' })).toMatch(
      /client_secret_basic needs clientSecret/,
    );
    expect(refusalOf({ clientId: 'a', clientSecret: 'b', tokenEndpointAuthMethod: 'none' })).toMatch(
      /remoteAuth\.tokenEndpointAuthMethod/,
    );
  });

  it('is refused when it is not a private key, by an error that shows no value', () => {
    const symmetric = { kty: 'oct', k: 'c3VwZXItc2VjcmV0' };

    const refusal = refusalOf({ clientId: 'a', clientKey: symmetric });

    expect(refusal).toMatch(/remoteAuth\.clientKey: it must be a private RSA, EC or Ed25519 JWK/);
    expect(refusal).not.toContain(symmetric.k);
  });
});
