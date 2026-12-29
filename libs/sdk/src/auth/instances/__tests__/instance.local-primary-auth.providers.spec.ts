/**
 * LocalPrimaryAuth — declarative `auth.providers` → registerProvider bridge.
 *
 * Verifies that upstream providers declared on `mode: 'local'` are registered
 * into the upstream-provider registry during initialize(): canonical endpoint
 * names, the authorizeUrl/tokenUrl aliases, name/scopes defaulting, and the
 * computed per-provider callback URL (`${issuer}/oauth/provider/${id}/callback`).
 * Also confirms the default (no providers) path registers nothing.
 */
import 'reflect-metadata';

import * as os from 'node:os';
import * as path from 'node:path';

import { mkdtemp, rm } from '@frontmcp/utils';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

function createProviders() {
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn().mockReturnThis(),
  };
  const activeScope = {
    logger,
    metadata: { http: { port: 3001 } },
    registryFlows: jest.fn().mockResolvedValue(undefined),
  };
  return {
    getActiveScope: () => activeScope,
    injectProvider: jest.fn(),
    addDynamicProviders: jest.fn().mockResolvedValue(undefined),
  } as never;
}

function createScope() {
  return { fullPath: '', onDispose: jest.fn(), metadata: { info: { name: 'Test Server' } } } as never;
}

async function makeAuth(options: Record<string, unknown>) {
  // Remote mode reads its provider's metadata by default (BC2-024); these stand-in providers serve none, so the
  // tests keep the 1.x appended endpoints
  const providerConfig = { discoveryEnabled: false, ...(options['providerConfig'] as object | undefined) };
  const withEndpoints = options['mode'] === 'remote' ? { ...options, providerConfig } : options;
  const auth = new LocalPrimaryAuth(createScope(), createProviders(), withEndpoints as never);
  await auth.ready;
  return auth;
}

