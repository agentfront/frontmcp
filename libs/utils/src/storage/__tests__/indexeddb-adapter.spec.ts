/**
 * IndexedDBStorageAdapter encrypts values at rest with an encryptionKey, and says it writes clear text without one,
 * so KeyPersistence's requireEncryptedStorage refuses it like a plain LocalStorageAdapter (#1691).
 */
import { IDBFactory } from 'fake-indexeddb';

import { randomBytes } from '../../crypto';
import { KeyPersistence, PlaintextKeyStorageError } from '../../crypto/key-persistence/key-persistence';
import { IndexedDBStorageAdapter } from '../adapters/indexeddb';

/** Every entry in the adapter's object store, as stored. */
function storedEntries(): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('frontmcp', 1);
    open.onsuccess = () => {
      const database = open.result;
      const request = database.transaction('kv', 'readonly').objectStore('kv').getAll();
      request.onsuccess = () => {
        database.close();
        resolve(request.result as Array<Record<string, unknown>>);
      };
      request.onerror = () => reject(request.error);
    };
    open.onerror = () => reject(open.error);
  });
}

async function connected(options?: ConstructorParameters<typeof IndexedDBStorageAdapter>[0]) {
  const adapter = new IndexedDBStorageAdapter(options);
  await adapter.connect();
  return adapter;
}

describe('IndexedDBStorageAdapter at rest', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'indexedDB', { value: new IDBFactory(), writable: true, configurable: true });
  });

  afterAll(() => {
    Reflect.deleteProperty(globalThis, 'indexedDB');
  });

  it('stores clear text without an encryptionKey, and says so', async () => {
    const adapter = await connected();
    await adapter.set('greeting', 'hello');

    expect(adapter.writesPlaintext).toBe(true);
    expect(await storedEntries()).toEqual([{ k: 'frontmcp:greeting', v: 'hello' }]);
    await adapter.disconnect();
  });

  it.each([
    ['32 key bytes', () => randomBytes(32)],
    [
      'a non-extractable WebCrypto key',
      () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
    ],
  ])('encrypts values with %s, and reads them back', async (_name, makeKey) => {
    const adapter = await connected({ encryptionKey: await makeKey() });
    await adapter.set('secret', 'top secret value', { ttlSeconds: 60 });

    expect(adapter.writesPlaintext).toBe(false);
    const [entry] = await storedEntries();
    expect(entry).toMatchObject({ k: 'frontmcp:secret', v: '', _enc: { alg: 'A256GCM' } });
    expect(JSON.stringify(entry)).not.toContain('top secret');
    expect(await adapter.get('secret')).toBe('top secret value');
    expect(await adapter.ttl('secret')).toBeGreaterThan(0);
    await adapter.disconnect();
  });

  it('reads a record stored without encryption as missing once it has a key, and deletes it', async () => {
    const plain = await connected();
    await plain.set('planted', 'clear');
    await plain.disconnect();

    const adapter = await connected({ encryptionKey: randomBytes(32) });
    expect(await adapter.get('planted')).toBeNull();
    expect(await adapter.delete('planted')).toBe(true);
    expect(await storedEntries()).toEqual([]);
    await adapter.disconnect();
  });

  it('reads an encrypted record as missing without its key, or under another storage key with bindRecordKey', async () => {
    const encryptionKey = randomBytes(32);
    const adapter = await connected({ encryptionKey, bindRecordKey: true });
    await adapter.set('a', 'value of a');
    const [entry] = await storedEntries();

    const copied = await connected({ prefix: 'other:', encryptionKey, bindRecordKey: true });
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('frontmcp', 1);
      open.onsuccess = () => {
        const put = open.result
          .transaction('kv', 'readwrite')
          .objectStore('kv')
          .put({ ...entry, k: 'other:a' });
        put.onsuccess = () => {
          open.result.close();
          resolve();
        };
        put.onerror = () => reject(put.error);
      };
    });

    expect(await copied.get('a')).toBeNull();
    expect(await (await connected({ encryptionKey: randomBytes(32) })).get('a')).toBeNull();
    expect(await (await connected()).get('a')).toBeNull();
    expect(await adapter.get('a')).toBe('value of a');
  });

  it('refuses a key that is not 32 bytes', () => {
    expect(() => new IndexedDBStorageAdapter({ encryptionKey: randomBytes(16) })).toThrow(/exactly 32 bytes/);
  });

  it('is refused by requireEncryptedStorage without an encryptionKey, and accepted with one', async () => {
    const plain = await connected();
    expect(() => new KeyPersistence({ storage: plain, requireEncryptedStorage: true })).toThrow(
      PlaintextKeyStorageError,
    );

    const encrypted = await connected({ encryptionKey: randomBytes(32) });
    expect(() => new KeyPersistence({ storage: encrypted, requireEncryptedStorage: true })).not.toThrow();
  });
});
