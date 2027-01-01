import * as dns from 'node:dns';

import { PublicMcpError, ToolCredentialsRequiredError } from '@frontmcp/sdk';
import { base64urlEncode } from '@frontmcp/utils';

import { MemoryCredentialResolver } from '../executor/credential-resolver';
import { executeOperation, type OpenApiRuntimeDeps } from '../executor/openapi-runtime';
import type { HiddenOpEntry } from '../registry/hidden-op.registry';
import type { OutboundOptions } from '../skilled-openapi.types';

const fakeLogger = {
  warn: jest.fn(),
  info: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  verbose: jest.fn(),
  child: jest.fn().mockReturnThis(),
} as unknown as never;

/** An (unsigned) JWT with these claims. */
const jwtWith = (claims: Record<string, unknown>): string => {
  const part = (value: unknown) => base64urlEncode(new TextEncoder().encode(JSON.stringify(value)));
  return `${part({ alg: 'none', typ: 'JWT' })}.${part(claims)}.sig`;
};

const baseOutbound = (overrides: Partial<OutboundOptions> = {}): OutboundOptions => ({
  allowPrivateNetworks: true,
  maxConcurrencyPerHost: 10,
  defaultTimeoutMs: 5_000,
  defaultMaxResponseBytes: 256 * 1024,
  allowHttp: true,
  errorBodies: 'include',
  ...overrides,
});

const buildEntry = (overrides: Partial<HiddenOpEntry['op']> = {}): HiddenOpEntry => ({
  skillId: 'billing',
  bundleId: 'test:bundle',
  bundleVersion: 'v1',
  service: { id: 'svc', baseUrl: 'http://localhost:9999' },
  authBinding: { kind: 'bearer', vaultRef: 'stripe' },
  op: {
    operationId: 'createInvoice',
    serviceId: 'svc',
    httpMethod: 'POST',
    pathTemplate: '/v1/invoices/{id}',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, amount: { type: 'number' } },
      required: ['id'],
    },
    outputSchema: { type: 'object' },
    mapper: [
      { inputKey: 'id', type: 'path', key: 'id', required: true },
      { inputKey: 'amount', type: 'body', key: 'amount' },
    ],
    authBindingRef: 'def',
    ...overrides,
  },
});

const makeFetch = (options: {
  status?: number;
  body?: unknown;
  contentType?: string;
  capture?: (init: { url: string; method?: string; headers?: Headers; body?: unknown }) => void;
}) => {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = init?.headers as Headers | undefined;
    options.capture?.({ url, method: init?.method, headers, body: init?.body });
    const text = typeof options.body === 'string' ? options.body : JSON.stringify(options.body ?? {});
    return new Response(text, {
      status: options.status ?? 200,
      headers: { 'content-type': options.contentType ?? 'application/json' },
    });
  };
};

const buildDeps = (overrides: Partial<OpenApiRuntimeDeps> = {}): OpenApiRuntimeDeps => ({
  outbound: baseOutbound(),
  resolver: new MemoryCredentialResolver({ stripe: 'sk_live_x' }),
  allowedHosts: new Set(['localhost']),
  logger: fakeLogger,
  fetchImpl: makeFetch({ body: { ok: true } }) as never,
  ...overrides,
});

