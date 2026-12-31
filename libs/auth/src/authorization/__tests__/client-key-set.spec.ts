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

/** A key set whose address answers `published`, or fails while that is an error. */
const keySet = (uri = URI) =>
  new ClientKeySet(uri, {
    now: () => clock,
    resolveHost: async () => ({ allowed: true, reason: '', addresses: [{ address: '203.0.113.7', family: 4 }] }),
    fetchFor: () => async (_url, init) => {
      reads += 1;
      redirects.push(init?.redirect);
      if (published instanceof Error) throw published;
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
    await expect(set.keys(false)).rejects.toThrow('30 seconds');
    expect(reads).toBe(1);
    clock = 30_000;
    expect(await kids(set)).toEqual(['first']);
  });

  it('are not taken from a set with a private or symmetric key, or without a key; the last good set stays', async () => {
    const set = keySet();
    await set.keys(false);
    for (const keys of [[first, secret], [{ kty: 'oct', k: 'c2VjcmV0' }], []]) {
      clock += 30_000;
      published = { keys };
      expect(await kids(set, true)).toEqual(['first']);
    }
    published = { keys: [secret] };
    await expect(keySet().keys(false)).rejects.toThrow('not used');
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
