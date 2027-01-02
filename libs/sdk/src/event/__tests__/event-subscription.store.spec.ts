import { createMemoryStorage, type NamespacedStorage } from '@frontmcp/utils';

import { EventSubscriptionStoreError } from '../../errors';
import { StorageEventSubscriptionStore, type EventSubscriptionRecord } from '../subscription/event-subscription.store';

const STORE_SECRET = 'store-secret-for-specs';
const HOUR_MS = 3_600_000;

async function connectedStorage(): Promise<NamespacedStorage> {
  const storage = createMemoryStorage({ prefix: 'spec:events:' });
  await storage.connect();
  return storage;
}

function subscription(overrides: Partial<EventSubscriptionRecord> = {}): EventSubscriptionRecord {
  const now = Date.now();
  return {
    id: 'sub_0001',
    principalKey: 'principal:https://auth.example.com#ada.lovelace',
    subscriber: { sub: 'ada.lovelace', roles: ['admin'], permissions: [], scopes: [], claims: {} },
    eventName: 'order.created',
    arguments: { status: 'paid' },
    argumentsKey: '{"status":"paid"}',
    delivery: {
      mode: 'webhook',
      url: 'https://hooks.example.com/mcp',
      secret: 'whsec_c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0',
    },
    dialect: 'sep-3415',
    createdAt: now,
    updatedAt: now,
    expiresAt: now + HOUR_MS,
    verifiedAt: now,
    lastAuthorizedAt: now,
    active: true,
    status: {},
    ...overrides,
  };
}

