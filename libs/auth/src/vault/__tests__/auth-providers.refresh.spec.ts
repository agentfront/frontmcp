/**
 * `this.authProviders.refresh()` refreshes a caller's credential once, across requests and across instances that share
 * a store, takes the credential to refresh from the vault, and never replaces a newer one the vault keeps (#1671).
 */
import { MemoryStorageAdapter, StorageNotSupportedError, type StorageAdapter } from '@frontmcp/utils';

import type { AuthorizationVault } from '../../session';
import { AuthProvidersAccessorImpl } from '../auth-providers.accessor.impl';
import { AuthProvidersRegistry } from '../auth-providers.registry';
import type { CredentialProviderConfig } from '../auth-providers.types';
import { AuthProvidersVault } from '../auth-providers.vault';
import { CredentialCache } from '../credential-cache';
import { LazyCredentialLoader } from '../credential-loaders/lazy-loader';

type OAuth = {
  type: 'oauth';
  accessToken: string;
  tokenType: string;
  scopes: string[];
  refreshToken?: string;
  expiresAt?: number;
};

const oauth = (accessToken: string, refreshToken: string): OAuth => ({
  type: 'oauth',
  accessToken,
  tokenType: 'Bearer',
  scopes: [],
  refreshToken,
  expiresAt: Date.now() + 3_600_000,
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean): Promise<void> {
  const giveUpAt = Date.now() + 3_000;
  while (!condition()) {
    if (Date.now() > giveUpAt) throw new Error('the condition never held');
    await sleep(5);
  }
}

/** An identity provider that rotates refresh tokens: each refresh token works once, and issues the next. */
class RotatingIdp {
  calls = 0;
  readonly seen: Array<string | undefined> = [];
  private current = 'rt-0';

  constructor(private readonly latencyMs = 30) {}

  async refresh(refreshToken: string | undefined, latencyMs = this.latencyMs): Promise<OAuth> {
    this.seen.push(refreshToken);
    await sleep(latencyMs);
    if (refreshToken !== this.current) throw new Error(`refresh token ${refreshToken} was already used`);
    this.calls++;
    this.current = `rt-${this.calls}`;
    return oauth(`at-${this.calls}`, this.current);
  }
}

const SESSION = 'principal:alice';

/** What a lock that was taken looks like: undefined (no lock taken) and null (held elsewhere) don't match. */
const HELD = expect.objectContaining({ release: expect.any(Function) });

function githubOf(idp: RotatingIdp): CredentialProviderConfig<OAuth> {
  return {
    name: 'github',
    scope: 'user',
    loading: 'lazy',
    factory: async () => null,
    refresh: async ({ existingCredential }) => idp.refresh(existingCredential?.refreshToken),
  };
}

async function memoryStore(): Promise<MemoryStorageAdapter> {
  const storage = new MemoryStorageAdapter({ enableSweeper: false });
  await storage.connect();
  return storage;
}

/** One server instance: its vault on the shared store, and an accessor per request. */
function instanceOf(storage: StorageAdapter, provider: CredentialProviderConfig<OAuth>, lockTtl?: number) {
  const debug = jest.fn();
  const logger = { debug, info: jest.fn(), warn: jest.fn(), error: jest.fn(), verbose: jest.fn() };
  const vault = new AuthProvidersVault(storage, { pepper: 'refresh-spec', lockTtl, logger });
  const registry = new AuthProvidersRegistry({ providers: [provider as unknown as CredentialProviderConfig] });
  const request = () =>
    new AuthProvidersAccessorImpl(
      registry,
      vault,
      new CredentialCache(),
      new LazyCredentialLoader(),
      { sessionId: SESSION, userSub: 'alice', vault: {} as AuthorizationVault },
      logger,
    );
  return { vault, request, debug };
}

const accessTokenOf = (resolved: { credential: unknown } | null) =>
  (resolved?.credential as OAuth | undefined)?.accessToken;
const keptIn = async (vault: AuthProvidersVault) =>
  (await vault.getCredential<OAuth>(SESSION, 'github', 'user', 'alice'))?.refreshToken;

describe('AuthProvidersAccessor.refresh()', () => {
  it('refreshes as before within one request, when nothing else refreshes', async () => {
    const idp = new RotatingIdp();
    const one = instanceOf(await memoryStore(), githubOf(idp));
    await one.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');
    const request = one.request();
    await request.get('github');

    const first = await request.refresh('github');
    const started = Date.now();
    const second = await request.refresh('github');

    expect([accessTokenOf(first), accessTokenOf(second)]).toEqual(['at-1', 'at-2']);
    expect(idp.seen).toEqual(['rt-0', 'rt-1']);
    expect(await keptIn(one.vault)).toBe('rt-2');
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('refreshes once for N concurrent requests on one instance', async () => {
    const idp = new RotatingIdp();
    const one = instanceOf(await memoryStore(), githubOf(idp));
    await one.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');

    const results = await Promise.all(Array.from({ length: 8 }, () => one.request().refresh('github')));

    expect(idp.calls).toBe(1);
    expect(idp.seen).toEqual(['rt-0']);
    expect(results.map(accessTokenOf)).toEqual(Array(8).fill('at-1'));
    expect(await keptIn(one.vault)).toBe('rt-1');
  });

  it('refreshes once for concurrent requests on two instances that share a store', async () => {
    const idp = new RotatingIdp();
    const storage = await memoryStore();
    const a = instanceOf(storage, githubOf(idp));
    const b = instanceOf(storage, githubOf(idp));
    await a.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) => (index % 2 ? a : b).request().refresh('github')),
    );

    expect(idp.calls).toBe(1);
    expect(idp.seen).toEqual(['rt-0']);
    expect(results.map(accessTokenOf)).toEqual(Array(6).fill('at-1'));
    expect(await keptIn(b.vault)).toBe('rt-1');
  });

  it('never replaces a newer credential the vault keeps with a refresh that ends later', async () => {
    const storage = await memoryStore();
    const issued: string[] = [];
    const slowThenFast = (latencies: number[]): CredentialProviderConfig<OAuth> => ({
      ...githubOf(new RotatingIdp()),
      refresh: async ({ existingCredential }) => {
        const latency = latencies.shift() ?? 0;
        await sleep(latency);
        const refreshToken = `rt-after-${latency}ms`;
        issued.push(refreshToken);
        return oauth(`at-from-${existingCredential?.refreshToken}`, refreshToken);
      },
    });
    const a = instanceOf(withoutAtomicLock(storage), slowThenFast([150]));
    const b = instanceOf(withoutAtomicLock(storage), slowThenFast([10]));
    await a.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');

    const [late, early] = await Promise.all([a.request().refresh('github'), b.request().refresh('github')]);

    expect(issued).toEqual(['rt-after-10ms', 'rt-after-150ms']);
    expect(await keptIn(a.vault)).toBe('rt-after-10ms');
    expect((late?.credential as OAuth).refreshToken).toBe('rt-after-10ms');
    expect((early?.credential as OAuth).refreshToken).toBe('rt-after-10ms');
  });

  it('stops waiting for a refresh lock whose holder stopped once the lock TTL ends', async () => {
    const idp = new RotatingIdp(0);
    const storage = await memoryStore();
    const stopped = instanceOf(storage, githubOf(idp), 1_000);
    const live = instanceOf(storage, githubOf(idp), 1_000);
    await live.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');
    expect(await stopped.vault.lockRefresh(SESSION, 'github', 'user', 'alice')).toEqual(HELD);

    const started = Date.now();
    const refreshed = await live.request().refresh('github');

    expect(accessTokenOf(refreshed)).toBe('at-1');
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('stops joining a refresh on this instance that never ends once the lock TTL ends, and keeps the one after it', async () => {
    const answers: Array<(credential: OAuth | null) => void> = [];
    const pending: CredentialProviderConfig<OAuth> = {
      ...githubOf(new RotatingIdp()),
      refresh: () => new Promise<OAuth | null>((resolve) => answers.push(resolve)),
    };
    const one = instanceOf(await memoryStore(), pending, 1_000);
    await one.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');

    const locks = jest.spyOn(one.vault, 'lockRefresh');
    const hung = one.request().refresh('github');
    await waitFor(() => answers.length === 1);
    const joinedBeforeTheDeadline = one.request().refresh('github');
    await sleep(1_100);
    const replacement = one.request().refresh('github');
    await waitFor(() => answers.length === 2);
    answers[0](null);
    await hung;
    const joined = one.request().refresh('github');
    answers[1](oauth('at-2', 'rt-2'));
    await joined;

    expect(
      await Promise.all([joinedBeforeTheDeadline, replacement, joined].map(async (r) => accessTokenOf(await r))),
    ).toEqual(['at-2', 'at-2', 'at-2']);
    expect(answers).toHaveLength(2);
    // Two refreshes took the lock: the hung one and its replacement. On a busy machine another call can try once
    // more while the replacement holds it, and gets null, so count the locks taken rather than the attempts
    const taken = (await Promise.all(locks.mock.results.map((result) => result.value))).filter(Boolean);
    expect(taken).toHaveLength(2);
    expect(await keptIn(one.vault)).toBe('rt-2');
  });

  it('keeps the refreshed tokens when the refresh function changes the credential it was given in place', async () => {
    const inPlace: CredentialProviderConfig<OAuth> = {
      ...githubOf(new RotatingIdp()),
      refresh: async ({ existingCredential }) => {
        const next = Number(existingCredential.refreshToken?.slice(3)) + 1;
        Object.assign(existingCredential, { accessToken: `at-${next}`, refreshToken: `rt-${next}` });
        return existingCredential;
      },
    };
    const one = instanceOf(await memoryStore(), inPlace);
    await one.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');

    const first = await one.request().refresh('github');
    const second = await one.request().refresh('github');

    expect([accessTokenOf(first), accessTokenOf(second)]).toEqual(['at-1', 'at-2']);
    expect(await keptIn(one.vault)).toBe('rt-2');
  });

  it('keeps no refreshed credential in the request after a revoke of the same request that ends before refresh() does', async () => {
    const idp = new RotatingIdp(0);
    const one = instanceOf(await memoryStore(), githubOf(idp));
    await one.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');
    const request = one.request();
    const takeLock = one.vault.lockRefresh.bind(one.vault);
    jest.spyOn(one.vault, 'lockRefresh').mockImplementation(async (...args) => {
      const lock = await takeLock(...args);
      return lock && { release: async () => (await lock.release(), await request.revoke('github')) };
    });

    expect(await request.refresh('github')).toBeNull();
    expect(idp.seen).toEqual(['rt-0']);
    expect(await request.get('github')).toBeNull();
    expect(await keptIn(one.vault)).toBeUndefined();
  });

  it('answers and keeps in the request the newer credential another instance refreshed to right after this refresh', async () => {
    const idp = new RotatingIdp(0);
    const storage = await memoryStore();
    const one = instanceOf(storage, githubOf(idp));
    const other = instanceOf(storage, githubOf(idp));
    await one.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');
    const request = one.request();
    const takeLock = one.vault.lockRefresh.bind(one.vault);
    jest.spyOn(one.vault, 'lockRefresh').mockImplementation(async (...args) => {
      const lock = await takeLock(...args);
      return (
        lock && {
          release: async () => {
            await lock.release();
            await other.request().refresh('github');
          },
        }
      );
    });

    const refreshed = await request.refresh('github');

    expect(idp.seen).toEqual(['rt-0', 'rt-1']);
    expect(accessTokenOf(refreshed)).toBe('at-2');
    expect(accessTokenOf(await request.get('github'))).toBe('at-2');
  });

  it('takes the refreshed credential out of the vault again when a revoke emptied its slot just before the write', async () => {
    const idp = new RotatingIdp(0);
    const storage = await memoryStore();
    const one = instanceOf(storage, githubOf(idp));
    const other = instanceOf(storage, githubOf(idp));
    await one.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');
    const store = one.vault.storeRefreshedCredential.bind(one.vault);
    jest.spyOn(one.vault, 'storeRefreshedCredential').mockImplementation(async (...args) => {
      await other.request().revoke('github');
      return store(...args);
    });

    expect(await one.request().refresh('github')).toBeNull();
    expect(idp.seen).toEqual(['rt-0']);
    expect(await keptIn(one.vault)).toBeUndefined();
  });

  it('neither refreshes nor keeps anything after a revoke that lands while the refresh waits for the lock', async () => {
    const idp = new RotatingIdp(0);
    const storage = await memoryStore();
    const holder = instanceOf(storage, githubOf(idp), 1_000);
    const live = instanceOf(storage, githubOf(idp), 1_000);
    await live.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');
    expect(await holder.vault.lockRefresh(SESSION, 'github', 'user', 'alice')).toEqual(HELD);

    const request = live.request();
    expect(accessTokenOf(await request.get('github'))).toBe('at-0');
    const locks = jest.spyOn(live.vault, 'lockRefresh');
    const waiting = request.refresh('github');
    await waitFor(() => locks.mock.calls.length > 0);
    await holder.request().revoke('github');

    expect(await waiting).toBeNull();
    expect(idp.seen).toEqual([]);
    expect(await keptIn(live.vault)).toBeUndefined();
    expect(await request.get('github')).toBeNull();
  });

  it('still refreshes on a store without compare-and-set', async () => {
    const idp = new RotatingIdp();
    const one = instanceOf(withoutCompareAndSet(await memoryStore()), githubOf(idp));
    await one.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');

    const first = await one.request().refresh('github');
    const second = await one.request().refresh('github');

    expect([accessTokenOf(first), accessTokenOf(second)]).toEqual(['at-1', 'at-2']);
    expect(await keptIn(one.vault)).toBe('rt-2');
  });

  it('still refreshes once per instance on a store without an atomic set-if-absent, and says so in a debug log', async () => {
    const idp = new RotatingIdp();
    const one = instanceOf(withoutAtomicLock(await memoryStore()), githubOf(idp));
    await one.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');

    const results = await Promise.all(Array.from({ length: 4 }, () => one.request().refresh('github')));

    expect(idp.calls).toBe(1);
    expect(results.map(accessTokenOf)).toEqual(Array(4).fill('at-1'));
    expect(one.debug).toHaveBeenCalledWith(expect.stringContaining('one at a time on this instance only'));
  });

  it('takes the credential to refresh from the vault, not from an older copy the request read before', async () => {
    const idp = new RotatingIdp();
    const storage = await memoryStore();
    const a = instanceOf(storage, githubOf(idp));
    const b = instanceOf(storage, githubOf(idp));
    await a.vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');
    const request = a.request();
    await request.get('github');

    await b.request().refresh('github');
    const refreshed = await request.refresh('github');

    expect(idp.seen).toEqual(['rt-0', 'rt-1']);
    expect(accessTokenOf(refreshed)).toBe('at-2');
  });
});

describe('AuthProvidersAccessor.get()', () => {
  /** A provider whose factory answers `at-1`, `at-2`, ... once `loads` of them run at the same time. */
  function loadedTogether(loads: number): CredentialProviderConfig<OAuth> {
    let started = 0;
    return {
      name: 'github',
      scope: 'user',
      loading: 'lazy',
      factory: async () => {
        const own = ++started;
        await waitFor(() => started >= loads);
        return oauth(`at-${own}`, `rt-${own}`);
      },
    };
  }

  it('gives two requests that load a credential at the same time the one that was kept first', async () => {
    const storage = await memoryStore();
    const provider = loadedTogether(2);
    const [one, other] = [instanceOf(storage, provider), instanceOf(storage, provider)];

    const [first, second] = await Promise.all([one.request().get('github'), other.request().get('github')]);
    const later = await one.request().get('github');

    expect({
      loaded: first !== null,
      sameForBoth: accessTokenOf(first) === accessTokenOf(second),
      sameLater: accessTokenOf(first) === accessTokenOf(later),
    }).toEqual({ loaded: true, sameForBoth: true, sameLater: true });
  });

  it('keeps the credential of a forced load in place of the one the vault had', async () => {
    const one = instanceOf(await memoryStore(), loadedTogether(1));
    await one.request().get('github');

    const forced = await one.request().get('github', { forceRefresh: true });

    expect(accessTokenOf(forced)).toBe('at-2');
    expect(await keptIn(one.vault)).toBe('rt-2');
  });

  it('keeps nothing of a loaded credential that has already expired', async () => {
    const storage = await memoryStore();
    const expired = { ...oauth('at-1', 'rt-1'), expiresAt: Date.now() - 1_000 };
    const one = instanceOf(storage, { ...loadedTogether(1), factory: async () => expired });

    await one.request().get('github');

    expect(await storage.keys('*')).toEqual([]);
  });
});

describe('AuthProvidersVault.storeRefreshedCredential()', () => {
  const stillRt0 = (kept: { type: string } | null) => kept === null || (kept as OAuth).refreshToken === 'rt-0';

  it('stores only the first of two refreshes that both found the credential they refreshed still kept', async () => {
    const storage = await memoryStore();
    const vault = new AuthProvidersVault(writesAfterTwoReads(storage), { pepper: 'refresh-spec' });
    await new AuthProvidersVault(storage, { pepper: 'refresh-spec' }).storeCredential(
      SESSION,
      'github',
      oauth('at-0', 'rt-0'),
      'user',
      'alice',
    );

    const [first, second] = await Promise.all([
      vault.storeRefreshedCredential(SESSION, 'github', oauth('at-a', 'rt-a'), 'user', 'alice', undefined, stillRt0),
      vault.storeRefreshedCredential(SESSION, 'github', oauth('at-b', 'rt-b'), 'user', 'alice', undefined, stillRt0),
    ]);

    expect(first).toBeUndefined();
    expect((second as OAuth | null)?.refreshToken).toBe('rt-a');
    expect(await keptIn(vault)).toBe('rt-a');
  });

  it('puts its TTL on no credential another writer kept right after the swap', async () => {
    const storage = await memoryStore();
    let key = '';
    const vault = new AuthProvidersVault(
      afterFirst(storage, 'setIfEquals', () => storage.set(key, 'kept by another writer')),
      { pepper: 'refresh-spec' },
    );
    await vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');
    [key] = await storage.keys('*:github');

    await vault.storeRefreshedCredential(
      SESSION,
      'github',
      oauth('at-a', 'rt-a'),
      'user',
      'alice',
      undefined,
      stillRt0,
    );

    expect({ value: await storage.get(key), ttl: await storage.ttl(key) }).toEqual({
      value: 'kept by another writer',
      ttl: -1,
    });
  });

  it('deletes nothing another writer kept when the refreshed credential has already expired', async () => {
    const storage = await memoryStore();
    const other = new AuthProvidersVault(storage, { pepper: 'refresh-spec' });
    const vault = new AuthProvidersVault(
      afterFirst(storage, 'get', () =>
        other.storeCredential(SESSION, 'github', oauth('at-x', 'rt-x'), 'user', 'alice'),
      ),
      { pepper: 'refresh-spec' },
    );
    await other.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');

    const answer = await vault.storeRefreshedCredential(
      SESSION,
      'github',
      { ...oauth('at-a', 'rt-a'), expiresAt: Date.now() - 1_000 },
      'user',
      'alice',
      undefined,
      stillRt0,
    );

    expect((answer as OAuth | null)?.refreshToken).toBe('rt-x');
    expect(await keptIn(other)).toBe('rt-x');
  });

  it('takes a credential it put into an empty slot out again when a revoke landed meanwhile', async () => {
    const storage = await memoryStore();
    const vault = new AuthProvidersVault(storage, { pepper: 'refresh-spec' });

    const answer = await vault.storeRefreshedCredential(
      SESSION,
      'github',
      oauth('at-a', 'rt-a'),
      'user',
      'alice',
      undefined,
      () => true,
      async () => false,
    );

    expect(answer).toBeNull();
    expect(await storage.keys('*:github')).toEqual([]);
  });

  it('takes it out again on a store without compare-and-set too', async () => {
    const storage = await memoryStore();
    const vault = new AuthProvidersVault(withoutCompareAndSet(storage), { pepper: 'refresh-spec' });

    const answer = await vault.storeRefreshedCredential(
      SESSION,
      'github',
      oauth('at-a', 'rt-a'),
      'user',
      'alice',
      undefined,
      () => true,
      async () => false,
    );

    expect(answer).toBeNull();
    expect(await storage.keys('*:github')).toEqual([]);
  });

  it('leaves the record a change stored meanwhile, of the same credential too, on a store without compare-and-set', async () => {
    const storage = await memoryStore();
    const vault = new AuthProvidersVault(withoutCompareAndSet(storage), { pepper: 'refresh-spec' });

    const answer = await vault.storeRefreshedCredential(
      SESSION,
      'github',
      oauth('at-a', 'rt-a'),
      'user',
      'alice',
      undefined,
      () => true,
      async () => {
        await vault.storeCredential(SESSION, 'github', oauth('at-a', 'rt-a'), 'user', 'alice', 60_000);
        return false;
      },
    );

    expect(answer).toMatchObject({ accessToken: 'at-a' });
    expect(await keptIn(vault)).toBe('rt-a');
  });

  it('keeps the TTL of the credential it stores', async () => {
    const storage = await memoryStore();
    const vault = new AuthProvidersVault(storage, { pepper: 'refresh-spec' });
    await vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');
    const [key] = await storage.keys('*:github');

    await vault.storeRefreshedCredential(
      SESSION,
      'github',
      { ...oauth('at-a', 'rt-a'), expiresAt: Date.now() + 7_200_000 },
      'user',
      'alice',
      undefined,
      stillRt0,
    );

    expect(await keptIn(vault)).toBe('rt-a');
    expect(await storage.ttl(key)).toBeGreaterThan(7_100);
    expect(await storage.ttl(key)).toBeLessThanOrEqual(7_200);
  });
});

describe('AuthProvidersVault.lockRefresh()', () => {
  it('is held by one refresh at a time, per caller and provider, until released', async () => {
    const storage = await memoryStore();
    const a = new AuthProvidersVault(storage);
    const b = new AuthProvidersVault(storage);

    const held = await a.lockRefresh(SESSION, 'github', 'user', 'alice');
    expect(held).toEqual(HELD);
    expect(await b.lockRefresh(SESSION, 'github', 'user', 'alice')).toBeNull();
    expect(await b.lockRefresh(SESSION, 'github', 'user', 'bob')).toEqual(HELD);
    expect(await b.lockRefresh(SESSION, 'jira', 'user', 'alice')).toEqual(HELD);
    await held?.release();

    expect(await b.lockRefresh(SESSION, 'github', 'user', 'alice')).toEqual(HELD);
  });

  it('takes no store lock for a credential that is not kept, and none is listed with the credentials', async () => {
    const storage = await memoryStore();
    const vault = new AuthProvidersVault(storage);
    await vault.storeCredential(SESSION, 'github', oauth('at-0', 'rt-0'), 'user', 'alice');

    expect(await vault.lockRefresh('unidentified:x', 'github', 'session')).toBeUndefined();
    expect(await vault.lockRefresh(SESSION, 'github', 'user')).toBeUndefined();
    await vault.lockRefresh(SESSION, 'github', 'user', 'alice');

    expect(await vault.getAllCredentials(SESSION, 'user', 'alice')).toHaveLength(1);
    expect(await vault.revokeAllCredentials(SESSION, 'alice', {})).toEqual(['github']);
  });
});

/** The store as one that cannot set a key only when absent atomically (no compare-and-expire to confirm it). */
function withoutAtomicLock(storage: MemoryStorageAdapter): StorageAdapter {
  return new Proxy(storage, {
    get: (target, property, receiver) =>
      property === 'expireIfEquals' ? undefined : Reflect.get(target, property, receiver),
  }) as StorageAdapter;
}

/** The store as one without compare-and-set: no `setIfEquals`, and no `set` only when absent. */
function withoutCompareAndSet(storage: MemoryStorageAdapter): StorageAdapter {
  return new Proxy(storage, {
    get: (target, property, receiver) => {
      if (property === 'setIfEquals') return undefined;
      if (property !== 'set') return Reflect.get(target, property, receiver);
      return (key: string, value: string, options?: { ifNotExists?: boolean }) => {
        if (options?.ifNotExists) throw new StorageNotSupportedError('conditional set', 'test');
        return target.set(key, value, options);
      };
    },
  }) as StorageAdapter;
}

/** The store, holding every write of a credential until two reads of it happened, as two refreshes that both checked. */
function writesAfterTwoReads(storage: MemoryStorageAdapter): StorageAdapter {
  let reads = 0;
  let bothRead = () => undefined as void;
  const read = new Promise<void>((resolve) => (bothRead = resolve));
  const isCredential = (key: unknown) => String(key).endsWith(':github');
  return new Proxy(storage, {
    get: (target, property, receiver) => {
      if (property === 'get') {
        return async (key: string) => {
          const value = await target.get(key);
          if (isCredential(key) && ++reads === 2) bothRead();
          return value;
        };
      }
      if (property === 'set' || property === 'setIfEquals') {
        return async (key: string, ...rest: unknown[]) => {
          if (isCredential(key)) await read;
          return (target[property] as (...args: unknown[]) => unknown).call(target, key, ...rest);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  }) as StorageAdapter;
}

/** The store, running `then` once right after the first call of `method` on a credential key. */
function afterFirst(
  storage: MemoryStorageAdapter,
  method: 'get' | 'setIfEquals',
  then: () => Promise<unknown>,
): StorageAdapter {
  let done = false;
  return new Proxy(storage, {
    get: (target, property, receiver) => {
      if (property !== method) return Reflect.get(target, property, receiver);
      return async (key: string, ...rest: unknown[]) => {
        const result = await (target[method] as (...args: unknown[]) => unknown).call(target, key, ...rest);
        if (!done && key.endsWith(':github')) {
          done = true;
          await then();
        }
        return result;
      };
    },
  }) as StorageAdapter;
}
