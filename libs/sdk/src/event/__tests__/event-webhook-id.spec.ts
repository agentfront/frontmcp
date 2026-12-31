/** The `webhook-id` of an event on every store the events have: random, and found again when the event is queued again. */
import * as os from 'node:os';
import * as path from 'node:path';

import { mkdtemp, RedisStorageAdapter, rm, setWorkerBindings, type StorageAdapter } from '@frontmcp/utils';

import { createTestWorkerBindings } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import { eventWebhookIdOf, WEBHOOK_ID_KEPT_SECONDS, type EventWebhookIdOptions } from '../delivery/event-webhook-id';
import { createEventSubscriptionStore } from '../subscription/event-subscription-store.factory';

type IdStorage = EventWebhookIdOptions['storage'];

const secret = 'a-secret-for-specs';
const subscription = { id: 'sub_0001', createdAt: 1 };
const HOUR_MS = 3_600_000;

/** What `setIfAbsent` and `get` need of a Redis server: `SET key value EX seconds NX`, and `GET`. */
function redisOnKeys(keys: Map<string, { value: string; expiresAt: number }>): StorageAdapter {
  const live = (key: string) => {
    const kept = keys.get(key);
    return kept && kept.expiresAt > Date.now() ? kept : undefined;
  };
  const client = {
    ping: async () => 'PONG',
    get: async (key: string) => live(key)?.value ?? null,
    set: async (key: string, value: string, _ex: 'EX', seconds: number, _nx: 'NX') => {
      if (live(key)) return null;
      keys.set(key, { value, expiresAt: Date.now() + seconds * 1000 });
      return 'OK';
    },
  };
  return new RedisStorageAdapter({ client: client as never });
}

describe.each(['memory', 'sqlite', 'redis', 'cloudflare-d1', 'cloudflare-durable-object'])(
  'the webhook-id of an event with the %s store',
  (type) => {
    let directory: string;
    /** The storage of two instances of the server; in memory they are one process. */
    let instances: IdStorage[];
    const closers: Array<() => Promise<void>> = [];

    async function openInstance(redisKeys: Parameters<typeof redisOnKeys>[0]): Promise<IdStorage> {
      if (type === 'redis') {
        const adapter = redisOnKeys(redisKeys);
        await adapter.connect();
        return adapter as unknown as IdStorage;
      }
      const isWorkerStore = type === 'cloudflare-d1' || type === 'cloudflare-durable-object';
      const { store, storage } = await createEventSubscriptionStore({
        secret,
        ...(isWorkerStore && { type }),
        ...(type === 'sqlite' && { sqlite: { path: path.join(directory, 'events.sqlite') } }),
      });
      closers.push(() => store.close());
      return storage;
    }

    beforeEach(async () => {
      directory = await mkdtemp(path.join(os.tmpdir(), 'webhook-id-'));
      setWorkerBindings(createTestWorkerBindings());
      const redisKeys = new Map();
      const first = await openInstance(redisKeys);
      instances = [first, type === 'memory' ? first : await openInstance(redisKeys)];
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      for (const close of closers.splice(0)) await close();
      setWorkerBindings({});
      await rm(directory, { recursive: true, force: true });
    });

    const idOf = (eventId: string, overrides: Partial<EventWebhookIdOptions> = {}) =>
      eventWebhookIdOf({ storage: instances[0], subscription, eventId, ...overrides });

    it('is the same when the event is queued again, by either instance', async () => {
      const first = await idOf('evt_1');

      expect(first).toMatch(/^msg_[A-Za-z0-9_-]{24}$/);
      expect(await idOf('evt_1')).toBe(first);
      expect(await idOf('evt_1', { storage: instances[1] })).toBe(first);
    });

    it('is one id when both instances queue the event at once', async () => {
      const ids = await Promise.all(
        Array.from({ length: 10 }, (_, index) => idOf('evt_1', { storage: instances[index % 2] })),
      );

      expect(new Set(ids).size).toBe(1);
    });

    it('is another one for another event, another subscription, and one stored anew under the same id', async () => {
      const ids = await Promise.all([
        idOf('evt_1'),
        idOf('evt_2'),
        idOf('evt_1', { subscription: { ...subscription, id: 'sub_0002' } }),
        idOf('evt_1', { subscription: { ...subscription, createdAt: 2 } }),
      ]);

      expect(new Set(ids).size).toBe(4);
    });

    it('says nothing of the event: another store gives the same event another id', async () => {
      const other = new Map();
      const elsewhere = redisOnKeys(other);
      await elsewhere.connect();

      expect(await idOf('evt_1')).not.toBe(await idOf('evt_1', { storage: elsewhere as unknown as IdStorage }));
    });

    it('is header-safe whatever the event is called', async () => {
      const eventId = 'order "1"\r\nx-injected: ü';
      const first = await idOf(eventId);

      expect(first).toMatch(/^msg_[A-Za-z0-9_-]{24}$/);
      expect(await idOf(eventId)).toBe(first);
    });

    it('is forgotten after an hour, or after a longer retry window: the event then gets a new one', async () => {
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      const short = await idOf('evt_1');
      const long = await idOf('evt_2', { retryWindowMs: 2 * HOUR_MS });

      clock.mockReturnValue(now + HOUR_MS - 1000);
      expect(await idOf('evt_1')).toBe(short);
      clock.mockReturnValue(now + HOUR_MS + 1000);
      expect(await idOf('evt_1')).not.toBe(short);
      expect(await idOf('evt_2', { retryWindowMs: 2 * HOUR_MS })).toBe(long);
    });
  },
);

describe('the webhook-id of an event', () => {
  it('is new each time, and not stored, for an event whose id the server made', async () => {
    const storage = { get: jest.fn(), setIfAbsent: jest.fn() };

    const ids = [
      await eventWebhookIdOf({ storage, subscription, eventId: undefined }),
      await eventWebhookIdOf({ storage, subscription, eventId: undefined }),
    ];

    expect(new Set(ids).size).toBe(2);
    expect(storage.setIfAbsent).not.toHaveBeenCalled();
  });

  it('is not made up when the store fails, so the event is not sent under an id nobody finds again', async () => {
    const storage = { get: jest.fn(), setIfAbsent: jest.fn().mockRejectedValue(new Error('the store is down')) };

    await expect(eventWebhookIdOf({ storage, subscription, eventId: 'evt_1' })).rejects.toThrow('the store is down');
  });

  it('is the new one when the stored one expires before it is read', async () => {
    const storage = { get: jest.fn().mockResolvedValue(null), setIfAbsent: jest.fn().mockResolvedValue(false) };

    const id = await eventWebhookIdOf({ storage, subscription, eventId: 'evt_1' });

    expect(id).toBe(storage.setIfAbsent.mock.calls[0][1]);
    expect(storage.setIfAbsent.mock.calls[0][2]).toEqual({ ttlSeconds: WEBHOOK_ID_KEPT_SECONDS });
  });
});
