/**
 * LocalPrimaryAuth — remote mode's provider endpoints. By default each endpoint providerConfig does not set is the
 * provider URL followed by a standard path, and the first such server logs a warning naming
 * `providerConfig.discoveryEnabled`. With it, the endpoints come from the provider's RFC 8414 or OpenID metadata.
 */
import 'reflect-metadata';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

const NOTE = 'Set providerConfig.discoveryEnabled';

function createProviders(warn: jest.Mock) {
  const logger: Record<string, unknown> = { info: jest.fn(), warn, error: jest.fn(), debug: jest.fn() };
  logger['child'] = () => logger;
  return {
    getActiveScope: () => ({
      logger,
      metadata: { http: { port: 3001 } },
      registryFlows: jest.fn().mockResolvedValue(undefined),
    }),
    injectProvider: jest.fn(),
    addDynamicProviders: jest.fn().mockResolvedValue(undefined),
  } as never;
}

async function remoteAuth(providerConfig?: Record<string, unknown>, provider = 'https://idp.example.com/tenant') {
  const warn = jest.fn();
  const auth = new LocalPrimaryAuth(
    { fullPath: '', onDispose: jest.fn(), metadata: { info: { name: 'Test Server' } } } as never,
    createProviders(warn),
    { mode: 'remote', provider, clientId: 'remote-client', ...(providerConfig && { providerConfig }) } as never,
  );
  await auth.ready;
  const config = auth.getProviderConfig(auth.remoteProviderId as string);
  const notes = warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes(NOTE));
  return { config, notes };
}

const METADATA = {
  issuer: 'https://idp.example.com/tenant',
  authorization_endpoint: 'https://idp.example.com/tenant/oauth2/v2/authorize',
  token_endpoint: 'https://idp.example.com/tenant/oauth2/v2/token',
  userinfo_endpoint: 'https://graph.example.com/oidc/userinfo',
  jwks_uri: 'https://idp.example.com/tenant/discovery/keys',
};

/** Answer the OpenID metadata at the issuer path with `metadata`, and 404 everywhere else. */
function serveMetadata(metadata: Record<string, unknown>): jest.SpyInstance {
  return jest
    .spyOn(global, 'fetch')
    .mockImplementation(async (input: RequestInfo | URL) =>
      String(input) === 'https://idp.example.com/tenant/.well-known/openid-configuration'
        ? new Response(JSON.stringify(metadata), { headers: { 'content-type': 'application/json' } })
        : new Response('not found', { status: 404 }),
    );
}

describe('LocalPrimaryAuth — remote-mode provider endpoints', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // First: the warning is logged once per process
  it('appends the standard paths by default, fetches nothing, and warns once naming the option', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');

    const first = await remoteAuth();
    const second = await remoteAuth();

    expect(first.config?.authorizationEndpoint).toBe('https://idp.example.com/tenant/authorize');
    expect(first.config?.tokenEndpoint).toBe('https://idp.example.com/tenant/token');
    expect(first.config?.userInfoEndpoint).toBe('https://idp.example.com/tenant/userinfo');
    expect(first.config?.jwksUri).toBe('https://idp.example.com/tenant/.well-known/jwks.json');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(first.notes).toHaveLength(1);
    expect(second.notes).toHaveLength(0);
  });

  it("reads the endpoints from the provider's metadata with discoveryEnabled", async () => {
    serveMetadata(METADATA);

    const { config, notes } = await remoteAuth({ discoveryEnabled: true });

    expect(config?.authorizationEndpoint).toBe(METADATA.authorization_endpoint);
    expect(config?.tokenEndpoint).toBe(METADATA.token_endpoint);
    expect(config?.userInfoEndpoint).toBe(METADATA.userinfo_endpoint);
    expect(config?.jwksUri).toBe(METADATA.jwks_uri);
    expect(notes).toHaveLength(0);
  });

  it('keeps an endpoint providerConfig sets over the discovered one', async () => {
    serveMetadata(METADATA);

    const { config } = await remoteAuth({ discoveryEnabled: true, userInfoEndpoint: 'https://idp.example.com/me' });

    expect(config?.userInfoEndpoint).toBe('https://idp.example.com/me');
    expect(config?.tokenEndpoint).toBe(METADATA.token_endpoint);
  });

  it('fails startup when the metadata names another issuer', async () => {
    serveMetadata({ ...METADATA, issuer: 'https://attacker.example.com' });

    await expect(remoteAuth({ discoveryEnabled: true })).rejects.toThrow(/no authorization server metadata/);
  });

  it('fails startup when the metadata sends credentials to an http endpoint of an https provider', async () => {
    serveMetadata({ ...METADATA, token_endpoint: 'http://idp.example.com/tenant/token' });

    await expect(remoteAuth({ discoveryEnabled: true })).rejects.toThrow(/no usable authorization_endpoint/);
  });

  it('fails startup when no metadata is found', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response('not found', { status: 404 }));

    await expect(remoteAuth({ discoveryEnabled: true })).rejects.toThrow(/no authorization server metadata/);
  });
});
