import * as dns from 'node:dns';

import { exportJWK, generateKeyPair, type JWK } from 'jose';

import { pinnedFetch } from '@frontmcp/utils';

import { discoverWagJwksUri, fetchWagJson, fetchWagKeySet, wagDiscoveryUrls, WagFetchError } from '../wag.fetcher';
import { WagKeySource } from '../wag.keys';
import { WagError } from '../wag.refusals';

jest.mock('node:dns', () => ({ promises: { lookup: jest.fn() } }));
jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  pinnedFetch: jest.fn(),
}));

const mockDnsLookup = dns.promises.lookup as unknown as jest.Mock;
const mockPinnedFetch = pinnedFetch as jest.Mock;

const PUBLIC_ADDRESS: dns.LookupAddress = { address: '93.184.216.34', family: 4 };
const PRIVATE_ADDRESS: dns.LookupAddress = { address: '169.254.169.254', family: 4 };
const ISSUER = 'https://wip.example.com';
const JWKS_URI = 'https://wip.example.com/jwks';
const TOKEN = { payload: '', signature: '' };

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

let routes: Record<string, Handler>;
let requests: Array<{ url: string; addresses: dns.LookupAddress[] }>;

function json(body: unknown, contentType = 'application/json'): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': contentType } });
}

function requestsTo(url: string): number {
  return requests.filter((request) => request.url === url).length;
}

async function refusalOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error instanceof WagError ? error.reason : String((error as Error).message ?? error);
  }
}

afterEach(() => jest.restoreAllMocks());

beforeEach(() => {
  routes = {};
  requests = [];
  mockDnsLookup.mockReset();
  mockDnsLookup.mockImplementation(async () => [PUBLIC_ADDRESS]);
  mockPinnedFetch.mockReset();
  mockPinnedFetch.mockImplementation(
    (addresses: dns.LookupAddress[]) => async (input: string | URL, init: RequestInit) => {
      const url = String(input);
      requests.push({ url, addresses });
      const handler = routes[url];
      return handler ? handler(url, init) : new Response('not found', { status: 404 });
    },
  );
});

