/**
 * A token signed with a key the cached key set doesn't have (the provider rotated to a new `kid`)
 * makes JwksService fetch the keys again before refusing it, instead of waiting out the 6-hour
 * cache. At most one such refetch per provider a minute, so tokens with made-up `kid`s can't
 * hammer the provider.
 */
import * as dns from 'node:dns';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { createRequestStore } from '@frontmcp/utils';

import { JwksService } from '../jwks.service';

jest.mock('node:dns', () => ({ promises: { lookup: jest.fn() } }));
let mockOnEdge = false;
// The DNS answers here are public addresses no test dials: a pinned request goes to the mocked `fetch`.
jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  isEdgeRuntime: () => mockOnEdge,
  pinnedFetch: () => (input: string | URL, init?: RequestInit) => fetch(input, init),
}));

const ISSUER = 'https://idp.example.com';
const KEYS_URL = 'https://idp.example.com/keys';
const PROVIDER = { id: 'idp', issuerUrl: ISSUER, jwksUri: KEYS_URL };

describe('JwksService — unknown kid', () => {
  let currentKey: JWK;
  let nextKey: JWK;
  let nextPrivateKey: CryptoKey;
  let currentPrivateKey: CryptoKey;
  let publishedKeys: JWK[];
  let mockFetch: jest.SpyInstance;

  beforeAll(async () => {
    const current = await generateKeyPair('ES256');
    const next = await generateKeyPair('ES256');
    currentPrivateKey = current.privateKey;
    nextPrivateKey = next.privateKey;
    currentKey = { ...(await exportJWK(current.publicKey)), kid: 'desk-2', alg: 'ES256', use: 'sig' };
    nextKey = { ...(await exportJWK(next.publicKey)), kid: 'desk-3', alg: 'ES256', use: 'sig' };
  });

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    (dns.promises.lookup as unknown as jest.Mock).mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    publishedKeys = [currentKey];
    mockFetch = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async (input) =>
        String(input) === KEYS_URL
          ? Response.json({ keys: publishedKeys })
          : new Response('not found', { status: 404 }),
      );
  });

  afterEach(() => {
    mockOnEdge = false;
    mockFetch.mockRestore();
    jest.useRealTimers();
  });

  function sign(privateKey: CryptoKey, kid: string): Promise<string> {
    return new SignJWT({ sub: 'nour' })
      .setProtectedHeader({ alg: 'ES256', kid })
      .setIssuer(ISSUER)
      .setExpirationTime('10m')
      .sign(privateKey);
  }

  it('fetches the keys again for a kid the cache lacks, and verifies the token', async () => {
    const service = new JwksService();
    expect(await service.verifyTransparentToken(await sign(currentPrivateKey, 'desk-2'), [PROVIDER])).toMatchObject({
      ok: true,
    });

    publishedKeys = [currentKey, nextKey];
    const result = await service.verifyTransparentToken(await sign(nextPrivateKey, 'desk-3'), [PROVIDER]);

    expect(result).toMatchObject({ ok: true, sub: 'nour' });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('refetches at most once a minute per provider, however many unknown kids arrive', async () => {
    const service = new JwksService();
    await service.getJwksForProvider(PROVIDER);
    const forged = await sign(nextPrivateKey, 'rogue');

    const results = await Promise.all([1, 2, 3].map(() => service.verifyTransparentToken(forged, [PROVIDER])));
    await service.verifyTransparentToken(forged, [PROVIDER]);

    expect(results.every((result) => !result.ok)).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(60_000);
    publishedKeys = [currentKey, nextKey];
    expect(await service.verifyTransparentToken(await sign(nextPrivateKey, 'desk-3'), [PROVIDER])).toMatchObject({
      ok: true,
    });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('refuses a token when the refetch fails and the cached keys are past the stale window', async () => {
    const service = new JwksService();
    await service.getJwksForProvider(PROVIDER);

    jest.advanceTimersByTime(25 * 60 * 60 * 1000);
    mockFetch.mockImplementation(async () => new Response('unavailable', { status: 503 }));
    const result = await service.verifyTransparentToken(await sign(currentPrivateKey, 'desk-2'), [PROVIDER]);

    expect(result.ok).toBe(false);
  });

  it('makes one fetch for callers that ask at once, and none for five seconds after one that found no keys', async () => {
    const service = new JwksService();
    const found = async () => (await service.getJwksForProvider(PROVIDER))?.keys.length ?? 0;
    const answer = mockFetch.getMockImplementation();
    mockFetch.mockImplementation(async () => new Response('unavailable', { status: 503 }));

    expect(await Promise.all([found(), found(), found()])).toEqual([0, 0, 0]);
    const requests = mockFetch.mock.calls.length;
    expect(new Set(mockFetch.mock.calls.map(([input]) => String(input))).size).toBe(requests);

    mockFetch.mockImplementation(answer);
    jest.advanceTimersByTime(4_000);
    expect(await found()).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(requests);

    jest.advanceTimersByTime(1_000);
    expect(await Promise.all([found(), found()])).toEqual([1, 1]);
    expect(mockFetch).toHaveBeenCalledTimes(requests + 1);
  });

  it('fetches the keys outside the request that needs them', async () => {
    const service = new JwksService();
    const request = createRequestStore<string>();
    const fetchedIn: Array<string | undefined> = [];
    mockFetch.mockImplementation(async () => {
      fetchedIn.push(request.getStore());
      return Response.json({ keys: publishedKeys });
    });

    await request.run('request', () => service.getJwksForProvider(PROVIDER));

    expect(fetchedIn).toEqual([undefined]);
  });

  it('keeps the fetches of two providers apart', async () => {
    const service = new JwksService();
    mockFetch.mockImplementation(async (input) =>
      String(input) === KEYS_URL ? Response.json({ keys: [currentKey] }) : new Response('unavailable', { status: 503 }),
    );

    expect(await service.getJwksForProvider({ id: 'other', issuerUrl: 'https://other.example.com' })).toBeUndefined();
    expect((await service.getJwksForProvider(PROVIDER))?.keys).toHaveLength(1);
  });

  describe('on an edge runtime, where a fetch ends with the request that made it', () => {
    /** Runs `request`, whose fetch never settles: its client has gone. */
    async function leave(request: () => Promise<unknown>): Promise<void> {
      const made = mockFetch.mock.calls.length;
      mockFetch.mockImplementationOnce(() => new Promise<Response>(() => undefined));
      void request();
      while (mockFetch.mock.calls.length === made) await new Promise(setImmediate);
    }

    beforeEach(() => {
      mockOnEdge = true;
    });

    it('fetches the keys for each request, and does not wait for the fetch of another', async () => {
      const service = new JwksService();
      await leave(() => service.getJwksForProvider(PROVIDER));

      expect((await service.getJwksForProvider(PROVIDER))?.keys).toHaveLength(1);
    });

    it('does so for an unknown kid too, at most once a minute after a refetch that is over', async () => {
      const service = new JwksService();
      await service.getJwksForProvider(PROVIDER);
      publishedKeys = [currentKey, nextKey];
      const token = await sign(nextPrivateKey, 'desk-3');
      await leave(() => service.verifyTransparentToken(token, [PROVIDER]));

      expect(await service.verifyTransparentToken(token, [PROVIDER])).toMatchObject({ ok: true });
      await service.verifyTransparentToken(await sign(nextPrivateKey, 'rogue'), [PROVIDER]);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('makes none for five seconds after a fetch that found no keys, whatever else is in flight', async () => {
      const service = new JwksService();
      const down = async () => new Response('unavailable', { status: 503 });
      let answer: (response: Response) => void = () => undefined;
      mockFetch.mockImplementationOnce(() => new Promise<Response>((resolve) => (answer = resolve)));
      const failing = service.getJwksForProvider(PROVIDER);
      while (mockFetch.mock.calls.length === 0) await new Promise(setImmediate);
      await leave(() => service.getJwksForProvider(PROVIDER));
      mockFetch.mockImplementation(down);
      answer(await down());
      expect(await failing).toBeUndefined();
      const requests = mockFetch.mock.calls.length;

      jest.advanceTimersByTime(4_000);
      expect(await service.getJwksForProvider(PROVIDER)).toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(requests);
    });
  });

  it('never fetches for a provider with inline keys', async () => {
    const service = new JwksService();

    const result = await service.verifyTransparentToken(await sign(nextPrivateKey, 'desk-3'), [
      { id: 'idp', issuerUrl: ISSUER, jwks: { keys: [currentKey] } },
    ]);

    expect(result.ok).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