describe.each([
  ['plain', undefined],
  ['encrypted', STORE_SECRET],
])('StorageEventSubscriptionStore (%s)', (_label, secret) => {
  let storage: NamespacedStorage;
  let store: StorageEventSubscriptionStore;

  beforeEach(async () => {
    storage = await connectedStorage();
    store = new StorageEventSubscriptionStore({ storage, secret });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await store.close();
  });

  it('returns what it stored, by id', async () => {
    const record = subscription();
    await store.upsert(record);

    await expect(store.get(record.id)).resolves.toEqual(record);
    await expect(store.get('sub_missing')).resolves.toBeUndefined();
  });

  it('replaces the subscription stored under the same id', async () => {
    await store.upsert(subscription());
    await store.upsert(subscription({ active: false }));

    await expect(store.get('sub_0001')).resolves.toMatchObject({ active: false });
    await expect(store.listByEvent('order.created')).resolves.toHaveLength(1);
  });

  it('lists the subscriptions of one event only', async () => {
    await store.upsert(subscription({ id: 'sub_0001' }));
    await store.upsert(subscription({ id: 'sub_0002' }));
    await store.upsert(subscription({ id: 'sub_0003', eventName: 'order.shipped' }));

    const listed = await store.listByEvent('order.created');

    expect(listed.map((record) => record.id).sort()).toEqual(['sub_0001', 'sub_0002']);
    await expect(store.listByEvent('order.refunded')).resolves.toEqual([]);
  });

  it('counts the subscriptions of one owner only', async () => {
    await store.upsert(subscription({ id: 'sub_0001' }));
    await store.upsert(subscription({ id: 'sub_0002' }));
    await store.upsert(subscription({ id: 'sub_0003', principalKey: 'principal:bob' }));

    await expect(store.countByPrincipal('principal:https://auth.example.com#ada.lovelace')).resolves.toBe(2);
    await expect(store.countByPrincipal('principal:bob')).resolves.toBe(1);
    await expect(store.countByPrincipal('principal:eve')).resolves.toBe(0);
  });

  it('removes a subscription once, with its index entries', async () => {
    const record = subscription();
    await store.upsert(record);

    await expect(store.delete(record.id)).resolves.toEqual(record);
    await expect(store.delete(record.id)).resolves.toBeUndefined();
    await expect(store.get(record.id)).resolves.toBeUndefined();
    await expect(store.listByEvent(record.eventName)).resolves.toEqual([]);
    await expect(store.countByPrincipal(record.principalKey)).resolves.toBe(0);
  });

  it('updates a subscription from a patch and from a function of the stored one', async () => {
    await store.upsert(subscription());

    await store.update('sub_0001', { active: false });
    const updated = await store.update('sub_0001', (current) => ({
      status: { ...current.status, lastError: 'timeout', failedSince: 1000 },
    }));

    expect(updated).toMatchObject({ active: false, status: { lastError: 'timeout', failedSince: 1000 } });
    await expect(store.get('sub_0001')).resolves.toEqual(updated);
  });

  it('updates nothing for a subscription that is gone', async () => {
    await expect(store.update('sub_missing', { active: false })).resolves.toBeUndefined();
  });

  describe('given the revision of a snapshot', () => {
    it('removes the subscription while it is still that snapshot, with what changed in place since', async () => {
      const snapshot = subscription();
      await store.upsert(snapshot);
      await store.update(snapshot.id, { lastAuthorizedAt: snapshot.lastAuthorizedAt + 1 });

      await expect(store.delete(snapshot.id, snapshot)).resolves.toMatchObject({ id: snapshot.id });
      await expect(store.get(snapshot.id)).resolves.toBeUndefined();
    });

    it('leaves alone a refresh or a new subscription stored under the same id since', async () => {
      const snapshot = subscription();
      await store.upsert(snapshot);
      const refreshed = subscription({ updatedAt: snapshot.updatedAt + 1 });
      await store.upsert(refreshed);

      await expect(store.delete(snapshot.id, snapshot)).resolves.toBeUndefined();
      await expect(store.get(snapshot.id)).resolves.toEqual(refreshed);

      const successor = subscription({ createdAt: snapshot.createdAt + 2, updatedAt: snapshot.updatedAt + 2 });
      await store.upsert(successor);
      await expect(store.delete(snapshot.id, refreshed)).resolves.toBeUndefined();
      await expect(store.get(snapshot.id)).resolves.toEqual(successor);
    });

    it('tells apart two refreshes stored in the same millisecond by their revision', async () => {
      const snapshot = subscription({ revision: 'rev-1' });
      await store.upsert(snapshot);
      const refreshed = { ...snapshot, delivery: { ...snapshot.delivery, url: 'https://hooks.example.com/new' } };
      await store.upsert({ ...refreshed, revision: 'rev-2' });

      await expect(store.update(snapshot.id, { active: false }, snapshot)).resolves.toBeUndefined();
      await expect(store.delete(snapshot.id, snapshot)).resolves.toBeUndefined();
      await expect(store.get(snapshot.id)).resolves.toMatchObject({ revision: 'rev-2', active: true });
    });

    it('stores a new subscription only while none is live under its id', async () => {
      const first = subscription({ revision: 'rev-1' });
      await expect(store.upsert(first, null)).resolves.toBe(true);

      await expect(store.upsert(subscription({ revision: 'rev-2' }), null)).resolves.toBe(false);
      await expect(store.get(first.id)).resolves.toEqual(first);

      const now = Date.now();
      await store.upsert(subscription({ id: 'sub_0002', expiresAt: now - 1 }));
      await expect(store.upsert(subscription({ id: 'sub_0002', revision: 'rev-3' }), null)).resolves.toBe(true);
      await expect(store.get('sub_0002')).resolves.toMatchObject({ revision: 'rev-3' });
    });

    it('stores one only while it and the others of its owner take maxBytesPerPrincipal at most', async () => {
      const numbered = (index: number, cursor: string) =>
        subscription({ id: `sub_000${index}`, requested: { cursor, maxAgeMs: undefined, ttlMs: undefined } });
      const long = 'c'.repeat(1_000);
      const put = (record: EventSubscriptionRecord, replacing?: EventSubscriptionRecord) =>
        store.upsert(record, undefined, 10, replacing, 2_800);

      const first = numbered(1, long);
      await expect(put(first)).resolves.toBe(true);
      await expect(put(numbered(2, long))).resolves.toBe(true);
      await expect(put(numbered(3, long))).resolves.toBe('too-large');
      await expect(store.get('sub_0003')).resolves.toBeUndefined();

      // Its own earlier revision, and the one it takes the place of, are not counted beside it
      await expect(put(numbered(2, `${long}2`))).resolves.toBe(true);
      await expect(put(numbered(3, long), first)).resolves.toBe(true);
      const ofAnother = { ...numbered(4, long), principalKey: 'another' };
      await expect(put(ofAnother)).resolves.toBe(true);
    });

    it('replaces a subscription only while it is still that snapshot', async () => {
      const snapshot = subscription({ revision: 'rev-1' });
      await store.upsert(snapshot);
      await store.update(snapshot.id, { lastAuthorizedAt: snapshot.lastAuthorizedAt + 1 });
      const refreshed = subscription({ revision: 'rev-2' });

      await expect(store.upsert(refreshed, snapshot)).resolves.toBe(true);
      await expect(store.upsert(subscription({ revision: 'rev-3' }), snapshot)).resolves.toBe(false);
      await expect(store.get(snapshot.id)).resolves.toEqual(refreshed);

      await store.delete(snapshot.id);
      await expect(store.upsert(subscription({ revision: 'rev-4' }), refreshed)).resolves.toBe(false);
      await expect(store.get(snapshot.id)).resolves.toBeUndefined();
    });

    it('updates the subscription only while it is still that snapshot', async () => {
      const snapshot = subscription();
      await store.upsert(snapshot);
      await expect(store.update(snapshot.id, { active: false }, snapshot)).resolves.toMatchObject({ active: false });

      const successor = subscription({ createdAt: snapshot.createdAt + 1, updatedAt: snapshot.updatedAt + 1 });
      await store.upsert(successor);
      await expect(store.update(snapshot.id, { active: false }, snapshot)).resolves.toBeUndefined();
      await expect(store.get(snapshot.id)).resolves.toEqual(successor);
    });
  });

  it('keeps a subscription without expiry out of the expired ones', async () => {
    await store.upsert(subscription({ expiresAt: null }));
    await store.update('sub_0001', { active: false });

    await expect(store.listExpired(Date.now() + 10 * HOUR_MS)).resolves.toEqual([]);
    await expect(store.get('sub_0001')).resolves.toMatchObject({ expiresAt: null, active: false });
  });

  describe('once the lifetime is over', () => {
    const expiredAt = Date.now() - 1000;

    beforeEach(async () => {
      await store.upsert(subscription({ id: 'sub_old', expiresAt: expiredAt }));
      await store.upsert(subscription({ id: 'sub_live' }));
    });

    it('leaves the subscription out of every read', async () => {
      await expect(store.get('sub_old')).resolves.toBeUndefined();
      await expect(store.update('sub_old', { active: false })).resolves.toBeUndefined();
      expect((await store.listByEvent('order.created')).map((record) => record.id)).toEqual(['sub_live']);
      await expect(store.countByPrincipal('principal:https://auth.example.com#ada.lovelace')).resolves.toBe(1);
    });

    it('lists it as expired until it is removed', async () => {
      const expired = await store.listExpired(Date.now());

      expect(expired.map((record) => record.id)).toEqual(['sub_old']);
      await expect(store.listExpired(expiredAt - 1)).resolves.toEqual([]);
    });

    it('counts one that was refreshed once, so that the next one has its place among so many', async () => {
      await store.upsert(subscription({ id: 'sub_old', expiresAt: expiredAt + 100 }));
      await store.upsert(subscription({ id: 'sub_older', expiresAt: expiredAt + 200 }));

      const expired = await store.listExpired(Date.now(), 2);

      expect(expired.map((record) => record.id)).toEqual(['sub_old', 'sub_older']);
    });

    it('lists the one first that expired first, also when another had an earlier end before its refresh', async () => {
      await store.upsert(subscription({ id: 'sub_refreshed', expiresAt: expiredAt - 300 }));
      await store.upsert(subscription({ id: 'sub_refreshed', expiresAt: expiredAt + 300 }));

      const expired = await store.listExpired(Date.now(), 1);

      expect(expired.map((record) => record.id)).toEqual(['sub_old']);
    });

    it('still finds one at its end whose refresh was cut off before it wrote when that is', async () => {
      const refreshedTo = Date.now() + HOUR_MS;
      const { set } = storage;
      const cutOff = jest.spyOn(storage, 'set').mockImplementation(async (key, ...rest) => {
        if (key === `x:${refreshedTo}:sub_old`) throw new Error('the isolate stopped');
        return set.call(storage, key, ...rest);
      });
      await expect(store.upsert(subscription({ id: 'sub_old', expiresAt: refreshedTo }))).rejects.toThrow('stopped');
      cutOff.mockRestore();

      await expect(store.listExpired(Date.now())).resolves.toEqual([]);
      const expired = await store.listExpired(refreshedTo);

      expect(expired.map((record) => record.id)).toContain('sub_old');
    });

    it('removes it as expired once, and never a live one', async () => {
      const now = Date.now();

      await expect(store.deleteExpired('sub_live', now)).resolves.toBeUndefined();
      await expect(store.deleteExpired('sub_old', now)).resolves.toMatchObject({ id: 'sub_old' });
      await expect(store.deleteExpired('sub_old', now)).resolves.toBeUndefined();
      await expect(store.listExpired(now)).resolves.toEqual([]);
    });

    it('forgets the expiry of a subscription that was refreshed', async () => {
      await store.upsert(subscription({ id: 'sub_old', expiresAt: Date.now() + HOUR_MS }));
      const written = jest.spyOn(storage, 'set');

      await expect(store.listExpired(Date.now())).resolves.toEqual([]);
      await expect(store.get('sub_old')).resolves.toMatchObject({ id: 'sub_old' });
      expect(written).not.toHaveBeenCalled();
    });
  });

  describe('with the number an owner may hold', () => {
    it("answers 'full' for one more than that, and stores it once another ended", async () => {
      await expect(store.upsert(subscription(), null, 1)).resolves.toBe(true);
      const next = subscription({ id: 'sub_0002' });

      await expect(store.upsert(next, null, 1)).resolves.toBe('full');
      await expect(store.upsert({ ...next, principalKey: 'principal:other' }, null, 1)).resolves.toBe(true);
      await store.delete('sub_0001');
      await expect(store.upsert(subscription({ id: 'sub_0003' }), null, 1)).resolves.toBe(true);
    });

    it('leaves out the one that is replaced while it is stored, so that two that replace it get one place', async () => {
      const [kept, replaced] = ['sub_0001', 'sub_0002'].map((id) => subscription({ id }));
      await store.upsert(kept);
      await store.upsert(replaced);
      const next = (id: string) => store.upsert(subscription({ id }), null, 2, replaced);

      await expect(next('sub_0003')).resolves.toBe(true);
      await expect(next('sub_0004')).resolves.toBe('full');
      await store.delete('sub_0002');
      await expect(next('sub_0004')).resolves.toBe('full');
      await store.delete('sub_0003');
      await expect(next('sub_0004')).resolves.toBe(true);
    });

    it('counts the one that is replaced once it is another revision', async () => {
      const replaced = subscription({ id: 'sub_0002' });
      await store.upsert({ ...replaced, revision: 'rev-refreshed' });

      await expect(store.upsert(subscription({ id: 'sub_0003' }), null, 1, replaced)).resolves.toBe('full');
    });

    it('gives up when the turn of the owner never comes', async () => {
      jest.useFakeTimers();
      jest.spyOn(storage, 'expireIfEquals').mockResolvedValue(false);
      const refused = expect(store.upsert(subscription(), null, 1)).rejects.toThrow(EventSubscriptionStoreError);

      await jest.advanceTimersByTimeAsync(11_000);

      await refused;
    });
  });

  describe('against writers that keep changing a record', () => {
    it('applies an update on top of the change another writer made first', async () => {
      await store.upsert(subscription());
      const setIfEquals = storage.setIfEquals.bind(storage);
      const racedOnce = jest.spyOn(storage, 'setIfEquals').mockImplementationOnce(async (key, expected, value) => {
        await store.upsert(subscription({ verifiedAt: 42 }));
        return setIfEquals(key, expected, value);
      });

      const updated = await store.update('sub_0001', { active: false });

      expect(racedOnce).toHaveBeenCalledTimes(2);
      expect(updated).toMatchObject({ active: false, verifiedAt: 42 });
    });

    it('gives up on an update that never wins', async () => {
      await store.upsert(subscription());
      jest.spyOn(storage, 'setIfEquals').mockResolvedValue(false);

      await expect(store.update('sub_0001', { active: false })).rejects.toThrow(EventSubscriptionStoreError);
    });

    it('gives up on a removal that never wins', async () => {
      await store.upsert(subscription());
      jest.spyOn(storage, 'deleteIfEquals').mockResolvedValue(false);

      await expect(store.delete('sub_0001')).rejects.toThrow('kept changing while it was removed');
    });
  });

  it('ignores a stored value it cannot read, or one stored under another id', async () => {
    await store.upsert(subscription({ id: 'sub_0001' }));
    const stored = await storage.get('s:sub_0001');
    await storage.set('s:sub_0002', stored as string);
    await storage.set('s:sub_0003', 'not a record');

    await expect(store.get('sub_0002')).resolves.toBeUndefined();
    await expect(store.get('sub_0003')).resolves.toBeUndefined();
  });
});

