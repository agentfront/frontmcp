import { exportJWK, generateKeyPair, type JWK } from 'jose';

import { ClientKeySet, publicKeySetProblem } from '../client-key-set';

const URI = 'https://robot.example/jwks';
const MINUTE = 60_000;

let first: JWK;
let second: JWK;
let secret: JWK;
let clock: number;
let published: unknown;
let reads: number;
let redirects: Array<string | undefined>;

beforeAll(async () => {
  const [one, two] = [await generateKeyPair('ES256', { extractable: true }), await generateKeyPair('ES256')];
  first = { ...(await exportJWK(one.publicKey)), kid: 'first' };
  second = { ...(await exportJWK(two.publicKey)), kid: 'second' };
  secret = { ...(await exportJWK(one.privateKey)), kid: 'first' };
});

beforeEach(() => {
  clock = 0;
  reads = 0;
  redirects = [];
  published = { keys: [first] };
});

/** A key set whose address answers `published`, or what that function makes, or fails while it is an error. */
const keySet = (uri = URI) =>
  new ClientKeySet(uri, {
    now: () => clock,
    resolveHost: async () => ({ allowed: true, reason: '', addresses: [{ address: '203.0.113.7', family: 4 }] }),
    fetchFor: () => async (_url, init) => {
      reads += 1;
      redirects.push(init?.redirect);
      if (published instanceof Error) throw published;
      if (typeof published === 'function') return published();
      return Response.json(published) as never;
    },
  });

const kids = async (set: ClientKeySet, refresh = false) => (await set.keys(refresh)).keys.map(({ kid }) => kid);

describe('the keys a client publishes at its jwksUri', () => {
  it('are read once for ten minutes, by all that ask at the same time, without following a redirect', async () => {
    const set = keySet();
    await Promise.all([set.keys(false), set.keys(false), set.keys(false)]);
    clock = 9 * MINUTE;
    await set.keys(false);
    expect(reads).toBe(1);
    expect(redirects).toEqual(['manual']);
    clock = 10 * MINUTE;
    await set.keys(false);
    expect(reads).toBe(2);
  });

  it.each(['http://127.0.0.1:4000/jwks', 'HTTP://127.0.0.1:4000/jwks'])(
    'are read on this machine at %s',
    async (uri) => {
      expect(await kids(keySet(uri))).toEqual(['first']);
    },
  );

  it('are read again for a key the set lacks, at most every 30 seconds', async () => {
    const set = keySet();
    await set.keys(false);
    published = { keys: [first, second] };
    expect(await kids(set, true)).toEqual(['first']);
    clock = 30_000;
    expect(await kids(set, true)).toEqual(['first', 'second']);
    clock = 59_000;
    await set.keys(true);
    expect(reads).toBe(2);
  });

  it('end with an answer that is too large, and not with one that breaks off', async () => {
    const set = keySet();
    await set.keys(false);
    clock = 11 * MINUTE;
    const headers = { 'content-type': 'application/json' };
    const breaksOff = new ReadableStream({ pull: (body) => body.error(new Error('the connection was closed')) });
    published = () => new Response(breaksOff, { headers });
    expect(await kids(set)).toEqual(['first']);

    clock = 12 * MINUTE;
    published = () => new Response(JSON.stringify({ keys: [first], more: 'x'.repeat(65 * 1024) }), { headers });
    await expect(set.keys(false)).rejects.toThrow('exceeds the limit');
  });

  it('count for an hour at most while the address does not answer', async () => {
    const set = keySet();
    await set.keys(false);
    published = new Error('down');
    clock = 59 * MINUTE;
    expect(await kids(set)).toEqual(['first']);
    clock = 60 * MINUTE;
    await expect(set.keys(false)).rejects.toThrow();
  });

  it('are none until the address answered, and the address is not asked for each request', async () => {
    published = new Error('down');
    const set = keySet();
    await expect(set.keys(false)).rejects.toThrow('down');
    published = { keys: [first] };
    await expect(set.keys(false)).rejects.toThrow('a moment ago');
    expect(reads).toBe(1);
    clock = 30_000;
    expect(await kids(set)).toEqual(['first']);
  });

  it.each<[string, () => unknown]>([
    ['a set without a key', () => ({ keys: [] })],
    ['a set with a private key', () => ({ keys: [first, secret] })],
    ['a set with a symmetric key', () => ({ keys: [{ kty: 'oct', k: 'c2VjcmV0' }] })],
    ['no key set', () => ({ message: 'moved' })],
    ['no JSON', () => () => new Response('{', { headers: { 'content-type': 'application/json' } })],
    ['404', () => () => new Response('', { status: 404 })],
    ['410', () => () => new Response('', { status: 410 })],
    ['a redirect', () => () => new Response('', { status: 302, headers: { location: URI } })],
  ])('end at once when the address answers with %s', async (_label, answer) => {
    const set = keySet();
    await set.keys(false);
    clock = 30_000;
    published = answer();
    await expect(set.keys(true)).rejects.toThrow();
    clock = 31_000;
    await expect(set.keys(false)).rejects.toThrow('a moment ago');
    clock = 60_000;
    published = { keys: [second] };
    expect(await kids(set)).toEqual(['second']);
  });

  it.each([408, 429, 503])('stay for a while when the address answers %i', async (status) => {
    const set = keySet();
    await set.keys(false);
    clock = 11 * MINUTE;
    published = () => new Response('', { status });
    expect(await kids(set)).toEqual(['first']);
    clock = 61 * MINUTE;
    await expect(set.keys(false)).rejects.toThrow(`HTTP ${status}`);
  });

  it.each([
    ['a number of seconds', '120', 2 * MINUTE],
    ['less than the usual 30 seconds', '1', 30_000],
    ['more than ten minutes', '86400', 10 * MINUTE],
    ['no number of seconds', 'soon', 30_000],
  ])('are asked for again after the wait that a 429 names: %s', async (_label, retryAfter, waitMs) => {
    const set = keySet();
    await set.keys(false);
    clock = MINUTE;
    published = () => new Response('', { status: 429, headers: { 'retry-after': retryAfter } });
    expect(await kids(set, true)).toEqual(['first']);
    published = { keys: [second] };
    clock = MINUTE + waitMs - 1;
    expect(await kids(set, true)).toEqual(['first']);
    clock = MINUTE + waitMs;
    expect(await kids(set, true)).toEqual(['second']);
  });

  it('are not read from a host at a private address', async () => {
    const set = new ClientKeySet('https://10.0.0.7/jwks');
    await expect(set.keys(false)).rejects.toThrow(/refused|https/);
  });
});

it('publicKeySetProblem names no key material', () => {
  expect(publicKeySetProblem({ keys: [first] })).toBeUndefined();
  const problem = publicKeySetProblem({ keys: [secret] });
  expect(problem).toContain('not a public');
  expect(problem).not.toContain(String(secret.d));
});
