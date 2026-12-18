/**
 * E2E: an add that stops between its id claim and its issuer write, on Redis token storage (#2035). The claim keeps
 * the id for the grace period, then a later add of the id releases it and takes the id; a removed entry's id and an
 * add that waited past the grace never lose their claim that way. Needs Docker for the testcontainers Redis, and is
 * skipped with SKIP_REDIS_TESTS=1.
 */
import { WagRegistry, wagRegistryMacKey, type WagRegistryActor } from '@frontmcp/auth';
import { createStorage, type StorageAdapter } from '@frontmcp/utils';

import {
  shouldSkipDistributedTests,
  startRedisContainer,
  type RedisContainerInfo,
} from '../../../../libs/testing/src/containers/redis-container';

const describeWithRedis = shouldSkipDistributedTests() ? describe.skip : describe;

const ONE_HOUR = 60 * 60_000;
const CLAIMED_AT = Date.parse('2026-12-18T00:00:00.000Z');
const MAC_KEY = wagRegistryMacKey(new TextEncoder().encode('wag-registry-interrupted-add-secret-0123456789'));
const ENTRY = { id: 'stopped-add', issuer: 'https://stopped.wip.example.test', discovery: true };
const admin: WagRegistryActor = { sub: 'root', kind: 'person', registryAdmin: true, confirm: async () => true };

function registryOn(store: StorageAdapter, now: number, warnings: string[] = []): WagRegistry {
  return new WagRegistry({
    store,
    macKey: MAC_KEY,
    options: { admins: { roles: { any: ['registry-admin'] } } },
    staticEntries: [],
    maxAccessTokenTtlSeconds: 3600,
    audit: () => undefined,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: (message: string) => warnings.push(message),
      error: () => undefined,
    },
    now: () => now,
    production: false,
  });
}

/** `store` with every write after the id claim failing, as a process that stops between the claim and the write. */
function stoppingAfterTheClaim(store: StorageAdapter): StorageAdapter {
  const stopped = () => Promise.reject(new Error('the process stopped'));
  return new Proxy(store, {
    get(target, property) {
      if (property === 'setIfAbsent') {
        return (key: string, value: string) =>
          key.startsWith('wag-registry:id:') ? target.setIfAbsent?.(key, value) : stopped();
      }
      if (property === 'setIfEquals' || property === 'deleteIfEquals' || property === 'set') return stopped;
      const member: unknown = Reflect.get(target, property, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
}

/** `store` with every id claim write after the issuer write failing, as a process that stops right after it. */
function stoppingAfterTheIssuerWrite(store: StorageAdapter): StorageAdapter {
  let issuerWritten = false;
  return new Proxy(store, {
    get(target, property) {
      if (property === 'set' || property === 'setIfAbsent' || property === 'setIfEquals') {
        return async (key: string, ...rest: unknown[]) => {
          if (key.startsWith('wag-registry:id:') && issuerWritten) throw new Error('the process stopped');
          const write = Reflect.get(target, property, target) as (...args: unknown[]) => Promise<unknown>;
          const written = await write.call(target, key, ...rest);
          if (key.startsWith('wag-registry:iss:') && written !== false) issuerWritten = true;
          return written;
        };
      }
      const member: unknown = Reflect.get(target, property, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
}

describeWithRedis('WAG registry id claim of an interrupted add on Redis', () => {
  let redis: RedisContainerInfo | undefined;
  let store: StorageAdapter | undefined;

  beforeAll(async () => {
    redis = await startRedisContainer();
    store = await createStorage({
      type: 'redis',
      redis: { url: redis.url, keyPrefix: 'interrupted:' },
      fallback: 'error',
    });
  }, 120000);

  afterAll(async () => {
    await store?.disconnect();
    await redis?.stop();
  });

  it('keeps the id for the grace period, then a later add releases the claim and takes the id', async () => {
    if (!store) throw new Error('no store');
    await expect(registryOn(stoppingAfterTheClaim(store), CLAIMED_AT).add(admin, ENTRY)).rejects.toThrow(
      'the process stopped',
    );

    await expect(registryOn(store, CLAIMED_AT + ONE_HOUR - 1).add(admin, ENTRY)).rejects.toThrow(
      "registry entry id 'stopped-add' is taken",
    );

    const warnings: string[] = [];
    const later = registryOn(store, CLAIMED_AT + ONE_HOUR, warnings);
    await expect(later.add(admin, ENTRY)).resolves.toMatchObject({ entry: { id: 'stopped-add', status: 'active' } });
    expect(warnings).toContain("Released the id claim of 'stopped-add' that an interrupted add left without an entry");
    expect((await later.list(admin, { limit: 10 })).entries.map((entry) => entry.id)).toEqual(['stopped-add']);
  });

  it('never lets a later add take the id of an entry whose removal stopped before its tombstone', async () => {
    if (!store) throw new Error('no store');
    const entry = { ...ENTRY, id: 'stopped-removal', issuer: 'https://stopped-removal.wip.example.test' };
    await expect(registryOn(stoppingAfterTheIssuerWrite(store), CLAIMED_AT).add(admin, entry)).resolves.toMatchObject({
      entry: { id: 'stopped-removal' },
    });
    await expect(
      registryOn(stoppingAfterTheIssuerWrite(store), CLAIMED_AT + 2 * ONE_HOUR).remove(admin, 'stopped-removal'),
    ).rejects.toThrow('the process stopped');

    const later = registryOn(store, CLAIMED_AT + 24 * ONE_HOUR);
    await expect(later.add(admin, { ...entry, issuer: 'https://later-removal.wip.example.test' })).rejects.toThrow(
      "registry entry id 'stopped-removal' is taken",
    );
  });

  it('refuses an add that waited past the grace for its confirmation while a later add took its id', async () => {
    if (!store) throw new Error('no store');
    const entry = { ...ENTRY, id: 'slow-add', issuer: 'https://slow-add.wip.example.test' };
    let asked!: () => void;
    let answer!: (confirmed: boolean) => void;
    const confirmAsked = new Promise<void>((resolve) => (asked = resolve));
    const slowAdmin: WagRegistryActor = {
      ...admin,
      confirm: async () => {
        asked();
        return new Promise<boolean>((resolve) => (answer = resolve));
      },
    };
    const stalled = registryOn(store, CLAIMED_AT).add(slowAdmin, entry);
    await confirmAsked;

    const later = registryOn(store, CLAIMED_AT + ONE_HOUR);
    await later.add(admin, { ...entry, issuer: 'https://later-add.wip.example.test' });
    answer(true);

    await expect(stalled).rejects.toThrow("registry entry id 'slow-add' is taken");
    expect(await later.get(admin, 'slow-add')).toMatchObject({ issuer: 'https://later-add.wip.example.test' });
  });
});