describe('fetchWagJson', () => {
  it('connects only to the addresses the check approved', async () => {
    routes[JWKS_URI] = () => json({ keys: [] });

    await expect(fetchWagJson(JWKS_URI)).resolves.toEqual({ keys: [] });

    expect(requests).toEqual([{ url: JWKS_URI, addresses: [PUBLIC_ADDRESS] }]);
    expect(mockDnsLookup).toHaveBeenCalledTimes(1);
  });

  it('refuses a hostname that resolves to a public and a private address, before any connection', async () => {
    mockDnsLookup.mockImplementation(async () => [PUBLIC_ADDRESS, PRIVATE_ADDRESS]);

    await expect(fetchWagJson(JWKS_URI)).rejects.toThrow(WagFetchError);
    expect(requests).toEqual([]);
  });

  it('never connects to a later private answer for a hostname that first resolved to a public address', async () => {
    mockDnsLookup.mockResolvedValueOnce([PUBLIC_ADDRESS]).mockResolvedValue([PRIVATE_ADDRESS]);
    routes[JWKS_URI] = () => json({ keys: [] });

    await fetchWagJson(JWKS_URI);
    await expect(fetchWagJson(JWKS_URI)).rejects.toThrow('blocked address');

    expect(requests).toEqual([{ url: JWKS_URI, addresses: [PUBLIC_ADDRESS] }]);
  });

  it.each([
    'https://[::ffff:127.0.0.1]/jwks',
    'https://2130706433/jwks',
    'https://0x7f.1/jwks',
    'https://[fd00::1]/jwks',
    'https://100.64.0.1/jwks',
    'https://[64:ff9b::a9fe:a9fe]/jwks',
    'https://169.254.169.254/jwks',
    'https://localhost/jwks',
  ])('refuses %s', async (url) => {
    await expect(fetchWagJson(url)).rejects.toThrow(WagFetchError);
    expect(requests).toEqual([]);
    expect(mockDnsLookup).not.toHaveBeenCalled();
  });

  it('refuses a redirect without following it', async () => {
    routes[JWKS_URI] = () => new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/jwks' } });

    await expect(fetchWagJson(JWKS_URI)).rejects.toThrow('redirects are refused');
    expect(requests.map((request) => request.url)).toEqual([JWKS_URI]);
  });

  it('refuses a body over 64 KiB', async () => {
    routes[JWKS_URI] = () => json({ keys: [], padding: 'x'.repeat(70 * 1024) });

    await expect(fetchWagJson(JWKS_URI)).rejects.toThrow(WagFetchError);
  });

  it('refuses a text/html body, and accepts a JWK Set content type with parameters', async () => {
    routes[JWKS_URI] = () => json({ keys: [] }, 'text/html');
    await expect(fetchWagJson(JWKS_URI)).rejects.toThrow("content-type 'text/html'");

    routes[JWKS_URI] = () => json({ keys: [] }, 'application/jwk-set+json; charset=utf-8');
    await expect(fetchWagJson(JWKS_URI)).resolves.toEqual({ keys: [] });
  });

  it('refuses a status other than 200', async () => {
    await expect(fetchWagJson(JWKS_URI)).rejects.toThrow('HTTP 404');
  });

  it.each([
    ['seconds', '120', 120],
    ['a date', 'Thu, 31 Dec 2026 10:02:00 GMT', 120],
    ['a date that has passed', 'Thu, 31 Dec 2026 09:00:00 GMT', 0],
    ['no time', 'soon', undefined],
    ['a number below zero', '-5', undefined],
    ['nothing', undefined, undefined],
  ])('says how long to wait when the host names %s', async (_label, header, retryAfterSeconds) => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 31, 10));
    routes[JWKS_URI] = () => new Response('', { status: 503, headers: header ? { 'retry-after': header } : {} });

    const failure = await fetchWagJson(JWKS_URI).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(WagFetchError);
    expect(failure).toHaveProperty('retryAfterSeconds', retryAfterSeconds);
  });

  it('gives up after the timeout', async () => {
    routes[JWKS_URI] = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });

    await expect(fetchWagJson(JWKS_URI, {}, { timeoutMs: 20 })).rejects.toThrow('no response within 20 ms');
  });

  it('gives up after the timeout while the host is still being resolved, and never connects', async () => {
    mockDnsLookup.mockImplementation(() => new Promise<never>(() => undefined));
    routes[JWKS_URI] = () => json({ keys: [] });

    await expect(fetchWagJson(JWKS_URI, {}, { timeoutMs: 20 })).rejects.toThrow('no response within 20 ms');
    expect(requests).toEqual([]);
  });

  it('refuses to connect when fetch goes through a dispatcher of its own, such as a proxy', async () => {
    const dispatcherKey = Symbol.for('undici.globalDispatcher.1');
    const globals = globalThis as unknown as Record<symbol, unknown>;
    const installed = globals[dispatcherKey];
    class ProxyAgent {}
    globals[dispatcherKey] = new ProxyAgent();
    routes[JWKS_URI] = () => json({ keys: [] });
    try {
      await expect(fetchWagJson(JWKS_URI)).rejects.toThrow('dispatcher of its own');
      expect(requests).toEqual([]);
    } finally {
      globals[dispatcherKey] = installed;
    }
  });

  it('allows an http loopback URL only with allowLoopback outside production, without the address check', async () => {
    const loopbackUrl = 'http://127.0.0.1:9100/jwks';
    const plainFetch = jest.spyOn(global, 'fetch').mockResolvedValue(json({ keys: [] }));
    try {
      await expect(fetchWagJson(loopbackUrl, { production: false })).rejects.toThrow('allowLoopback');
      await expect(fetchWagJson(loopbackUrl, { allowLoopback: true, production: true })).rejects.toThrow('production');
      await expect(fetchWagJson(loopbackUrl, { allowLoopback: true, stored: true, production: false })).rejects.toThrow(
        'static entries only',
      );
      await expect(fetchWagJson(loopbackUrl, { allowLoopback: true, production: false })).resolves.toEqual({
        keys: [],
      });
      expect(plainFetch).toHaveBeenCalledTimes(1);
      expect(mockDnsLookup).not.toHaveBeenCalled();
    } finally {
      plainFetch.mockRestore();
    }
  });
});

describe('fetchWagKeySet', () => {
  it('refuses 21 keys and accepts 20', async () => {
    const key = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' };
    routes[JWKS_URI] = () => json({ keys: Array(21).fill(key) });
    await expect(fetchWagKeySet(JWKS_URI)).rejects.toThrow('21 keys, at most 20');

    routes[JWKS_URI] = () => json({ keys: Array(20).fill(key) });
    await expect(fetchWagKeySet(JWKS_URI)).resolves.toHaveProperty('keys.length', 20);
  });

  it('refuses a document that is not a JWK Set', async () => {
    routes[JWKS_URI] = () => json({ issuer: ISSUER });
    await expect(fetchWagKeySet(JWKS_URI)).rejects.toThrow('not a JWK Set');
  });
});