describe('executeOperation', () => {
  it('sends a credential to a private address its provider names', async () => {
    jest.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '10.0.0.7', family: 4 }] as never);
    const fetchImpl = jest.fn(makeFetch({ body: {} }));

    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '42' },
      deps: buildDeps({ resolver: { resolve: async () => 'connected-token' }, fetchImpl: fetchImpl as never }),
    });

    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('builds and sends a POST with bearer header + path interpolation + body', async () => {
    const calls: { url: string; method?: string; headers?: Headers; body?: unknown }[] = [];
    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '42', amount: 100 },
      deps: buildDeps({
        fetchImpl: makeFetch({
          body: { id: 'inv_1' },
          capture: (c) => calls.push(c),
        }) as never,
      }),
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(calls[0].url).toBe('http://localhost:9999/v1/invoices/42');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].headers?.get('Authorization')).toBe('Bearer sk_live_x');
    expect(JSON.parse(String(calls[0].body))).toEqual({ amount: 100 });
  });

  it('routes apiKey credential into the configured header', async () => {
    const entry = buildEntry();
    entry.authBinding = { kind: 'apiKey', in: 'header', name: 'X-Api-Key', vaultRef: 'k' };
    const calls: { headers?: Headers }[] = [];
    await executeOperation({
      entry,
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({
        resolver: new MemoryCredentialResolver({ k: 'apk_xyz' }),
        fetchImpl: makeFetch({ body: {}, capture: (c) => calls.push(c) }) as never,
      }),
    });
    expect(calls[0].headers?.get('X-Api-Key')).toBe('apk_xyz');
  });

  it('routes apiKey credential into a query parameter when configured', async () => {
    const entry = buildEntry();
    entry.authBinding = { kind: 'apiKey', in: 'query', name: 'api_key', vaultRef: 'k' };
    const calls: { url: string }[] = [];
    await executeOperation({
      entry,
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({
        resolver: new MemoryCredentialResolver({ k: 'apk_q' }),
        fetchImpl: makeFetch({ body: {}, capture: (c) => calls.push({ url: c.url }) }) as never,
      }),
    });
    expect(new URL(calls[0].url).searchParams.get('api_key')).toBe('apk_q');
  });

  it('returns auth error when bearer vaultRef does not resolve', async () => {
    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({ resolver: new MemoryCredentialResolver({}) }),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/auth resolution failed/);
  });

  it.each([
    ['its reason when it is a public error', new PublicMcpError('connect the billing account first'), undefined],
    ['only what failed when it is another', new Error('the vault is offline'), 'auth resolution failed'],
  ])("has for the caller, of a resolver's error, %s", async (_title, thrown, publicError) => {
    const resolver = { resolve: async () => Promise.reject(thrown) };

    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({ resolver }),
    });

    expect(result).toMatchObject({ ok: false, error: `auth resolution failed: ${thrown.message}` });
    expect(result.publicError).toBe(publicError);
  });

  it('asks the resolver for the binding credential of the bundle and the caller', async () => {
    const resolve = jest.fn(async () => 'sk_for_caller');
    const authInfo = { sessionId: 'session-1', user: { sub: 'u1', iss: 'test', tenant: 'acme' } };
    const calls: { headers?: Headers }[] = [];
    await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1' },
      authInfo,
      deps: buildDeps({ resolver: { resolve }, fetchImpl: makeFetch({ capture: (c) => calls.push(c) }) as never }),
    });

    expect(resolve).toHaveBeenCalledWith('stripe', {
      bundleId: 'acme',
      authInfo,
      serviceBaseUrl: buildEntry().service.baseUrl,
      onWildcardOrigin: expect.any(Function),
    });
    expect(calls[0].headers?.get('Authorization')).toBe('Bearer sk_for_caller');
  });

  it('throws, sending nothing, when the caller has not connected the credential the binding sends', async () => {
    const notConnected = new ToolCredentialsRequiredError({ toolId: 'run_workflow', providers: ['stripe'] });
    const fetchImpl = jest.fn();

    const call = executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({ resolver: { resolve: async () => Promise.reject(notConnected) }, fetchImpl }),
    });

    await expect(call).rejects.toBe(notConnected);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('passthroughCallerToken uses the supplied caller token instead of the vault', async () => {
    const entry = buildEntry();
    entry.authBinding = { kind: 'bearer', vaultRef: 'unused', passthroughCallerToken: true };
    const callerJwt = jwtWith({ sub: 'u1', resource: 'http://localhost:9999' });
    const calls: { headers?: Headers }[] = [];
    await executeOperation({
      entry,
      bundleId: 'acme',
      input: { id: '1' },
      authInfo: { token: callerJwt },
      deps: buildDeps({
        resolver: new MemoryCredentialResolver({}),
        fetchImpl: makeFetch({ body: {}, capture: (c) => calls.push(c) }) as never,
      }),
    });
    expect(calls[0].headers?.get('Authorization')).toBe(`Bearer ${callerJwt}`);
  });

  it('passthroughCallerToken refuses a caller token not issued for the service', async () => {
    const entry = buildEntry();
    entry.authBinding = { kind: 'bearer', vaultRef: 'unused', passthroughCallerToken: true };
    const fetchImpl = jest.fn();
    const result = await executeOperation({
      entry,
      bundleId: 'acme',
      input: { id: '1' },
      authInfo: { token: jwtWith({ sub: 'u1', aud: 'https://mcp.example.com' }) },
      deps: buildDeps({ fetchImpl: fetchImpl as never }),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/passthrough caller token refused: the caller token was not issued for/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('labels a JSON body application/json, or with the media type of its entry', async () => {
    const sentTypes: Array<string | null | undefined> = [];
    const capture = (c: { headers?: Headers }) => sentTypes.push(c.headers?.get('content-type'));
    await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1', amount: 5 },
      deps: buildDeps({ fetchImpl: makeFetch({ body: {}, capture }) as never }),
    });
    const withMediaType = buildEntry({
      mapper: [
        { inputKey: 'id', type: 'path', key: 'id', required: true },
        {
          inputKey: 'amount',
          type: 'body',
          key: 'amount',
          serialization: { contentType: 'application/merge-patch+json' },
        },
      ],
    });
    await executeOperation({
      entry: withMediaType,
      bundleId: 'acme',
      input: { id: '1', amount: 5 },
      deps: buildDeps({ fetchImpl: makeFetch({ body: {}, capture }) as never }),
    });
    // No body, no content-type.
    await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({ fetchImpl: makeFetch({ body: {}, capture }) as never }),
    });

    expect(sentTypes).toEqual(['application/json', 'application/merge-patch+json', null]);
  });

  it('sends nothing for an entry that fills a header a proxy or a credential sets', async () => {
    const fetchImpl = jest.fn();
    for (const key of ['X-Forwarded-Host', 'authorization']) {
      const result = await executeOperation({
        entry: buildEntry({ mapper: [{ inputKey: 'id', type: 'header', key }] }),
        bundleId: 'acme',
        input: { id: '1' },
        deps: buildDeps({ fetchImpl: fetchImpl as never }),
      });
      expect(result).toMatchObject({
        ok: false,
        error: `tool projection failed: the header "${key}" takes no argument`,
      });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns a failure, sending nothing, when the body cannot be serialized', async () => {
    const fetchImpl = jest.fn();
    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1', amount: BigInt(5) as unknown as number },
      deps: buildDeps({ fetchImpl: fetchImpl as never }),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^request build failed: Failed to serialize request body for tool 'createInvoice'/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns auth error when passthrough requested but no caller token', async () => {
    const entry = buildEntry();
    entry.authBinding = { kind: 'bearer', vaultRef: 'unused', passthroughCallerToken: true };
    const result = await executeOperation({
      entry,
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps(),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/auth resolution failed/);
  });

  it('rejects requests outside the host allowlist via SSRF guard', async () => {
    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({ allowedHosts: new Set(['allowed.example']) }),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ssrf check/);
  });

  it('surfaces upstream 4xx/5xx as ok:false with the status preserved', async () => {
    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({
        fetchImpl: makeFetch({ status: 502, body: { error: 'upstream' } }) as never,
      }),
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(502);
  });

  it.each([204, 205])('reports a %i answer as a success with no data, whatever its content-type', async (status) => {
    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({
        fetchImpl: (async () =>
          new Response(null, { status, headers: { 'content-type': 'application/json' } })) as never,
      }),
    });

    expect(result).toEqual({ ok: true, status, contentType: 'application/json', data: null, responseBytes: 0 });
  });

  it('truncates / refuses responses larger than maxResponseBytes', async () => {
    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({
        outbound: baseOutbound({ defaultMaxResponseBytes: 16 }),
        fetchImpl: makeFetch({ body: 'x'.repeat(64), contentType: 'text/plain' }) as never,
      }),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/maxResponseBytes/);
  });

  it('returns ok:false when fetch itself rejects (e.g. ECONNREFUSED)', async () => {
    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({
        fetchImpl: (async () => {
          throw new Error('ECONNREFUSED');
        }) as never,
      }),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ECONNREFUSED/);
    expect(result.publicError).toBe('request to the service failed');
  });

  it('routes oauth2 tokens via the bearer header', async () => {
    const entry = buildEntry();
    entry.authBinding = { kind: 'oauth2', flow: 'client_credentials', vaultRef: 'oat' };
    const calls: { headers?: Headers }[] = [];
    await executeOperation({
      entry,
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({
        resolver: new MemoryCredentialResolver({ oat: 'oauth_xxx' }),
        fetchImpl: makeFetch({ body: {}, capture: (c) => calls.push(c) }) as never,
      }),
    });
    expect(calls[0].headers?.get('Authorization')).toBe('Bearer oauth_xxx');
  });

  it('handles binding kind=none (no auth header)', async () => {
    const entry = buildEntry();
    entry.authBinding = { kind: 'none' };
    const calls: { headers?: Headers }[] = [];
    await executeOperation({
      entry,
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({
        fetchImpl: makeFetch({ body: {}, capture: (c) => calls.push(c) }) as never,
      }),
    });
    expect(calls[0].headers?.get('Authorization')).toBeNull();
  });

  it('fails with descriptive error when input is missing a required path param', async () => {
    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { amount: 10 }, // no `id`
      deps: buildDeps(),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Required.*path.*'id'/i);
  });

  it('returns auth error when apiKey vaultRef does not resolve', async () => {
    const entry = buildEntry();
    entry.authBinding = { kind: 'apiKey', in: 'header', name: 'X-Api-Key', vaultRef: 'missing' };
    const result = await executeOperation({
      entry,
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({ resolver: new MemoryCredentialResolver({}) }),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/auth resolution failed/);
    expect(result.error).toMatch(/apiKey vaultRef "missing" did not resolve/);
  });

  it('returns auth error when oauth2 vaultRef does not resolve', async () => {
    const entry = buildEntry();
    entry.authBinding = { kind: 'oauth2', flow: 'client_credentials', vaultRef: 'missing' };
    const result = await executeOperation({
      entry,
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({ resolver: new MemoryCredentialResolver({}) }),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/auth resolution failed/);
    expect(result.error).toMatch(/oauth2 vaultRef "missing" did not resolve/);
  });

  it('refuses an upstream 3xx redirect instead of following it (credential-exfiltration guard)', async () => {
    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({
        // 302 with no body — the runtime must surface it as a failure, never follow.
        fetchImpl: (async () =>
          new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } })) as never,
      }),
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(302);
    expect(result.error).toMatch(/redirect/);
    expect(result.error).toMatch(/not followed/);
  });

  it('refuses an opaque redirect (status 0, browser runtimes) instead of treating it as a response', async () => {
    const opaqueRedirect = { type: 'opaqueredirect', status: 0, ok: false, headers: new Headers(), body: null };
    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1' },
      deps: buildDeps({ fetchImpl: (async () => opaqueRedirect) as never }),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/redirect/);
    expect(result.error).toMatch(/not followed/);
  });
});