describe('LocalPrimaryAuth — declarative providers bridge', () => {
  it('registers a provider declared with canonical endpoint names', async () => {
    const auth = await makeAuth({
      mode: 'local',
      providers: [
        {
          id: 'github',
          name: 'GitHub',
          authorizationEndpoint: 'https://github.example.com/authorize',
          tokenEndpoint: 'https://github.example.com/token',
          userInfoEndpoint: 'https://github.example.com/user',
          clientId: 'gh-client',
          clientSecret: 'gh-secret',
          scopes: ['read:user', 'repo'],
        },
      ],
    });

    const config = auth.getProviderConfig('github');
    expect(config).toBeDefined();
    expect(config?.id).toBe('github');
    expect(config?.name).toBe('GitHub');
    expect(config?.authorizationEndpoint).toBe('https://github.example.com/authorize');
    expect(config?.tokenEndpoint).toBe('https://github.example.com/token');
    expect(config?.userInfoEndpoint).toBe('https://github.example.com/user');
    expect(config?.clientId).toBe('gh-client');
    expect(config?.clientSecret).toBe('gh-secret');
    expect(config?.scopes).toEqual(['read:user', 'repo']);
    // callbackUrl computed from the issuer.
    expect(config?.callbackUrl).toBe(`${auth.issuer}/oauth/provider/github/callback`);
  });

  it('maps authorizeUrl/tokenUrl aliases and defaults name/scopes', async () => {
    const auth = await makeAuth({
      mode: 'local',
      providers: [
        {
          id: 'slack',
          authorizeUrl: 'https://slack.example.com/authorize',
          tokenUrl: 'https://slack.example.com/token',
          clientId: 'slack-client',
        },
      ],
    });

    const config = auth.getProviderConfig('slack');
    expect(config).toBeDefined();
    expect(config?.authorizationEndpoint).toBe('https://slack.example.com/authorize');
    expect(config?.tokenEndpoint).toBe('https://slack.example.com/token');
    // name defaults to id, scopes default to [].
    expect(config?.name).toBe('slack');
    expect(config?.scopes).toEqual([]);
    expect(config?.callbackUrl).toBe(`${auth.issuer}/oauth/provider/slack/callback`);
  });

  it('registers every provider in a multi-provider config', async () => {
    const auth = await makeAuth({
      mode: 'local',
      providers: [
        {
          id: 'github',
          authorizationEndpoint: 'https://github.example.com/authorize',
          tokenEndpoint: 'https://github.example.com/token',
          clientId: 'gh-client',
        },
        {
          id: 'slack',
          authorizeUrl: 'https://slack.example.com/authorize',
          tokenUrl: 'https://slack.example.com/token',
          clientId: 'slack-client',
        },
        {
          id: 'jira',
          authorizationEndpoint: 'https://jira.example.com/authorize',
          tokenEndpoint: 'https://jira.example.com/token',
          clientId: 'jira-client',
        },
      ],
    });

    expect(auth.getProviderConfig('github')).toBeDefined();
    expect(auth.getProviderConfig('slack')).toBeDefined();
    expect(auth.getProviderConfig('jira')).toBeDefined();
  });

  it('registers nothing when no providers are declared (default preserved)', async () => {
    const auth = await makeAuth({ mode: 'local' });
    expect(auth.getProviderConfig('github')).toBeUndefined();
  });

  it('fails fast (rejects ready) when a declared provider is missing both endpoints', async () => {
    // A provider with neither authorizationEndpoint/authorizeUrl nor
    // tokenEndpoint/tokenUrl must reject initialize() rather than register a
    // half-configured provider the federated flow could fall through.
    await expect(makeAuth({ mode: 'local', providers: [{ id: 'bad', clientId: 'x' }] })).rejects.toThrow(
      /bad|endpoint/i,
    );
  });

  it('registers nothing in public mode even if a providers array leaks in', async () => {
    const auth = await makeAuth({
      mode: 'public',
      // public mode has no `providers` field; ensure the bridge no-ops.
      providers: [
        {
          id: 'github',
          authorizationEndpoint: 'https://github.example.com/authorize',
          tokenEndpoint: 'https://github.example.com/token',
          clientId: 'gh-client',
        },
      ],
    });
    expect(auth.getProviderConfig('github')).toBeUndefined();
  });
});

