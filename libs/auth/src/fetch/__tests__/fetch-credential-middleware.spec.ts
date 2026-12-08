/**
 * FetchCredentialMiddleware Tests
 *
 * Tests that the middleware correctly injects upstream provider tokens into
 * outgoing fetch requests and handles all edge cases gracefully.
 */
import { CredentialOriginNotAllowedError, isCredentialOriginAllowed } from '../credential-origins';
import {
  FetchCredentialMiddleware,
  providerHeadersCredentials,
  type FrontMcpFetchInit,
  type TokenAccessor,
} from '../fetch-credential-middleware';

describe('FetchCredentialMiddleware', () => {
  const TEST_URL = 'https://api.github.com/user/repos';
  const TEST_TOKEN = 'gho_abc123_test_token';

  function createMockAccessor(tokens: Record<string, string | null> = {}): TokenAccessor {
    return {
      getToken: jest.fn(async (providerId: string) => tokens[providerId] ?? null),
    };
  }

  describe('provider specified with token available', () => {
    it('should inject Authorization header with Bearer token', async () => {
      const accessor = createMockAccessor({ github: TEST_TOKEN });
      const middleware = new FetchCredentialMiddleware(accessor);

      const init: FrontMcpFetchInit = {
        method: 'GET',
        credentials: { provider: 'github' },
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      const headers = new Headers(result.init.headers);
      expect(headers.get('Authorization')).toBe(`Bearer ${TEST_TOKEN}`);
      expect(accessor.getToken).toHaveBeenCalledWith('github');
    });

    it('should remove the credentials field from the returned init', async () => {
      const accessor = createMockAccessor({ github: TEST_TOKEN });
      const middleware = new FetchCredentialMiddleware(accessor);

      const init: FrontMcpFetchInit = {
        method: 'POST',
        credentials: { provider: 'github' },
        body: JSON.stringify({ query: 'test' }),
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      expect(result.init.credentials).toBeUndefined();
      expect(result.init.method).toBe('POST');
      expect(result.init.body).toBe(JSON.stringify({ query: 'test' }));
    });

    it('should resolve the correct provider token', async () => {
      const accessor = createMockAccessor({
        github: 'github-token',
        jira: 'jira-token',
        slack: 'slack-token',
      });
      const middleware = new FetchCredentialMiddleware(accessor);

      const init: FrontMcpFetchInit = {
        credentials: { provider: 'jira' },
      };

      const result = await middleware.applyCredentials('https://jira.example.com/api', init);

      const headers = new Headers(result.init.headers);
      expect(headers.get('Authorization')).toBe('Bearer jira-token');
      expect(accessor.getToken).toHaveBeenCalledWith('jira');
    });
  });

  describe('a connection', () => {
    it("takes the default connection, unset or 'default'", async () => {
      const accessor = createMockAccessor({ github: TEST_TOKEN });
      const middleware = new FetchCredentialMiddleware(accessor);

      const result = await middleware.applyCredentials(TEST_URL, {
        credentials: { provider: 'github', connection: 'default' },
      });

      expect(new Headers(result.init.headers).get('Authorization')).toBe(`Bearer ${TEST_TOKEN}`);
    });

    it("refuses a named connection, which a token accessor can't select, rather than send the default one", async () => {
      const accessor = createMockAccessor({ github: TEST_TOKEN });
      const middleware = new FetchCredentialMiddleware(accessor);

      await expect(
        middleware.applyCredentials(TEST_URL, { credentials: { provider: 'github', connection: 'work' } }),
      ).rejects.toThrow(/named connection/);
      expect(accessor.getToken).not.toHaveBeenCalled();
    });
  });

  describe('no credentials', () => {
    it('should return init unchanged when credentials is undefined', async () => {
      const accessor = createMockAccessor();
      const middleware = new FetchCredentialMiddleware(accessor);

      const init: FrontMcpFetchInit = {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      expect(result.init).toBe(init as RequestInit);
      expect(accessor.getToken).not.toHaveBeenCalled();
    });

    it('should strip invalid object credentials without provider field', async () => {
      const accessor = createMockAccessor();
      const middleware = new FetchCredentialMiddleware(accessor);

      const init: FrontMcpFetchInit = {
        method: 'GET',
        credentials: { foo: 'bar' } as unknown as FrontMcpFetchInit['credentials'],
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      expect(result.init.credentials).toBeUndefined();
      expect(result.init.method).toBe('GET');
      expect(accessor.getToken).not.toHaveBeenCalled();
    });
  });

  describe('standard string credentials', () => {
    it('should pass through "include" unchanged', async () => {
      const accessor = createMockAccessor();
      const middleware = new FetchCredentialMiddleware(accessor);

      const init: FrontMcpFetchInit = {
        method: 'GET',
        credentials: 'include',
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      expect(result.init).toBe(init as RequestInit);
      expect(result.init.credentials).toBe('include');
      expect(accessor.getToken).not.toHaveBeenCalled();
    });

    it('should pass through "same-origin" unchanged', async () => {
      const accessor = createMockAccessor();
      const middleware = new FetchCredentialMiddleware(accessor);

      const init: FrontMcpFetchInit = {
        method: 'GET',
        credentials: 'same-origin',
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      expect(result.init).toBe(init as RequestInit);
      expect(result.init.credentials).toBe('same-origin');
      expect(accessor.getToken).not.toHaveBeenCalled();
    });

    it('should pass through "omit" unchanged', async () => {
      const accessor = createMockAccessor();
      const middleware = new FetchCredentialMiddleware(accessor);

      const init: FrontMcpFetchInit = {
        method: 'GET',
        credentials: 'omit',
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      expect(result.init).toBe(init as RequestInit);
      expect(result.init.credentials).toBe('omit');
      expect(accessor.getToken).not.toHaveBeenCalled();
    });
  });

  describe('provider specified but no token available', () => {
    it('should not inject Authorization header when token is null', async () => {
      const accessor = createMockAccessor({ github: null });
      const middleware = new FetchCredentialMiddleware(accessor);

      const init: FrontMcpFetchInit = {
        method: 'GET',
        credentials: { provider: 'github' },
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      expect(result.init.headers).toBeUndefined();
      expect(result.init.credentials).toBeUndefined();
      expect(result.init.method).toBe('GET');
      expect(accessor.getToken).toHaveBeenCalledWith('github');
    });

    it('should not inject Authorization header when provider is unknown', async () => {
      const accessor = createMockAccessor({});
      const middleware = new FetchCredentialMiddleware(accessor);

      const init: FrontMcpFetchInit = {
        method: 'GET',
        credentials: { provider: 'unknown-provider' },
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      expect(result.init.headers).toBeUndefined();
      expect(result.init.credentials).toBeUndefined();
      expect(accessor.getToken).toHaveBeenCalledWith('unknown-provider');
    });

    it('should remove credentials field even when no token is available', async () => {
      const accessor = createMockAccessor({});
      const middleware = new FetchCredentialMiddleware(accessor);

      const init: FrontMcpFetchInit = {
        method: 'POST',
        credentials: { provider: 'github' },
        body: 'payload',
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      expect(result.init.credentials).toBeUndefined();
      expect(result.init.body).toBe('payload');
      expect(result.init.method).toBe('POST');
    });
  });

  describe('existing headers preserved', () => {
    it('should preserve existing headers when injecting token', async () => {
      const accessor = createMockAccessor({ github: TEST_TOKEN });
      const middleware = new FetchCredentialMiddleware(accessor);

      const init: FrontMcpFetchInit = {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/vnd.github.v3+json',
          'X-Custom-Header': 'custom-value',
        },
        credentials: { provider: 'github' },
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      const headers = new Headers(result.init.headers);
      expect(headers.get('Authorization')).toBe(`Bearer ${TEST_TOKEN}`);
      expect(headers.get('Content-Type')).toBe('application/json');
      expect(headers.get('Accept')).toBe('application/vnd.github.v3+json');
      expect(headers.get('X-Custom-Header')).toBe('custom-value');
    });

    it('should preserve Headers object when injecting token', async () => {
      const accessor = createMockAccessor({ github: TEST_TOKEN });
      const middleware = new FetchCredentialMiddleware(accessor);

      const existingHeaders = new Headers();
      existingHeaders.set('X-Request-Id', '12345');

      const init: FrontMcpFetchInit = {
        method: 'GET',
        headers: existingHeaders,
        credentials: { provider: 'github' },
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      const headers = new Headers(result.init.headers);
      expect(headers.get('Authorization')).toBe(`Bearer ${TEST_TOKEN}`);
      expect(headers.get('X-Request-Id')).toBe('12345');
    });

    it('should override existing Authorization header with vault token', async () => {
      const accessor = createMockAccessor({ github: TEST_TOKEN });
      const middleware = new FetchCredentialMiddleware(accessor);

      const init: FrontMcpFetchInit = {
        method: 'GET',
        headers: {
          Authorization: 'Bearer old-stale-token',
        },
        credentials: { provider: 'github' },
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      const headers = new Headers(result.init.headers);
      expect(headers.get('Authorization')).toBe(`Bearer ${TEST_TOKEN}`);
    });
  });

  describe('other init properties', () => {
    it('should preserve all non-credentials init properties', async () => {
      const accessor = createMockAccessor({ github: TEST_TOKEN });
      const middleware = new FetchCredentialMiddleware(accessor);

      const signal = new AbortController().signal;
      const init: FrontMcpFetchInit = {
        method: 'POST',
        body: JSON.stringify({ data: 'test' }),
        signal,
        credentials: { provider: 'github' },
      };

      const result = await middleware.applyCredentials(TEST_URL, init);

      expect(result.init.method).toBe('POST');
      expect(result.init.body).toBe(JSON.stringify({ data: 'test' }));
      expect(result.init.signal).toBe(signal);
      expect(result.init.credentials).toBeUndefined();
    });
  });
});

describe('providerHeadersCredentials', () => {
  const headersByProvider: Record<string, Record<string, string>> = { maps: { 'X-API-Key': 'maps-key' } };
  const applier = providerHeadersCredentials(
    async (provider) => headersByProvider[provider] ?? {},
    () => ['https://maps.example.com', 'https://x.example.com'],
  );

  it("adds the provider's headers and drops the credentials object", async () => {
    const { init } = await applier.applyCredentials('https://maps.example.com', {
      credentials: { provider: 'maps' },
      headers: { accept: 'application/json' },
    });

    expect(new Headers(init.headers).get('x-api-key')).toBe('maps-key');
    expect(new Headers(init.headers).get('accept')).toBe('application/json');
    expect(init.credentials).toBeUndefined();
  });

  it("adds the headers of the caller's named connection with the provider", async () => {
    const connections = providerHeadersCredentials(
      async (provider, connection) => ({ 'X-API-Key': `${provider}-${connection ?? 'default'}-key` }),
      () => ['https://maps.example.com'],
    );

    const work = await connections.applyCredentials('https://maps.example.com', {
      credentials: { provider: 'maps', connection: 'work' },
    });
    const byDefault = await connections.applyCredentials('https://maps.example.com', {
      credentials: { provider: 'maps' },
    });

    expect(new Headers(work.init.headers).get('x-api-key')).toBe('maps-work-key');
    expect(new Headers(byDefault.init.headers).get('x-api-key')).toBe('maps-default-key');
  });

  it('adds nothing for a provider without a credential', async () => {
    const { init } = await applier.applyCredentials('https://x.example.com', { credentials: { provider: 'none' } });

    expect(new Headers(init.headers).get('authorization')).toBeNull();
    expect(init.credentials).toBeUndefined();
  });

  it('passes standard RequestCredentials through', async () => {
    const { init } = await applier.applyCredentials('https://x.example.com', { credentials: 'include' });

    expect(init.credentials).toBe('include');
  });
});

describe('isCredentialOriginAllowed', () => {
  const origins = ['https://api.example.com', 'https://*.files.example.com', 'http://10.0.0.7:8080'];

  it.each([
    ['https://api.example.com/v1', true],
    ['https://eu.files.example.com/x', true],
    ['https://a.b.files.example.com/x', true],
    ['http://10.0.0.7:8080/health', true],
    ['https://files.example.com/x', false],
    ['http://api.example.com/v1', false],
    ['https://api.example.com:8443/v1', false],
    ['https://evil.example/x', false],
    ['http://10.0.0.8:8080/', false],
    ['http://192.168.1.2/', false],
    ['http://172.20.0.1/', false],
    ['http://169.254.169.254/', false],
    ['http://[fd00::1]/', false],
    ['http://[::ffff:127.0.0.1]/', false],
    ['not a url', false],
  ])('%s is %s', (url, allowed) => {
    expect(isCredentialOriginAllowed(url, origins)).toBe(allowed);
  });
});

describe('providerHeadersCredentials without origins', () => {
  it('refuses the request with CREDENTIAL_ORIGIN_NOT_ALLOWED naming origins, before resolving its headers', async () => {
    const resolveHeaders = jest.fn(async () => ({ Authorization: 'Bearer t' }));
    const applier = providerHeadersCredentials(resolveHeaders, () => undefined);

    const refusal = applier.applyCredentials('https://api.example.com/v1', { credentials: { provider: 'crm' } });

    await expect(refusal).rejects.toBeInstanceOf(CredentialOriginNotAllowedError);
    await expect(refusal).rejects.toMatchObject({
      code: 'CREDENTIAL_ORIGIN_NOT_ALLOWED',
      message: expect.stringContaining('the provider lists no origins; set origins'),
    });
    expect(resolveHeaders).not.toHaveBeenCalled();
  });

  it('refuses a provider whose origins are empty the same way, naming origins', async () => {
    const applier = providerHeadersCredentials(
      async () => ({ Authorization: 'Bearer t' }),
      () => [],
    );

    await expect(
      applier.applyCredentials('https://api.example.com/v1', { credentials: { provider: 'crm' } }),
    ).rejects.toMatchObject({
      code: 'CREDENTIAL_ORIGIN_NOT_ALLOWED',
      message: expect.stringContaining('the provider lists no origins; set origins'),
    });
  });

  it('still passes a request without provider credentials through', async () => {
    const applier = providerHeadersCredentials(
      async () => ({}),
      () => undefined,
    );

    expect((await applier.applyCredentials('https://x.example.com', { credentials: 'omit' })).init.credentials).toBe(
      'omit',
    );
  });
});

describe('providerHeadersCredentials with origins', () => {
  it('refuses a request to an origin the provider does not list, before resolving its headers', async () => {
    const resolveHeaders = jest.fn(async () => ({ Authorization: 'Bearer t' }));
    const applier = providerHeadersCredentials(resolveHeaders, () => ['https://api.example.com']);

    await expect(
      applier.applyCredentials('https://other.example/x', { credentials: { provider: 'crm' } }),
    ).rejects.toThrow(CredentialOriginNotAllowedError);
    expect(resolveHeaders).not.toHaveBeenCalled();
  });
});

describe('providerHeadersCredentials with a wildcard origin', () => {
  const dns = jest.requireActual<typeof import('node:dns')>('node:dns');
  const origins = ['https://api.example.com', 'https://*.files.example.com'];
  let lookup: jest.SpyInstance;

  beforeEach(() => {
    lookup = jest
      .spyOn(dns.promises, 'lookup')
      .mockImplementation((async (hostname: string) =>
        hostname === 'metadata.files.example.com'
          ? [{ address: '169.254.169.254', family: 4 }]
          : [{ address: '203.0.113.10', family: 4 }]) as unknown as typeof dns.promises.lookup);
  });

  afterEach(() => lookup.mockRestore());

  it('resolves no host an exact origin names, and sends with fetch', async () => {
    const applier = providerHeadersCredentials(
      async () => ({ Authorization: 'Bearer t' }),
      () => origins,
    );

    const result = await applier.applyCredentials('https://api.example.com/v1', { credentials: { provider: 'crm' } });

    expect({ send: result.send, lookups: lookup.mock.calls.length }).toEqual({ send: undefined, lookups: 0 });
  });

  it('refuses a host a wildcard names that resolves to a link-local address, before resolving its headers', async () => {
    const resolveHeaders = jest.fn(async () => ({ Authorization: 'Bearer t' }));
    const applier = providerHeadersCredentials(resolveHeaders, () => origins);

    await expect(
      applier.applyCredentials('https://metadata.files.example.com/latest', { credentials: { provider: 'crm' } }),
    ).rejects.toThrow(/resolves to a loopback, private or link-local address/);
    expect(resolveHeaders).not.toHaveBeenCalled();
  });

  it('answers a fetch that connects to the address it checked for a host a wildcard names', async () => {
    const applier = providerHeadersCredentials(
      async () => ({ Authorization: 'Bearer t' }),
      () => origins,
    );

    const result = await applier.applyCredentials('https://eu.files.example.com/f', {
      credentials: { provider: 'crm' },
    });

    expect(typeof result.send).toBe('function');
  });

  it("checks the addresses it connects to against the caller's rules, before resolving its headers", async () => {
    const resolveHeaders = jest.fn(async () => ({ Authorization: 'Bearer t' }));
    const checkAddresses = jest.fn((hostname: string) => {
      throw new Error(`${hostname} is denied`);
    });
    const applier = providerHeadersCredentials(resolveHeaders, () => origins);

    await expect(
      applier.applyCredentials(
        'https://eu.files.example.com/f',
        { credentials: { provider: 'crm' } },
        { checkAddresses },
      ),
    ).rejects.toThrow('eu.files.example.com is denied');
    expect(checkAddresses).toHaveBeenCalledWith('eu.files.example.com', [{ address: '203.0.113.10', family: 4 }]);
    expect(resolveHeaders).not.toHaveBeenCalled();
  });

  it('checks no addresses for an origin listed exactly, which the caller sends itself', async () => {
    const checkAddresses = jest.fn();
    const applier = providerHeadersCredentials(
      async () => ({ Authorization: 'Bearer t' }),
      () => origins,
    );

    await applier.applyCredentials(
      'https://api.example.com/v1',
      { credentials: { provider: 'crm' } },
      { checkAddresses },
    );

    expect(checkAddresses).not.toHaveBeenCalled();
  });

  it("sends a request the checked-address fetch cannot carry with the caller's fallback", async () => {
    const fallback = jest.fn(async () => new Response('via fallback'));
    const applier = providerHeadersCredentials(
      async () => ({ Authorization: 'Bearer t' }),
      () => origins,
    );
    const { send, init } = await applier.applyCredentials(
      'https://eu.files.example.com/f',
      { method: 'POST', body: new Uint8Array([1, 2]), credentials: { provider: 'crm' } },
      { checkAddresses: () => undefined, fallback },
    );

    const response = await send?.('https://eu.files.example.com/f', init);

    expect(await response?.text()).toBe('via fallback');
    expect(fallback).toHaveBeenCalledWith('https://eu.files.example.com/f', init);
  });
});
