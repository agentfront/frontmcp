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
  queryApplier,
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

  const ORIGINS: Record<string, string[]> = {
    github: ['https://api.github.com'],
    jira: ['https://jira.example.com'],
    'unknown-provider': ['https://api.github.com'],
    maps: ['https://maps.example.com', 'https://tiles.example.com'],
  };
  const originsOf = (provider: string) => ORIGINS[provider];

  describe('the origins of a provider', () => {
    const credentials = { provider: 'maps' };

    it('sends the token to an origin the provider lists, in the query with queryApplier', async () => {
      const accessor = createMockAccessor({ maps: 'maps-key' });
      const middleware = new FetchCredentialMiddleware(accessor, { maps: queryApplier('key') }, originsOf);

      const { url, send } = await middleware.applyCredentials('https://maps.example.com/v1?q=x', { credentials });

      expect(url).toBe('https://maps.example.com/v1?q=x&key=maps-key');
      expect(send).toBeUndefined();
    });

    it('refuses another origin, and a provider without origins, before it reads a token', async () => {
      const accessor = createMockAccessor({ maps: 'maps-key', crm: 'crm-key' });
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

      await expect(middleware.applyCredentials(TEST_URL, { credentials })).rejects.toThrow(
        CredentialOriginNotAllowedError,
      );
      await expect(middleware.applyCredentials(TEST_URL, { credentials: { provider: 'crm' } })).rejects.toThrow(
        /the provider lists no origins/,
      );
      expect(accessor.getToken).not.toHaveBeenCalled();
    });

    it('checks the URL an applier writes when it is of another origin', async () => {
      const accessor = createMockAccessor({ maps: 'maps-key' });
      const movedTo = (url: string) =>
        new FetchCredentialMiddleware(
          accessor,
          { maps: { apply: (_token, _url, init) => ({ init, url }) } },
          originsOf,
        ).applyCredentials('https://maps.example.com/v1', { credentials });

      await expect(movedTo('https://tiles.example.com/v1')).resolves.toMatchObject({
        url: 'https://tiles.example.com/v1',
      });
      await expect(movedTo('https://other.example/v1')).rejects.toThrow(CredentialOriginNotAllowedError);
    });

    it('answers a fetch that connects to the address it checked for a host a wildcard names', async () => {
      const dns = jest.requireActual<typeof import('node:dns')>('node:dns');
      const lookup = jest
        .spyOn(dns.promises, 'lookup')
        .mockImplementation((async () => [
          { address: '203.0.113.10', family: 4 },
        ]) as unknown as typeof dns.promises.lookup);
      try {
        const middleware = new FetchCredentialMiddleware(createMockAccessor({ maps: 'maps-key' }), undefined, () => [
          'https://*.example.com',
        ]);

        const { send } = await middleware.applyCredentials('https://eu.example.com/v1', { credentials });

        expect(typeof send).toBe('function');
      } finally {
        lookup.mockRestore();
      }
    });
  });

  describe('provider specified with token available', () => {
    it('should inject Authorization header with Bearer token', async () => {
      const accessor = createMockAccessor({ github: TEST_TOKEN });
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

      const result = await middleware.applyCredentials(TEST_URL, {
        credentials: { provider: 'github', connection: 'default' },
      });

      expect(new Headers(result.init.headers).get('Authorization')).toBe(`Bearer ${TEST_TOKEN}`);
    });

    it("refuses a named connection, which a token accessor can't select, rather than send the default one", async () => {
      const accessor = createMockAccessor({ github: TEST_TOKEN });
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

      await expect(
        middleware.applyCredentials(TEST_URL, { credentials: { provider: 'github', connection: 'work' } }),
      ).rejects.toThrow(/named connection/);
      expect(accessor.getToken).not.toHaveBeenCalled();
    });
  });

  describe('no credentials', () => {
    it('should return init unchanged when credentials is undefined', async () => {
      const accessor = createMockAccessor();
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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

    it('should not inject Authorization header when the accessor does not know the provider', async () => {
      const accessor = createMockAccessor({});
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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
      const middleware = new FetchCredentialMiddleware(accessor, undefined, originsOf);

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

  it.each([
    ['198.18.0.1', 4],
    ['fec0::1', 6],
    ['64:ff9b::a00:1', 6],
  ])('refuses a host a wildcard names that resolves to %s, which is not public', async (address, family) => {
    lookup.mockImplementation((async () => [
      { address: '203.0.113.10', family: 4 },
      { address, family },
    ]) as unknown as typeof dns.promises.lookup);
    const applier = providerHeadersCredentials(
      async () => ({ Authorization: 'Bearer t' }),
      () => origins,
    );

    await expect(
      applier.applyCredentials('https://eu.files.example.com/f', { credentials: { provider: 'crm' } }),
    ).rejects.toThrow(/or another that is not public; list the exact origin to allow it/);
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
});

describe('the fetch that connects to the addresses checked', () => {
  const dns = jest.requireActual<typeof import('node:dns')>('node:dns');
  const http = jest.requireActual<typeof import('node:http')>('node:http');
  const URL_UNDER_WILDCARD = 'http://eu.files.example.com/f?key=k1';
  const CHECKED = [{ address: '203.0.113.10', family: 4 }];
  let host: import('node:http').Server;
  let received: { headers: import('node:http').IncomingHttpHeaders; method?: string; body: string }[];
  /** The addresses each connection was given. */
  let connectedTo: unknown[];
  let status: number;

  beforeAll(async () => {
    host = http.createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += String(chunk);
      received.push({ headers: request.headers, method: request.method, body });
      response.writeHead(status, { connection: 'close', location: 'http://other.example/' }).end('{}');
    });
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    host.closeAllConnections();
    await new Promise((resolve) => host.close(resolve));
  });

  beforeEach(() => {
    received = [];
    connectedTo = [];
    status = 200;
    jest.spyOn(dns.promises, 'lookup').mockImplementation((async () => CHECKED) as never);
    const { port } = host.address() as import('node:net').AddressInfo;
    const request = http.request;
    // Every connection comes to the host of this test, and tells which address it was for
    jest.spyOn(http, 'request').mockImplementation(((
      _url: URL,
      options: import('node:http').RequestOptions,
      callback: (incoming: import('node:http').IncomingMessage) => void,
    ) => {
      options.lookup?.('eu.files.example.com', { all: true }, (_error, addresses) => connectedTo.push(addresses));
      return request({ ...options, host: '127.0.0.1', port, path: '/f', lookup: undefined }, callback);
    }) as never);
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('sent with fetch'));
  });

  afterEach(() => jest.restoreAllMocks());

  async function sendWithCredential(input: string | Request, init: RequestInit = {}) {
    const applier = providerHeadersCredentials(
      async () => ({ 'x-api-key': 'k' }),
      () => ['http://*.files.example.com'],
    );
    const url = typeof input === 'string' ? input : input.url;
    const applied = await applier.applyCredentials(url, { ...init, credentials: { provider: 'crm' } });
    if (!applied.send) throw new Error('setup: no fetch for the addresses checked');
    return applied.send(input, applied.init);
  }

  const form = () => {
    const parts = new FormData();
    parts.set('a', 'one');
    return parts;
  };
  const bytes = new TextEncoder().encode('one');

  it.each<[string, BodyInit, string | undefined, RegExp]>([
    ['text', 'one', '3', /^one$/],
    ['bytes', bytes, '3', /^one$/],
    ['a Blob', new Blob(['one']), '3', /^one$/],
    ['URLSearchParams', new URLSearchParams({ a: 'one' }), '5', /^a=one$/],
    ['FormData', form(), expect.any(String) as unknown as string, /name="a"\r\n\r\none\r\n/],
    ['a stream', new Blob(['one']).stream(), undefined, /^one$/],
  ])('sends %s', async (_kind, body, length, arrives) => {
    const response = await sendWithCredential(URL_UNDER_WILDCARD, {
      method: 'POST',
      body,
      duplex: 'half',
    } as RequestInit);

    expect({ status: response.status, url: response.url }).toEqual({ status: 200, url: URL_UNDER_WILDCARD });
    expect(received).toEqual([
      { method: 'POST', headers: expect.objectContaining({ 'x-api-key': 'k' }), body: expect.stringMatching(arrives) },
    ]);
    expect(received[0].headers['content-length']).toEqual(length);
    expect(connectedTo).toEqual([CHECKED]);
  });

  it('sends a Request, with its method and its body', async () => {
    await sendWithCredential(new Request(URL_UNDER_WILDCARD, { method: 'PUT', body: 'one' }));

    expect(received).toEqual([
      { method: 'PUT', headers: expect.objectContaining({ 'content-length': '3', 'x-api-key': 'k' }), body: 'one' },
    ]);
    expect(connectedTo).toEqual([CHECKED]);
  });

  it('ends with the signal, and stops reading a Request whose body does not end', async () => {
    const cancelled = jest.fn();
    const body = new ReadableStream({ cancel: cancelled });
    const request = new Request(URL_UNDER_WILDCARD, { method: 'POST', body, duplex: 'half' } as RequestInit);
    const controller = new AbortController();
    const answer = sendWithCredential(request, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error('time is up')), 20);

    await expect(answer).rejects.toThrow('time is up');
    expect(cancelled).toHaveBeenCalled();
    expect(connectedTo).toEqual([]);
  });

  it('takes the signal of a Request, and with signal: null or another one not that', async () => {
    const aborted = new Request(URL_UNDER_WILDCARD, { signal: AbortSignal.abort(new Error('the caller has left')) });

    for (const init of [{}, { signal: undefined }]) {
      await expect(sendWithCredential(aborted, init)).rejects.toThrow('the caller has left');
    }
    expect((await sendWithCredential(aborted, { signal: null })).status).toBe(200);
    expect((await sendWithCredential(aborted, { signal: new AbortController().signal })).status).toBe(200);
  });

  it('answers with the bytes that the integrity of the request names, and with no others', async () => {
    // The digest of `{}`, which the host answers with
    const integrity = 'sha256-RBNvo1WzZ4oRRq0W9+hknpT7T8If536DEMBg9hyq/4o=';
    const answer = await sendWithCredential(new Request(URL_UNDER_WILDCARD, { integrity }));

    expect({ status: answer.status, url: answer.url, text: await answer.text() }).toEqual({
      status: 200,
      url: URL_UNDER_WILDCARD,
      text: '{}',
    });
    await expect(
      sendWithCredential(URL_UNDER_WILDCARD, { integrity: integrity.replace('RBN', 'RBM') }),
    ).rejects.toThrow('integrity mismatch');
  });

  it('sends up to 10 MiB of a Request, and any length of a stream in init.body', async () => {
    const length = 10 * 1024 * 1024;
    const requestOf = (bytes: number) =>
      new Request(URL_UNDER_WILDCARD, { method: 'POST', body: new Uint8Array(bytes) });

    await sendWithCredential(requestOf(length));
    await expect(sendWithCredential(requestOf(length + 1))).rejects.toThrow(
      'give a longer body as a stream in init.body',
    );
    const body = new Blob([new Uint8Array(length + 1)]).stream();
    await sendWithCredential(URL_UNDER_WILDCARD, { method: 'POST', body, duplex: 'half' } as RequestInit);

    expect(received.map((request) => request.body.length)).toEqual([length, length + 1]);
  });

  it('refuses a request with a dispatcher, which it does not connect through', async () => {
    const init = { dispatcher: { dispatch: () => true } } as RequestInit;

    await expect(sendWithCredential(URL_UNDER_WILDCARD, init)).rejects.toThrow('list the exact origin to use one');
    expect(connectedTo).toEqual([]);
  });

  it('refuses a body that was read already', async () => {
    const request = new Request(URL_UNDER_WILDCARD, { method: 'POST', body: 'one' });
    await request.text();

    await expect(sendWithCredential(request)).rejects.toThrow(/already been used/);
    expect(connectedTo).toEqual([]);
  });

  it("follows no redirect: its answer is returned, or with redirect: 'error' an error that names the origin", async () => {
    status = 307;

    expect((await sendWithCredential(URL_UNDER_WILDCARD, { redirect: 'follow' })).status).toBe(307);
    await expect(sendWithCredential(URL_UNDER_WILDCARD, { redirect: 'error' })).rejects.toThrow(
      /^fetch failed: http:\/\/eu\.files\.example\.com redirected$/,
    );
    expect(received).toHaveLength(2);
  });

  it("reads the statuses that fetch reads as a redirect as one with redirect: 'error', and answers 304", async () => {
    const statuses = [300, 301, 302, 303, 304, 305, 307, 308];
    const answers: unknown[] = [];
    for (status of statuses) {
      const answer = sendWithCredential(new Request(URL_UNDER_WILDCARD, { redirect: 'error' }));
      answers.push(
        await answer.then(
          (response) => response.status,
          () => 'redirected',
        ),
      );
    }

    expect(answers).toEqual([300, 'redirected', 'redirected', 'redirected', 304, 305, 'redirected', 'redirected']);
  });
});