describe('executeOperation — a passthrough caller token and the URL the request goes to', () => {
  const SERVICE_URL = 'http://localhost:9999/v1';
  const callerJwt = jwtWith({ sub: 'u1', resource: SERVICE_URL });

  /** `GET {baseUrl}{pathTemplate}` through a bearer binding that forwards the caller's token. */
  const passthroughEntry = (pathTemplate: string, baseUrl = SERVICE_URL): HiddenOpEntry => {
    const entry = buildEntry({
      httpMethod: 'GET',
      pathTemplate,
      mapper: [{ inputKey: 'id', type: 'path', key: 'id', required: true }],
    });
    entry.service = { id: 'svc', baseUrl };
    entry.authBinding = { kind: 'bearer', vaultRef: 'unused', passthroughCallerToken: true };
    return entry;
  };

  const call = async (entry: HiddenOpEntry, id: string, callerToken = callerJwt, allowPathSlashes = false) => {
    const sent: { url: string; headers?: Headers }[] = [];
    const fetchImpl = jest.fn(makeFetch({ body: {}, capture: (c) => sent.push(c) }));
    const result = await executeOperation({
      entry,
      bundleId: 'acme',
      input: { id },
      authInfo: { token: callerToken },
      deps: buildDeps({
        resolver: new MemoryCredentialResolver({}),
        fetchImpl: fetchImpl as never,
        outbound: { ...baseOutbound(), allowPathSlashes },
      }),
    });
    return { result, sent, fetchImpl };
  };

  it.each([
    ['acct_1', 'http://localhost:9999/v1/acct_1/me'],
    ['a/b', 'http://localhost:9999/v1/a%2Fb/me', true],
    ['inv...1', 'http://localhost:9999/v1/inv...1/me'],
  ])('forwards the token for an id of %j', async (id, url, allowPathSlashes = false) => {
    const { result, sent } = await call(passthroughEntry('/{id}/me'), id, callerJwt, allowPathSlashes);

    expect(result.ok).toBe(true);
    expect(sent).toEqual([expect.objectContaining({ url })]);
    expect(sent[0]?.headers?.get('Authorization')).toBe(`Bearer ${callerJwt}`);
  });

  it('sends nothing when an id of ".." would take the request above the API the token was issued for', async () => {
    // `/v1/../me` is `/me` once the URL is parsed, so the request builder refuses it before the token is checked.
    const { result, fetchImpl } = await call(passthroughEntry('/{id}/me'), '..');

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.error).toBe(
      "request build failed: Path parameter 'id' of operation 'createInvoice' cannot be '.' or '..'",
    );
  });

  it.each(['a/b', 'a\\b'])('sends nothing for an id of %j without allowPathSlashes', async (id) => {
    const { result, fetchImpl } = await call(passthroughEntry('/{id}/me'), id);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.error).toBe(
      "request build failed: Path parameter 'id' of operation 'createInvoice' cannot contain '/' or '\\'",
    );
  });

  it('sends nothing for an id of "..;"', async () => {
    const { result, fetchImpl } = await call(passthroughEntry('/{id}/me'), '..;');

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.error).toBe(
      "request build failed: Path parameter 'id' of operation 'createInvoice' cannot start with ';', '.;' or '..;'",
    );
  });

  it('sends nothing when the id hides a ".." segment behind double encoding', async () => {
    const { result, fetchImpl } = await call(passthroughEntry('/{id}/me'), '%2e%2e');

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(
      /^auth resolution failed: passthrough caller token refused: the request path .* has a "\.\." segment once percent-decoded/,
    );
  });

  it('sends nothing when a "%2e%2e" template segment would take the request above the API', async () => {
    const { result, fetchImpl } = await call(passthroughEntry('/%2e%2e/admin/{id}'), 'x');

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.error).toMatch(
      /^request build failed: The path '\/%2e%2e\/admin\/\{id\}' of operation 'createInvoice'/,
    );
  });

  it('sends nothing when the request leaves the origin the token was issued for', async () => {
    // A path parameter in a template without a leading `/`, which the bundle schema refuses, would extend the host.
    const { result, fetchImpl } = await call(
      passthroughEntry('{id}/me', 'http://localhost'),
      '.evil.example',
      jwtWith({ sub: 'u1', resource: 'http://localhost' }),
    );

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.error).toMatch(/^request build failed: The path '\{id\}\/me' of operation 'createInvoice'/);
  });
});

