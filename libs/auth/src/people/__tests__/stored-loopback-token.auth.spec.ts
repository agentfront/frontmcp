/** People auth of a server whose instances share a store: each `auth` here stands for one isolate of a Worker. */
import { createMemoryStorage, type NamespacedStorage } from '@frontmcp/utils';

import { LoopbackTokenAuth, peopleAuthOptionsSchema, StoredLoopbackTokenAuth } from '../index';

const OPTIONS = peopleAuthOptionsSchema().parse({ mode: 'loopback-token', maxFailedAttempts: 3 });
const CLIENT = '203.0.113.7';

describe('StoredLoopbackTokenAuth', () => {
  let storage: NamespacedStorage;
  let first: StoredLoopbackTokenAuth;
  let second: StoredLoopbackTokenAuth;

  beforeEach(async () => {
    storage = createMemoryStorage();
    await storage.root.connect();
    first = new StoredLoopbackTokenAuth(OPTIONS, storage);
    second = new StoredLoopbackTokenAuth(OPTIONS, storage);
  });

  afterEach(async () => {
    jest.useRealTimers();
    await storage.root.disconnect();
  });

  async function signedIn(subject = 'principal:alice'): Promise<string> {
    const { code } = await first.issueCode({ subject });
    const issued = await second.redeemCode(code, CLIENT);
    if (!issued.ok) throw new Error('the code was refused');
    return issued.cookieValue;
  }

  it('signs a person in at another instance than the one that made the code, for its subject', async () => {
    const cookieValue = await signedIn();

    const sessions = await Promise.all([first.findSession(cookieValue), second.findSession(cookieValue)]);

    const session = { subject: 'principal:alice', expiresAt: expect.any(Number) };
    expect(sessions).toEqual([session, session]);
  });

  it('takes a code once, and answers a used, an unknown and a missing one alike', async () => {
    const { code } = await first.issueCode();

    const taken = await Promise.all([first.redeemCode(code, 'a'), second.redeemCode(code, 'b')]);
    const refused = [
      await first.redeemCode(code, 'c'),
      await first.redeemCode('unknown', 'd'),
      await first.redeemCode(undefined, 'e'),
    ];

    expect(taken.map(({ ok }) => ok).sort()).toEqual([false, true]);
    expect(refused).toEqual(Array(3).fill({ ok: false, reason: 'invalid' }));
  });

  it('locks a client out after its failed attempts, except for a right code', async () => {
    const { code } = await first.issueCode();

    const attempts = [
      await first.redeemCode('guess-1', CLIENT),
      await first.redeemCode('guess-2', CLIENT),
      await first.redeemCode('guess-3', CLIENT),
    ];

    expect(attempts.map((attempt) => !attempt.ok && attempt.reason)).toEqual(['invalid', 'invalid', 'locked']);
    expect((await first.redeemCode(code, CLIENT)).ok).toBe(true);
  });

  it('ends a code and a session when they expire', async () => {
    jest.useFakeTimers();
    const { code, expiresAt } = await first.issueCode();
    const cookieValue = await signedIn();

    jest.setSystemTime(expiresAt);
    const late = await second.redeemCode(code, CLIENT);
    const before = await first.findSession(cookieValue);
    jest.setSystemTime(Date.now() + OPTIONS.sessionTtlMs);

    expect(late).toEqual({ ok: false, reason: 'invalid' });
    expect(before).toBeDefined();
    expect(await first.findSession(cookieValue)).toBeUndefined();
  });

  it('signs a person out at every instance', async () => {
    const cookieValue = await signedIn();

    await first.signOut(cookieValue);

    expect(await second.findSession(cookieValue)).toBeUndefined();
  });

  it('keeps digests only, each good for its own purpose', async () => {
    const { code } = await first.issueCode();
    const cookieValue = await signedIn();

    const keys = await storage.keys('*');

    expect(keys.map((key) => key.split(':')[0]).sort()).toEqual(['code', 'session']);
    expect(keys.join()).not.toContain(code);
    expect(keys.join()).not.toContain(cookieValue);
    expect(await second.findSession(code)).toBeUndefined();
    expect(await second.redeemCode(cookieValue, CLIENT)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses the methods that cannot wait for the store, and names the ones that do', async () => {
    expect(() => first.createCode()).toThrow(/await issueCode\(\{ subject \}\)/);
    expect(() => first.exchangeCode()).toThrow(/await redeemCode\(code, client\)/);
    expect(() => first.verifySession()).toThrow(/await findSession\(cookieValue\)/);
    expect(() => first.endSession()).toThrow(/await signOut\(cookieValue\)/);
    await expect(first.issueCode({ subject: '' })).rejects.toThrow(TypeError);
  });
});

describe('LoopbackTokenAuth.issueCode', () => {
  it('makes a code as createCode does, on a server with one process', async () => {
    const auth = new LoopbackTokenAuth(OPTIONS);

    const { code } = await auth.issueCode({ subject: 'principal:alice' });
    const issued = await auth.redeemCode(code, CLIENT);

    expect(issued.ok && (await auth.findSession(issued.cookieValue))?.subject).toBe('principal:alice');
  });

  it('makes none on an edge runtime without a store for it, and says what to configure', async () => {
    const globals = globalThis as Record<string, unknown>;
    globals['EdgeRuntime'] = 'test';
    try {
      const issuing = new LoopbackTokenAuth(OPTIONS).issueCode({ subject: 'principal:alice' });

      await expect(issuing).rejects.toThrow(/elicitation\.persistent\.storage.*'cloudflare-d1'/);
    } finally {
      delete globals['EdgeRuntime'];
    }
  });
});
