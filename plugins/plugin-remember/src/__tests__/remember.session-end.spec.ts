import 'reflect-metadata';

import RememberMemoryProvider from '../providers/remember-memory.provider';
import RememberPlugin from '../remember.plugin';
import { eraseSessionMemory, RememberSessionEnd } from '../remember.session-end';
import { RememberSessionEndToken } from '../remember.symbols';

const PREFIX = 'remember:';

async function storeWith(keys: string[]): Promise<RememberMemoryProvider> {
  const store = new RememberMemoryProvider();
  for (const key of keys) await store.setValue(key, 'value');
  return store;
}

describe('eraseSessionMemory', () => {
  let store: RememberMemoryProvider;

  afterEach(async () => {
    await store?.close();
  });

  it("deletes the session's session-scoped and tool-scoped memory", async () => {
    store = await storeWith([
      'remember:v2:session:sess-1:theme',
      'remember:v2:session:sess-1:draft',
      'remember:v2:tool:my-tool:sess-1:cursor',
      'remember:v2:tool:other-tool:sess-1:cursor',
    ]);

    const erased = await eraseSessionMemory(store, PREFIX, 'sess-1');

    expect(erased).toBe(4);
    expect(await store.keys('remember:*')).toEqual([]);
  });

  it("keeps other sessions', user and global memory", async () => {
    const kept = [
      'remember:v2:session:sess-2:theme',
      'remember:v2:session:sess-10:theme',
      'remember:v2:tool:my-tool:sess-2:cursor',
      'remember:v2:user:alice:theme',
      'remember:global:banner',
    ];
    store = await storeWith(['remember:v2:session:sess-1:theme', ...kept]);

    await eraseSessionMemory(store, PREFIX, 'sess-1');

    expect((await store.keys('remember:*')).sort()).toEqual([...kept].sort());
  });

  it('keeps a memory key of another session that contains the ended session id', async () => {
    store = await storeWith(['remember:v2:tool:my-tool:sess-2:x:sess-1:y', 'remember:v2:session:sess-2:sess-1:']);

    const erased = await eraseSessionMemory(store, PREFIX, 'sess-1');

    expect(erased).toBe(0);
    expect(await store.keys('remember:*')).toHaveLength(2);
  });

  it('matches a session id with glob characters literally', async () => {
    store = await storeWith(['remember:v2:session:a*b:theme', 'remember:v2:session:aXb:theme']);

    await eraseSessionMemory(store, PREFIX, 'a*b');

    expect(await store.keys('remember:*')).toEqual(['remember:v2:session:aXb:theme']);
  });

  it('uses the configured key prefix and the encoded session id', async () => {
    store = await storeWith([
      'app1:v2:session:id%3Awith%3Acolons:theme',
      'remember:v2:session:id%3Awith%3Acolons:theme',
    ]);

    await eraseSessionMemory(store, 'app1:', 'id:with:colons');

    expect(await store.keys('*')).toEqual(['remember:v2:session:id%3Awith%3Acolons:theme']);
  });
});

describe('RememberSessionEnd', () => {
  function scopeWithListeners() {
    const listeners = new Set<(sessionId: string) => void | Promise<void>>();
    return {
      listeners,
      scope: {
        notifications: {
          onSessionEnd: jest.fn((listener: (sessionId: string) => void | Promise<void>) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          }),
        },
      },
    };
  }

  it('erases the memory of each session that ends once ready, and stops on shutdown', async () => {
    const store = await storeWith(['remember:v2:session:sess-1:theme', 'remember:v2:session:sess-2:theme']);
    const { listeners, scope } = scopeWithListeners();
    const sessionEnd = new RememberSessionEnd(store, PREFIX, scope as never);

    sessionEnd.onReady();
    sessionEnd.onReady();
    expect(scope.notifications.onSessionEnd).toHaveBeenCalledTimes(1);
    await Promise.all([...listeners].map((listener) => listener('sess-1')));
    expect(await store.keys('remember:*')).toEqual(['remember:v2:session:sess-2:theme']);

    sessionEnd.onShutdown();
    expect(listeners.size).toBe(0);
    await store.close();
  });

  it('logs a store failure instead of throwing', async () => {
    const warn = jest.fn();
    const store = { keys: jest.fn().mockRejectedValue(new Error('store down')) };
    const sessionEnd = new RememberSessionEnd(store as never, PREFIX, scopeWithListeners().scope as never, {
      warn,
      verbose: jest.fn(),
    });

    await expect(sessionEnd.erase('sess-1')).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('store down'));
  });

  it('is one of the providers RememberPlugin.init() adds', () => {
    const providers = RememberPlugin.dynamicProviders({ type: 'memory' }) as Array<{ provide: unknown }>;

    expect(providers.some((provider) => provider.provide === RememberSessionEndToken)).toBe(true);
  });
});