describe('WAG discovery', () => {
  it('tries the appended OpenID Connect form, then the inserted RFC 8414 form', () => {
    expect(wagDiscoveryUrls('https://wip.example.com/tenants/acme')).toEqual([
      'https://wip.example.com/tenants/acme/.well-known/openid-configuration',
      'https://wip.example.com/.well-known/oauth-authorization-server/tenants/acme',
    ]);
    expect(wagDiscoveryUrls('https://wip.example.com/')).toEqual([
      'https://wip.example.com/.well-known/openid-configuration',
      'https://wip.example.com/.well-known/oauth-authorization-server',
    ]);
  });

  it('resolves a path issuer through the appended form', async () => {
    const issuer = 'https://wip.example.com/tenants/acme';
    routes[`${issuer}/.well-known/openid-configuration`] = () => json({ issuer, jwks_uri: JWKS_URI });

    await expect(discoverWagJwksUri(issuer)).resolves.toBe(JWKS_URI);
    expect(requests.map((request) => request.url)).toEqual([`${issuer}/.well-known/openid-configuration`]);
  });

  it('uses the RFC 8414 form when the first has no document, and tries nothing else', async () => {
    const issuer = 'https://wip.example.com/tenants/acme';
    const rfc8414 = 'https://wip.example.com/.well-known/oauth-authorization-server/tenants/acme';
    routes[rfc8414] = () => json({ issuer, jwks_uri: JWKS_URI });

    await expect(discoverWagJwksUri(issuer)).resolves.toBe(JWKS_URI);
    expect(requests.map((request) => request.url)).toEqual([...wagDiscoveryUrls(issuer)]);
  });

  it('refuses a document whose issuer has an extra slash', async () => {
    const [openIdUrl, rfc8414Url] = wagDiscoveryUrls(ISSUER);
    routes[openIdUrl] = () => json({ issuer: `${ISSUER}/`, jwks_uri: JWKS_URI });
    routes[rfc8414Url] = () => json({ issuer: `${ISSUER}/`, jwks_uri: JWKS_URI });

    await expect(discoverWagJwksUri(ISSUER)).rejects.toThrow('no metadata document names this issuer');
  });

  it('refuses a 301', async () => {
    for (const url of wagDiscoveryUrls(ISSUER)) {
      routes[url] = () => new Response(null, { status: 301, headers: { location: `${ISSUER}/moved` } });
    }

    await expect(discoverWagJwksUri(ISSUER)).rejects.toThrow('redirects are refused');
    expect(requestsTo(`${ISSUER}/moved`)).toBe(0);
  });

  it('refuses a discovered jwks_uri that is not https', async () => {
    const [openIdUrl] = wagDiscoveryUrls(ISSUER);
    routes[openIdUrl] = () => json({ issuer: ISSUER, jwks_uri: 'http://wip.example.com/jwks' });

    await expect(discoverWagJwksUri(ISSUER)).rejects.toThrow('jwks_uri must use https');
  });
});