describe('LocalPrimaryAuth — remote-mode single upstream provider', () => {
  it('registers the flat remote config as one upstream provider with derived endpoints', async () => {
    const auth = await makeAuth({
      mode: 'remote',
      provider: 'https://auth.example.com',
      clientId: 'remote-client',
      clientSecret: 'remote-secret',
      scopes: ['openid', 'profile', 'email'],
    });

    // Provider id is derived from the provider hostname (dots → underscores).
    const id = auth.remoteProviderId;
    expect(id).toBe('auth_example_com');

    const config = auth.getProviderConfig(id!);
    expect(config).toBeDefined();
    // Endpoints derived from the base URL using standard OIDC paths.
    expect(config?.authorizationEndpoint).toBe('https://auth.example.com/authorize');
    expect(config?.tokenEndpoint).toBe('https://auth.example.com/token');
    expect(config?.userInfoEndpoint).toBe('https://auth.example.com/userinfo');
    expect(config?.jwksUri).toBe('https://auth.example.com/.well-known/jwks.json');
    expect(config?.clientId).toBe('remote-client');
    expect(config?.clientSecret).toBe('remote-secret');
    expect(config?.scopes).toEqual(['openid', 'profile', 'email']);
    expect(config?.callbackUrl).toBe(`${auth.issuer}/oauth/provider/${id}/callback`);
  });

  it('honors providerConfig endpoint overrides and explicit id', async () => {
    const auth = await makeAuth({
      mode: 'remote',
      provider: 'https://legacy-idp.example.com',
      clientId: 'legacy-client',
      providerConfig: {
        id: 'legacy',
        name: 'Legacy IdP',
        authEndpoint: 'https://legacy-idp.example.com/auth',
        tokenEndpoint: 'https://legacy-idp.example.com/oauth/token',
        userInfoEndpoint: 'https://legacy-idp.example.com/me',
        jwksUri: 'https://legacy-idp.example.com/keys',
      },
    });

    expect(auth.remoteProviderId).toBe('legacy');
    const config = auth.getProviderConfig('legacy');
    expect(config?.name).toBe('Legacy IdP');
    expect(config?.authorizationEndpoint).toBe('https://legacy-idp.example.com/auth');
    expect(config?.tokenEndpoint).toBe('https://legacy-idp.example.com/oauth/token');
    expect(config?.userInfoEndpoint).toBe('https://legacy-idp.example.com/me');
    expect(config?.jwksUri).toBe('https://legacy-idp.example.com/keys');
  });

  it('defaults scopes to ["openid"] when none are provided', async () => {
    const auth = await makeAuth({
      mode: 'remote',
      provider: 'https://auth.example.com',
      clientId: 'remote-client',
    });
    const config = auth.getProviderConfig(auth.remoteProviderId!);
    expect(config?.scopes).toEqual(['openid']);
  });

  it('strips a trailing slash from the provider base URL when deriving endpoints', async () => {
    const auth = await makeAuth({
      mode: 'remote',
      provider: 'https://auth.example.com/',
      clientId: 'remote-client',
    });
    const config = auth.getProviderConfig(auth.remoteProviderId!);
    expect(config?.authorizationEndpoint).toBe('https://auth.example.com/authorize');
    expect(config?.tokenEndpoint).toBe('https://auth.example.com/token');
  });

  it('does not register a provider when clientId is missing and dcrEnabled is off', async () => {
    const auth = await makeAuth({
      mode: 'remote',
      provider: 'https://auth.example.com',
      // no clientId — registration is skipped, remoteProviderId still derived.
    });
    expect(auth.remoteProviderId).toBe('auth_example_com');
    expect(auth.getProviderConfig('auth_example_com')).toBeUndefined();
  });

  describe('providerConfig.dcrEnabled', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    function mockRegistration(response: () => Response): jest.SpyInstance {
      return jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
          return new Response(
            JSON.stringify({
              issuer: 'https://auth.example.com',
              registration_endpoint: 'https://auth.example.com/register',
            }),
            { status: 200 },
          );
        }
        if (url === 'https://auth.example.com/register') return response();
        return new Response('not found', { status: 404 });
      });
    }

    it('registers with the provider and signs in with the registered client', async () => {
      const fetchSpy = mockRegistration(
        () => new Response(JSON.stringify({ client_id: 'dcr-client', client_secret: 'dcr-secret' }), { status: 201 }),
      );

      const auth = await makeAuth({
        mode: 'remote',
        provider: 'https://auth.example.com',
        providerConfig: { dcrEnabled: true },
      });

      const config = auth.getProviderConfig('auth_example_com');
      expect(config?.clientId).toBe('dcr-client');
      expect(config?.clientSecret).toBe('dcr-secret');
      const registration = fetchSpy.mock.calls.find(([url]) => String(url) === 'https://auth.example.com/register');
      expect(JSON.parse(String(registration?.[1]?.body)).redirect_uris).toEqual([config?.callbackUrl]);
    });

    it('fails startup when the provider refuses the registration', async () => {
      mockRegistration(() => new Response(JSON.stringify({ error: 'access_denied' }), { status: 403 }));

      const auth = new LocalPrimaryAuth(createScope(), createProviders(), {
        mode: 'remote',
        provider: 'https://auth.example.com',
        providerConfig: { dcrEnabled: true, discoveryEnabled: false },
      } as never);

      await expect(auth.ready).rejects.toThrow(
        'Dynamic client registration with https://auth.example.com failed: https://auth.example.com/register answered 403: access_denied',
      );
    });

    it('uses a configured clientId instead of registering', async () => {
      const fetchSpy = mockRegistration(() => new Response('{}', { status: 500 }));

      const auth = await makeAuth({
        mode: 'remote',
        provider: 'https://auth.example.com',
        clientId: 'manual-client',
        providerConfig: { dcrEnabled: true },
      });

      expect(auth.getProviderConfig('auth_example_com')?.clientId).toBe('manual-client');
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  it('does not register a remote provider in local mode', async () => {
    const auth = await makeAuth({ mode: 'local' });
    expect(auth.remoteProviderId).toBeUndefined();
  });
});

