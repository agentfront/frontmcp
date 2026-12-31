/**
 * `remoteAuth: { mode: 'oauth', clientId, clientKey }`: the client signs a new assertion for each token request, for
 * the issuer that the metadata it verified names. Only `fetch` is replaced.
 */
import { decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, type JWK } from 'jose';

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
      return json({ issuer: url.origin, token_endpoint: `${url.origin}/token`, ...metadata });
    }
    if (init?.method !== 'POST') return json({}, 404);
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

  it('names the issuer as the metadata spells it, not as the option does', async () => {
    const tokenRequests = fakeNetwork({ metadata: { issuer: 'http://auth.test/' } });

    await source().authorization();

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
      /private_key_jwt is not one of them/,
    ],
    [
      'only other algorithms',
      { metadata: { token_endpoint_auth_signing_alg_values_supported: ['RS256', 'PS256'] } },
      {},
      /does not list ES256/,
    ],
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

    expect(() => source({ issuer: undefined, tokenUrl })).toThrow(/clientKey needs remoteAuth\.issuer/);
    expect(() => source({ clientKey: publicHalf })).toThrow(/remoteAuth\.clientKey is a public key/);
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
    expect(refusalOf({ clientKey })).toMatch(/takes clientKey with a clientId/);
    expect(refusalOf({ clientId: 'a', clientKey, tokenUrl })).toMatch(/needs issuer beside tokenUrl/);
    expect(refusalOf({ clientId: 'a', clientKey, tokenUrl, issuer: 'https://auth.example' })).toBe('');
  });

  it('is refused when it is not a private key, by an error that shows no value', () => {
    const symmetric = { kty: 'oct', k: 'c3VwZXItc2VjcmV0' };

    const refusal = refusalOf({ clientId: 'a', clientKey: symmetric });

    expect(refusal).toMatch(/remoteAuth\.clientKey: it must be a private RSA, EC or Ed25519 JWK/);
    expect(refusal).not.toContain(symmetric.k);
  });
});
