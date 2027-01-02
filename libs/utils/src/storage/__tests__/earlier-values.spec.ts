/** `earlierValues`: what `EncryptedTypedStorage` does with records that a version before 2.0.0 wrote. */
import { base64urlEncode, encryptAesGcm, randomBytes } from '../../crypto';
import { MemoryStorageAdapter } from '../adapters/memory';
import { DEFAULT_EARLIER_VALUES, EarlierValuesPolicy } from '../earlier-values';
import { EncryptedTypedStorage } from '../encrypted-typed-storage';
import type { EncryptedTypedStorageOptions } from '../encrypted-typed-storage.types';
import { StorageNotSupportedError } from '../errors';

describe('records of an earlier version', () => {
  const key = randomBytes(32);
  let backend: MemoryStorageAdapter;
  let logger: { warn: jest.Mock };

  const storageWith = (options: Partial<EncryptedTypedStorageOptions<string>>) =>
    new EncryptedTypedStorage<string>(backend, { keys: [{ kid: 'k1', key }], logger, ...options });

  const earlier = (value: string): string => {
    const iv = randomBytes(12);
    const { ciphertext, tag } = encryptAesGcm(key, new TextEncoder().encode(JSON.stringify(value)), iv);
    const [ivText, tagText, data] = [iv, tag, ciphertext].map((bytes) => base64urlEncode(bytes));
    return JSON.stringify({ alg: 'A256GCM', kid: 'k1', iv: ivText, tag: tagText, data });
  };

  beforeEach(async () => {
    backend = new MemoryStorageAdapter();
    await backend.connect();
    logger = { warn: jest.fn() };
    await backend.set('a', earlier('kept'), { ttlSeconds: 600 });
  });

  afterEach(() => backend.disconnect());

  it('are refused by default', async () => {
    expect(DEFAULT_EARLIER_VALUES).toBe('refuse');
    expect(await storageWith({}).get('a')).toBeNull();
  });

  it("read as missing with 'refuse', and the log says so once", async () => {
    const storage = storageWith({ earlierValues: 'refuse' });
    expect(await storage.get('a')).toBeNull();
    expect(await storage.mget(['a'])).toEqual([null]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("set earlierValues: 'rewrite'"));
  });

  it("throw with 'refuse' and throwOnError, naming the option and the key", async () => {
    const storage = storageWith({ earlierValues: 'refuse', throwOnError: true });
    await expect(storage.get('a')).rejects.toThrow(/written by an earlier version.*earlierValues: 'rewrite'.*"a"/);
  });

  it("are stored again bound to their key with 'rewrite', for the time they have left", async () => {
    expect(await storageWith({ earlierValues: 'rewrite' }).get('a')).toBe('kept');
    expect(JSON.parse((await backend.get('a')) as string)).toMatchObject({ v: 2 });
    expect(await backend.ttl('a')).toBeGreaterThan(500);
    expect(await storageWith({ earlierValues: 'refuse' }).get('a')).toBe('kept');
  });

  it("are counted with 'rewrite': the log has the first, the tenth and the hundredth", async () => {
    const keys = Array.from({ length: 100 }, (_unused, index) => `k${index}`);
    for (const name of keys) await backend.set(name, earlier('kept'));
    const storage = storageWith({ earlierValues: 'rewrite' });
    for (const name of keys) await storage.get(name);
    const counts = logger.warn.mock.calls.map(([line]) => /rewrote (\d+)/.exec(line as string)?.[1]);
    expect(counts).toEqual(['1', '10', '100']);
  });

  it('are rewritten on a storage without compare-and-set, unless they changed', async () => {
    jest.spyOn(backend, 'setIfEquals').mockRejectedValue(new StorageNotSupportedError('setIfEquals', 'this storage'));
    const storage = storageWith({ earlierValues: 'rewrite' });
    expect(await storage.get('a')).toBe('kept');
    expect(JSON.parse((await backend.get('a')) as string)).toMatchObject({ v: 2 });

    const raw = earlier('first');
    await backend.set('b', earlier('second'));
    jest.spyOn(backend, 'get').mockResolvedValueOnce(raw);
    expect(await storage.get('b')).toBe('first');
    expect(await storage.get('b')).toBe('second');
  });

  it('are still read, and the log says why they were not rewritten, when the write fails', async () => {
    jest.spyOn(backend, 'setIfEquals').mockRejectedValue(new Error('read only'));
    expect(await storageWith({ earlierValues: 'rewrite' }).get('a')).toBe('kept');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('not rewritten: read only'));
  });

  it('say whether the storage took them: one that changed meanwhile is no failure', async () => {
    const policy = new EarlierValuesPolicy('Store', 'earlierValues', 'rewrite', logger);
    await backend.set('b', 'stored');
    expect(await policy.rewrite(backend, 'b', 'stored', 'bound')).toBe(true);
    expect(await policy.rewrite(backend, 'b', 'stored', 'bound')).toBe(true);
    jest.spyOn(backend, 'setIfEquals').mockRejectedValue(new Error('read only'));
    expect(await policy.rewrite(backend, 'b', 'bound', 'again')).toBe(false);
  });
});