describe('LocalPrimaryAuth — exchangeProviderCode upstream validation', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  async function authWithGithub() {
    return makeAuth({
      mode: 'local',
      providers: [
        {
          id: 'github',
          authorizeUrl: 'https://gh.example.com/authorize',
          tokenUrl: 'https://gh.example.com/token',
          clientId: 'gh-client',
        },
      ],
    });
  }

  // A 200 without access_token must be treated as an exchange error so the
  // federated flow halts and never mints a JWT that claims the provider is
  // linked while the orchestration token store holds an empty credential.
  it('rejects a 200 response that omits access_token', async () => {
    const auth = await authWithGithub();
    global.fetch = jest.fn().mockResolvedValue(Response.json({ token_type: 'Bearer' })) as never;

    const result = await auth.exchangeProviderCode('github', 'code-123');
    expect('error' in result).toBe(true);
    expect((result as { error: string }).error).toBe('provider_error');
  });

  it('rejects a 200 response with an empty access_token', async () => {
    const auth = await authWithGithub();
    global.fetch = jest.fn().mockResolvedValue(Response.json({ access_token: '' })) as never;

    const result = await auth.exchangeProviderCode('github', 'code-123');
    expect('error' in result).toBe(true);
  });

  it('returns the token payload when access_token is present', async () => {
    const auth = await authWithGithub();
    const answer = Response.json({ access_token: 'gho_abc', token_type: 'Bearer', expires_in: 3600 });
    global.fetch = jest.fn().mockResolvedValue(answer) as never;

    const result = await auth.exchangeProviderCode('github', 'code-123');
    expect('error' in result).toBe(false);
    expect((result as { access_token: string }).access_token).toBe('gho_abc');
  });

  it('sends the code exchange and the refresh to the token endpoint without following a redirect', async () => {
    const auth = await authWithGithub();
    const answer = { access_token: 'gho_abc', token_type: 'Bearer' };
    const fetchMock = jest.fn(async (_url: string, _init?: RequestInit) => Response.json(answer));
    global.fetch = fetchMock as never;

    await auth.exchangeProviderCode('github', 'code-123');
    await auth.refreshProviderToken('github', 'refresh-1');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toBe('https://gh.example.com/token');
      expect(init).toEqual(expect.objectContaining({ method: 'POST', redirect: 'manual' }));
    }
  });

  it('answers a provider error when the token endpoint redirects', async () => {
    const auth = await authWithGithub();
    global.fetch = jest.fn().mockRejectedValue(new TypeError('fetch failed: unexpected redirect')) as never;

    const exchanged = await auth.exchangeProviderCode('github', 'code-123');
    const refreshed = await auth.refreshProviderToken('github', 'refresh-1');

    expect((exchanged as { error: string }).error).toBe('provider_error');
    expect((refreshed as { error: string }).error).toBe('provider_error');
  });
});

describe('LocalPrimaryAuth — the userinfo endpoint', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('releases the answer of a userinfo endpoint that redirects to another origin', async () => {
    const auth = await makeAuth({
      mode: 'local',
      providers: [
        {
          id: 'corp',
          authorizeUrl: 'https://idp.example.com/authorize',
          tokenUrl: 'https://idp.example.com/token',
          userInfoEndpoint: 'https://idp.example.com/userinfo',
          clientId: 'corp-client',
        },
      ],
    });
    let cancelled = false;
    global.fetch = jest.fn().mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('moved'));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 302, headers: { location: 'https://elsewhere.example/userinfo' } },
        ),
    ) as never;

    await expect(auth.getProviderUserInfo('corp', 'corp-access-token')).rejects.toThrow(/stable user identity/);
    expect(cancelled).toBe(true);
  });
});