describe('executeOperation — the signal of the call the request belongs to', () => {
  const WORKFLOW_ENDED = new Error('the workflow ended before the request finished');

  /** A `fetch` that never answers on its own: it rejects, as `fetch` does, once its signal fires. */
  function stalledFetch() {
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fetchImpl = jest.fn(
      (_input: string | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          markStarted();
        }),
    );
    const signalOfCall = (index: number): AbortSignal | null | undefined => fetchImpl.mock.calls[index]?.[1]?.signal;
    return { fetchImpl, started, signalOfCall };
  }

  const callWith = (signal: AbortSignal, fetchImpl: typeof fetch, outbound = baseOutbound()) =>
    executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: '1' },
      signal,
      deps: buildDeps({ outbound, fetchImpl }),
    });

  it('aborts the request in flight when the signal fires, and says why', async () => {
    const callEnded = new AbortController();
    const { fetchImpl, started, signalOfCall } = stalledFetch();

    const pending = callWith(callEnded.signal, fetchImpl as never);
    await started;
    callEnded.abort(WORKFLOW_ENDED);

    await expect(pending).resolves.toMatchObject({
      ok: false,
      status: 0,
      error: 'request aborted: the workflow ended before the request finished',
    });
    expect(signalOfCall(0)?.aborted).toBe(true);
  });

  it('sends nothing once the signal has fired', async () => {
    const callEnded = new AbortController();
    callEnded.abort('the caller cancelled');
    const fetchImpl = jest.fn();

    const result = await callWith(callEnded.signal, fetchImpl as never);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, status: 0, error: 'request aborted: the caller cancelled' });
  });

  it('sends nothing for a request that was waiting for a host slot when the signal fired', async () => {
    const callEnded = new AbortController();
    const { fetchImpl, started } = stalledFetch();
    const oneAtATime = baseOutbound({ maxConcurrencyPerHost: 1 });

    const inFlight = callWith(callEnded.signal, fetchImpl as never, oneAtATime);
    const waiting = callWith(callEnded.signal, fetchImpl as never, oneAtATime);
    await started;
    callEnded.abort(WORKFLOW_ENDED);

    const results = await Promise.all([inFlight, waiting]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(results.map((result) => result.error)).toEqual([
      'request aborted: the workflow ended before the request finished',
      'request aborted: the workflow ended before the request finished',
    ]);
  });

  it("still ends the request at the operation's timeout while the signal has not fired", async () => {
    const callEnded = new AbortController();
    const { fetchImpl, signalOfCall } = stalledFetch();

    const result = await executeOperation({
      entry: buildEntry({ timeoutMs: 50 }),
      bundleId: 'acme',
      input: { id: '1' },
      signal: callEnded.signal,
      deps: buildDeps({ fetchImpl: fetchImpl as never }),
    });

    expect(result).toMatchObject({ ok: false, status: 0, error: 'timeout after 50ms' });
    expect(signalOfCall(0)?.aborted).toBe(true);
    expect(callEnded.signal.aborted).toBe(false);
  });
});

