/**
 * The single flight's store calls (#1628): it reads the store again once it holds the lock, and no store call keeps a
 * waiting call past `waitMs`.
 */
import { SingleFlight } from '../cache.single-flight';
import type { CacheStoreInterface } from '../cache.types';

const never = <T>() => new Promise<T>(() => undefined);

function storeWith(overrides: Partial<CacheStoreInterface>): CacheStoreInterface {
  return {
    setValue: jest.fn(),
    getValue: jest.fn(async () => undefined),
    delete: jest.fn(),
    exists: jest.fn(async () => true),
    close: jest.fn(),
    acquireLock: jest.fn(async () => 'token'),
    releaseLock: jest.fn(async () => undefined),
    ...overrides,
  } as CacheStoreInterface;
}

describe('SingleFlight on a store that takes locks', () => {
  it('answers with the entry another instance stored just before this call took the lock, and gives the lock back', async () => {
    const store = storeWith({ getValue: jest.fn(async () => ({ execution: 1 })) as never });

    await expect(new SingleFlight(1000).join(store, 'k', {})).resolves.toEqual({ execution: 1 });
    expect(store.releaseLock).toHaveBeenCalledWith('lock:k', 'token');
  });

  it('leads when the entry is still missing once it holds the lock', async () => {
    const store = storeWith({});

    await expect(new SingleFlight(1000).join(store, 'k', {})).resolves.toBeUndefined();
    expect(store.releaseLock).not.toHaveBeenCalled();
  });

  it('stops waiting for a lock the store does not answer within waitMs, and gives back one granted later', async () => {
    let grant!: (token: string) => void;
    const store = storeWith({ acquireLock: jest.fn(() => new Promise<string>((settle) => (grant = settle))) });

    await expect(new SingleFlight(20).join(store, 'k', {})).resolves.toBeUndefined();
    grant('late-token');
    await new Promise((settle) => setTimeout(settle, 0));

    expect(store.releaseLock).toHaveBeenCalledWith('lock:k', 'late-token');
  });

  it('ignores a lock request that fails after the wait is over', async () => {
    let fail!: (error: Error) => void;
    const store = storeWith({ acquireLock: jest.fn(() => new Promise<string>((_, reject) => (fail = reject))) });

    await expect(new SingleFlight(20).join(store, 'k', {})).resolves.toBeUndefined();
    fail(new Error('connection reset'));
    await new Promise((settle) => setTimeout(settle, 0));

    expect(store.releaseLock).not.toHaveBeenCalled();
  });

  it('stops reading the store for another instance’s entry when a read does not answer within waitMs', async () => {
    const store = storeWith({ acquireLock: jest.fn(async () => undefined), getValue: jest.fn(() => never()) as never });
    const started = Date.now();

    await expect(new SingleFlight(120).join(store, 'k', {})).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('stops waiting when the store does not say whether the lock is still held', async () => {
    const store = storeWith({ acquireLock: jest.fn(async () => undefined), exists: jest.fn(() => never()) });

    await expect(new SingleFlight(120).join(store, 'k', {})).resolves.toBeUndefined();
  });

  it('gives the lock back when the read after taking it fails', async () => {
    const store = storeWith({ getValue: jest.fn(async () => Promise.reject(new Error('read failed'))) as never });

    await expect(new SingleFlight(1000).join(store, 'k', {})).rejects.toThrow('read failed');
    expect(store.releaseLock).toHaveBeenCalledWith('lock:k', 'token');
  });

  it('answers with a stored entry without waiting for the lock to be given back', async () => {
    const store = storeWith({
      getValue: jest.fn(async () => ({ execution: 1 })) as never,
      releaseLock: jest.fn(() => never<void>()),
    });

    await expect(Promise.race([new SingleFlight(1000).join(store, 'k', {}), stalled(200)])).resolves.toEqual({
      execution: 1,
    });
  });

  it('ignores a lock it fails to give back, which expires after waitMs', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const store = storeWith({
        getValue: jest.fn(async () => ({ execution: 1 })) as never,
        releaseLock: jest.fn(async () => Promise.reject(new Error('release failed'))),
      });

      await expect(new SingleFlight(1000).join(store, 'k', {})).resolves.toEqual({ execution: 1 });
      await new Promise((settle) => setImmediate(settle));

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('ends a flight without waiting for the lock to be given back', async () => {
    const store = storeWith({ releaseLock: jest.fn(() => never<void>()) });
    const singleFlight = new SingleFlight(1000);
    const call = {};
    await singleFlight.join(store, 'k', call);

    await expect(Promise.race([singleFlight.finish(store, call, { ok: true }), stalled(200)])).resolves.not.toBe(
      'stalled',
    );
    expect(store.releaseLock).toHaveBeenCalledWith('lock:k', 'token');
  });

  it('waits no longer than waitMs for another instance when waitMs is shorter than a poll', async () => {
    const store = storeWith({ acquireLock: jest.fn(async () => undefined) });
    const started = Date.now();

    await expect(new SingleFlight(10).join(store, 'k', {})).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(40);
  });
});

/** Settles with 'stalled' after `ms`, to race against work that must not wait on a store. */
function stalled(ms: number): Promise<string> {
  return new Promise((settle) => setTimeout(() => settle('stalled'), ms));
}