describe('LocalPrimaryAuth — provider token renewals in flight', () => {
  it('does not share a renewal between providers whose id and refresh token read alike joined by a colon', async () => {
    const auth = await makeAuth({ mode: 'local' });
    jest
      .spyOn(auth, 'refreshProviderToken')
      .mockImplementation(async (providerId) => ({ access_token: `renewed-for-${providerId}`, token_type: 'Bearer' }));
    const refresher = auth.providerTokenRefresher();

    const renewals = await Promise.all([refresher?.('a:b', 'c'), refresher?.('a', 'b:c')]);

    expect(renewals.map((renewal) => renewal?.accessToken)).toEqual(['renewed-for-a:b', 'renewed-for-a']);
  });
});

describe('LocalPrimaryAuth — the issuer a provider token renewal names', () => {
  it('is the issuer the renewal started with, though the provider is registered again meanwhile', async () => {
    const auth = await makeAuth({
      mode: 'local',
      providers: [
        {
          id: 'idp',
          authorizeUrl: 'https://old-idp.example/authorize',
          tokenUrl: 'https://old-idp.example/token',
          clientId: 'client',
          issuer: 'https://old-idp.example',
        },
      ],
    });
    const config = auth.getProviderConfig('idp');
    if (!config) throw new Error('provider not registered');
    jest.spyOn(auth, 'refreshProviderToken').mockImplementation(async () => {
      auth.registerProvider({ ...config, issuer: 'https://new-idp.example' });
      return { access_token: 'renewed', token_type: 'Bearer' };
    });

    const renewal = await auth.providerTokenRefresher()?.('idp', 'rt');

    expect(renewal?.issuer).toBe('https://old-idp.example');
  });
});

describe('LocalPrimaryAuth — stored provider tokens across a change of issuer', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-provider-issuer-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  function serverWithIssuer(issuer: string, tokenStorage: unknown = sqliteStorage()) {
    return makeAuth({
      mode: 'local',
      tokenStorage,
      providers: [
        {
          id: 'idp',
          authorizeUrl: `${issuer}/authorize`,
          tokenUrl: `${issuer}/token`,
          clientId: 'client',
          issuer,
        },
      ],
    });
  }

  function sqliteStorage() {
    return { sqlite: { path: path.join(directory, 'tokens.sqlite') } };
  }

  it.each([
    ['memory', () => 'memory'],
    ['SQLite', sqliteStorage],
  ])('drops them from %s storage once the provider is registered with another issuer', async (_name, storage) => {
    const auth = await serverWithIssuer('https://old-idp.example', storage());
    const store = auth.orchestratedTokenStore;
    await store.storeTokens('auth-1', 'idp', { accessToken: 'at', refreshToken: 'rt' });
    const config = auth.getProviderConfig('idp');
    if (!config) throw new Error('provider not registered');

    auth.registerProvider({ ...config, issuer: 'https://new-idp.example' });
    const afterChange = await store.getRefreshToken('auth-1', 'idp');
    auth.registerProvider(config);

    expect(afterChange).toBeNull();
    expect(await store.getRefreshToken('auth-1', 'idp')).toBeNull();
  });

  it("drops a provider's stored tokens after a restart under another issuer, and keeps them under the same one", async () => {
    const before = await serverWithIssuer('https://old-idp.example');
    await before.orchestratedTokenStore.storeTokens('auth-1', 'idp', { accessToken: 'at', refreshToken: 'rt' });

    const sameIssuer = await serverWithIssuer('https://old-idp.example/');
    expect(await sameIssuer.orchestratedTokenStore.getRefreshToken('auth-1', 'idp')).toBe('rt');

    const otherIssuer = await serverWithIssuer('https://new-idp.example');
    expect(await otherIssuer.orchestratedTokenStore.getRefreshToken('auth-1', 'idp')).toBeNull();
  });
});
