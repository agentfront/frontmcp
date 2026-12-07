/**
 * `CacheStorageProvider` connects to its store on first use: a connection that fails is tried again on the next call,
 * and `close()` while a connection is still pending waits for it, whatever its outcome.
 */
import { createStorage, type RootStorage } from '@frontmcp/utils';

import CacheStorageProvider from '../providers/cache-storage.provider';

jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  createStorage: jest.fn(),
}));

const { createStorage: realCreateStorage } = jest.requireActual<typeof import('@frontmcp/utils')>('@frontmcp/utils');
const createStorageMock = createStorage as jest.MockedFunction<typeof createStorage>;

afterEach(() => createStorageMock.mockReset());

describe('CacheStorageProvider connection', () => {
  it('connects again on the next call after a connection that failed', async () => {
    createStorageMock
      .mockRejectedValueOnce(new Error('store unreachable'))
      .mockImplementation(() => realCreateStorage({ type: 'memory' }));
    const store = new CacheStorageProvider({ storage: { type: 'redis' } as never });

    await expect(store.getValue('tool:k')).rejects.toThrow('store unreachable');
    await store.setValue('tool:k', 'value');

    expect(await store.getValue('tool:k')).toBe('value');
    expect(createStorageMock).toHaveBeenCalledTimes(2);
    await store.close();
  });

  it('closes while a connection that then fails is still pending', async () => {
    let fail: (error: Error) => void = () => undefined;
    createStorageMock.mockReturnValueOnce(
      new Promise<RootStorage>((_resolve, reject) => {
        fail = reject;
      }),
    );
    const store = new CacheStorageProvider({ storage: { type: 'redis' } as never });

    const pending = store.getValue('tool:k');
    const closing = store.close();
    fail(new Error('store unreachable'));

    await expect(closing).resolves.toBeUndefined();
    await expect(pending).rejects.toThrow('store unreachable');
  });
});