describe('executeOperation — IPv6-literal service hosts (GHSA-4r57-gvgj-5crm)', () => {
  it.each([
    ['https://[::ffff:169.254.169.254]', true],
    ['https://[::ffff:169.254.169.254]', false],
    ['https://[::ffff:0:a9fe:a9fe]', true],
    ['https://[64:ff9b::a9fe:a9fe]', true],
    ['https://[2002:a9fe:a9fe::]', true],
    ['https://[::ffff:10.0.0.5]', false],
  ])(
    'never calls fetch for a bundle service at %s (allowPrivateNetworks=%s)',
    async (baseUrl, allowPrivateNetworks) => {
      const entry = buildEntry();
      entry.service = { id: 'svc', baseUrl };
      const fetchImpl = jest.fn();
      const result = await executeOperation({
        entry,
        bundleId: 'acme',
        input: { id: '1' },
        deps: buildDeps({
          outbound: baseOutbound({ allowPrivateNetworks }),
          allowedHosts: new Set([new URL(baseUrl).hostname.toLowerCase()]),
          fetchImpl: fetchImpl as never,
        }),
      });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/ssrf check rejected request/);
    },
  );
});

describe('executeOperation outbound.egressProxy (#767)', () => {
  const proxiedRequests: Array<{ url: string; proxyUrl: string; pinned: boolean }> = [];
  /** What the proxied fetch throws next; unset, it answers. */
  let proxyFailure: Error | undefined;

  beforeAll(() => {
    jest.doMock('undici', () => {
      class ProxyAgent {
        constructor(readonly options: { uri: string; factory?: unknown }) {}
      }
      return {
        ProxyAgent,
        fetch: async (url: string, init: RequestInit & { dispatcher: ProxyAgent }) => {
          const { uri, factory } = init.dispatcher.options;
          proxiedRequests.push({ url, proxyUrl: uri, pinned: factory !== undefined });
          if (proxyFailure) throw proxyFailure;
          return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
        },
      };
    });
  });

  afterAll(() => {
    jest.dontMock('undici');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    proxiedRequests.length = 0;
    proxyFailure = undefined;
  });

  it.each([
    ['an approved address by default', undefined, true],
    ['the hostname with egressProxyConnectTo: hostname', 'hostname' as const, false],
    ['an approved address with egressProxyConnectTo: approved-address', 'approved-address' as const, true],
  ])('asks the configured proxy for %s', async (_label, egressProxyConnectTo, pinned) => {
    jest.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);

    const result = await executeOperation({
      entry: buildEntry(),
      bundleId: 'acme',
      input: { id: 'inv_1', amount: 5 },
      deps: buildDeps({
        outbound: baseOutbound({ egressProxy: 'http://proxy.internal:3128', egressProxyConnectTo }),
        fetchImpl: undefined,
      }),
    });

    expect(result.ok).toBe(true);
    expect(proxiedRequests).toEqual([
      { url: 'http://localhost:9999/v1/invoices/inv_1', proxyUrl: 'http://proxy.internal:3128', pinned },
    ]);
  });

  it.each([
    [undefined, false],
    ['approved-address' as const, false],
    ['hostname' as const, true],
  ])(
    'with egressProxyConnectTo %p, sends a hostname whose lookup failed to the proxy by name: %p',
    async (egressProxyConnectTo, sentByName) => {
      jest.spyOn(dns.promises, 'lookup').mockRejectedValue(new Error('getaddrinfo ENOTFOUND localhost'));

      const result = await executeOperation({
        entry: buildEntry(),
        bundleId: 'acme',
        input: { id: 'inv_1', amount: 5 },
        deps: buildDeps({
          outbound: baseOutbound({ egressProxy: 'http://proxy.internal:3128', egressProxyConnectTo }),
          fetchImpl: undefined,
        }),
      });

      const sentRequest = { url: 'http://localhost:9999/v1/invoices/inv_1', proxyUrl: 'http://proxy.internal:3128' };
      expect(proxiedRequests).toEqual(sentByName ? [{ ...sentRequest, pinned: false }] : []);
      expect(result).toMatchObject(
        sentByName
          ? { ok: true }
          : {
              ok: false,
              error: expect.stringMatching(
                /DNS resolution failed for "localhost": .*; set outbound\.egressProxyConnectTo: 'hostname'/,
              ),
            },
      );
    },
  );

  it.each([
    [undefined, true],
    ['approved-address' as const, false],
  ])(
    "reports the proxy's refusal, and with egressProxyConnectTo %p the setting to change: %p",
    async (egressProxyConnectTo, hinted) => {
      jest.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);
      const refusal = new Error('Proxy response (403) !== 200 when HTTP Tunneling');
      proxyFailure = new TypeError('fetch failed', { cause: new Error('Request was cancelled.', { cause: refusal }) });

      const result = await executeOperation({
        entry: buildEntry(),
        bundleId: 'acme',
        input: { id: 'inv_1', amount: 5 },
        deps: buildDeps({
          outbound: baseOutbound({ egressProxy: 'http://proxy.internal:3128', egressProxyConnectTo }),
          fetchImpl: undefined,
        }),
      });

      expect(result.ok).toBe(false);
      expect(result.error).toContain('fetch failed: Proxy response (403) !== 200 when HTTP Tunneling');
      expect(result.error?.includes("set outbound.egressProxyConnectTo: 'hostname'")).toBe(hinted);
    },
  );

  it.each([undefined, 'approved-address' as const])(
    'sends an IP-literal host, checked as it is, through the proxy with egressProxyConnectTo %p',
    async (egressProxyConnectTo) => {
      const entry = buildEntry();
      const result = await executeOperation({
        entry: { ...entry, service: { ...entry.service, baseUrl: 'http://127.0.0.1:9999' } },
        bundleId: 'acme',
        input: { id: 'inv_1', amount: 5 },
        deps: buildDeps({
          outbound: baseOutbound({ egressProxy: 'http://proxy.internal:3128', egressProxyConnectTo }),
          allowedHosts: new Set(['127.0.0.1']),
          fetchImpl: undefined,
        }),
      });

      expect(result.ok).toBe(true);
      expect(proxiedRequests).toEqual([
        { url: 'http://127.0.0.1:9999/v1/invoices/inv_1', proxyUrl: 'http://proxy.internal:3128', pinned: false },
      ]);
    },
  );
});