describe('StorageEventSubscriptionStore at rest', () => {
  it('stores no secret, callback or owner in the clear when it has a secret', async () => {
    const storage = await connectedStorage();
    const store = new StorageEventSubscriptionStore({ storage, secret: STORE_SECRET });
    const record = subscription();
    await store.upsert(record);

    const keys = await storage.keys('*');
    const values = await storage.mget(keys);
    const everything = [...keys, ...values].join('\n');

    expect(everything).not.toContain(record.delivery.secret);
    expect(everything).not.toContain('hooks.example.com');
    expect(everything).not.toContain('ada.lovelace');
    expect(everything).not.toContain('order.created');
    await store.close();
  });

  it('cannot read a record with another secret, and stores a new subscription over it', async () => {
    const storage = await connectedStorage();
    await new StorageEventSubscriptionStore({ storage, secret: STORE_SECRET }).upsert(subscription());

    const other = new StorageEventSubscriptionStore({ storage, secret: 'another-secret' });

    await expect(other.get('sub_0001')).resolves.toBeUndefined();
    await expect(other.upsert(subscription({ revision: 'rev-new' }), null)).resolves.toBe(true);
    await expect(other.get('sub_0001')).resolves.toMatchObject({ revision: 'rev-new' });
    await other.close();
  });
});