describe('WagKeySource', () => {
  let rsaJwk: JWK;
  let ecJwk: JWK;
  let rotatedJwk: JWK;

  beforeAll(async () => {
    rsaJwk = await exportJWK((await generateKeyPair('RS256', { extractable: true })).publicKey);
    ecJwk = { ...(await exportJWK((await generateKeyPair('ES256')).publicKey)), kid: 'k1', alg: 'ES256' };
    rotatedJwk = { ...(await exportJWK((await generateKeyPair('ES256')).publicKey)), kid: 'k2', alg: 'ES256' };
  });

  function discoveryEntry() {
    const [openIdUrl] = wagDiscoveryUrls(ISSUER);
    routes[openIdUrl] = () => json({ issuer: ISSUER, jwks_uri: JWKS_URI });
    return { issuer: ISSUER, discovery: true };
  }

  it('refuses an RSA key without alg for PS256 when the entry allows RS256 only', async () => {
    const source = new WagKeySource({ issuer: ISSUER, jwks: { keys: [rsaJwk] }, algorithms: ['RS256'] });

    expect(await refusalOf(source.getKey({ alg: 'PS256' }, TOKEN))).toBe('alg_not_allowed');
    await expect(source.getKey({ alg: 'RS256' }, TOKEN)).resolves.toBeDefined();
  });

  it('uses a key that carries alg only with that alg', async () => {
    const source = new WagKeySource({ issuer: ISSUER, jwks: { keys: [{ ...rsaJwk, alg: 'RS256' }] } });

    expect(await refusalOf(source.getKey({ alg: 'PS256' }, TOKEN))).toBe('alg_not_allowed');
  });

  it('refuses a symmetric or missing algorithm before any fetch', async () => {
    const source = new WagKeySource({ issuer: ISSUER, jwksUri: JWKS_URI });

    expect(await refusalOf(source.getKey({ alg: 'HS256' }, TOKEN))).toBe('alg_not_allowed');
    expect(await refusalOf(source.getKey({ alg: 'none' }, TOKEN))).toBe('alg_not_allowed');
    expect(requests).toEqual([]);
  });

  it('picks up a new kid after rotation', async () => {
    let now = 0;
    let keys = [ecJwk];
    routes[JWKS_URI] = () => json({ keys });
    const source = new WagKeySource(discoveryEntry(), {}, { now: () => now });

    await expect(source.getKey({ alg: 'ES256', kid: 'k1' }, TOKEN)).resolves.toBeDefined();
    keys = [ecJwk, rotatedJwk];
    now += 31_000;

    await expect(source.getKey({ alg: 'ES256', kid: 'k2' }, TOKEN)).resolves.toBeDefined();
    expect(requestsTo(JWKS_URI)).toBe(2);
  });

  it('fetches the key set once and discovery never for 50 unknown kids within 30 s', async () => {
    let now = 0;
    routes[JWKS_URI] = () => json({ keys: [ecJwk] });
    const source = new WagKeySource(discoveryEntry(), {}, { now: () => now });
    await source.getKey({ alg: 'ES256', kid: 'k1' }, TOKEN);
    requests = [];
    now += 31_000;

    for (let index = 0; index < 50; index += 1) {
      now += 500;
      const refusal = await refusalOf(source.getKey({ alg: 'ES256', kid: `random-${index}` }, TOKEN));
      expect(refusal).not.toBeUndefined();
    }

    expect(requestsTo(JWKS_URI)).toBe(1);
    expect(requests).toHaveLength(1);
  });

  it('fetches discovery again after an hour, and the key set after ten minutes', async () => {
    let now = 0;
    routes[JWKS_URI] = () => json({ keys: [ecJwk] });
    const source = new WagKeySource(discoveryEntry(), {}, { now: () => now });
    const [openIdUrl] = wagDiscoveryUrls(ISSUER);

    await source.getKey({ alg: 'ES256', kid: 'k1' }, TOKEN);
    now += 600_000;
    await source.getKey({ alg: 'ES256', kid: 'k1' }, TOKEN);
    expect([requestsTo(openIdUrl), requestsTo(JWKS_URI)]).toEqual([1, 2]);

    now += 3_000_000;
    await source.getKey({ alg: 'ES256', kid: 'k1' }, TOKEN);
    expect([requestsTo(openIdUrl), requestsTo(JWKS_URI)]).toEqual([2, 3]);
  });

  it('fails closed with key_fetch_failed, never using an expired key set', async () => {
    let now = 0;
    let available = true;
    routes[JWKS_URI] = () => (available ? json({ keys: [ecJwk] }) : new Response('down', { status: 503 }));
    const source = new WagKeySource({ issuer: ISSUER, jwksUri: JWKS_URI }, {}, { now: () => now });
    await source.getKey({ alg: 'ES256', kid: 'k1' }, TOKEN);

    available = false;
    now += 600_000;
    expect(await refusalOf(source.getKey({ alg: 'ES256', kid: 'k1' }, TOKEN))).toBe('key_fetch_failed');
    expect(await refusalOf(source.getKey({ alg: 'ES256', kid: 'k1' }, TOKEN))).toBe('key_fetch_failed');
    expect(requestsTo(JWKS_URI)).toBe(2);

    available = true;
    now += 30_000;
    await expect(source.getKey({ alg: 'ES256', kid: 'k1' }, TOKEN)).resolves.toBeDefined();
  });

  it('gives key_fetch_failed on a key set timeout', async () => {
    routes[JWKS_URI] = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const source = new WagKeySource({ issuer: ISSUER, jwksUri: JWKS_URI }, {}, { timeoutMs: 20 });

    const error = await source.getKey({ alg: 'ES256', kid: 'k1' }, TOKEN).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WagError);
    expect((error as WagError).reason).toBe('key_fetch_failed');
    expect((error as WagError).cause).toBeInstanceOf(WagFetchError);
  });

  it('shares one fetch between concurrent grants', async () => {
    routes[JWKS_URI] = () => json({ keys: [ecJwk] });
    const source = new WagKeySource({ issuer: ISSUER, jwksUri: JWKS_URI });

    await Promise.all(Array.from({ length: 5 }, () => source.getKey({ alg: 'ES256', kid: 'k1' }, TOKEN)));
    expect(requestsTo(JWKS_URI)).toBe(1);
  });
});
