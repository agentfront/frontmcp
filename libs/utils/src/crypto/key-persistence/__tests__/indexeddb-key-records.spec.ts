/**
 * With `requireEncryptedStorage` or `encryptionKey`, createKeyPersistence encrypts its IndexedDB key records at rest, with a caller key or a non-extractable key kept in
 * IndexedDB, and moves the clear-text records written without encryption: encrypted once, then deleted (#1691).
 */

import { MemoryIndexedDB } from '../../../storage/__tests__/memory-indexeddb';
import { IndexedDBStorageAdapter } from '../../../storage/adapters/indexeddb';
import { randomBytes } from '../../index';
import { createKeyPersistence } from '../factory';
import { KeyPersistence, PlaintextKeyStorageError } from '../key-persistence';
import { IndexedDBKeyMigrationError, IndexedDBKeyRequiredError, UnreadableKeyRecordError } from '../local-storage-key';
import type { SecretKeyData } from '../types';

let browserLike = false;

jest.mock('../../runtime', () => {
  const runtime = jest.requireActual('../../runtime');
  return {
    ...runtime,
    isNode: () => !browserLike && runtime.isNode(),
    isBrowser: () => browserLike || runtime.isBrowser(),
  };
});

const RECORD_PREFIX = 'frontmcp:keys-v2:';
const PLAIN_RECORD_PREFIX = 'frontmcp:keys:';

function request<T>(open: () => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const pending = open();
    pending.onsuccess = () => resolve(pending.result);
    pending.onerror = () => reject(pending.error);
  });
}

async function withStore<T>(
  databaseName: string,
  storeName: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await request(() => {
    const open = indexedDB.open(databaseName, 1);
    open.onupgradeneeded = () =>
      open.result.createObjectStore(storeName, storeName === 'kv' ? { keyPath: 'k' } : undefined);
    return open;
  });
  try {
    return await request(() => run(database.transaction(storeName, mode).objectStore(storeName)));
  } finally {
    database.close();
  }
}

function storedRecords(): Promise<Array<{ k: string; v: string; _enc?: unknown }>> {
  return withStore('frontmcp', 'kv', 'readonly', (store) => store.getAll());
}

function keptKeys(): Promise<unknown[]> {
  return withStore('frontmcp-key-persistence', 'local-storage-keys', 'readonly', (store) => store.getAll());
}

/** A record without encryption: the key data as clear JSON. */
function plainRecordOf(secret: SecretKeyData) {
  return withStore('frontmcp', 'kv', 'readwrite', (store) =>
    store.put({ k: `${PLAIN_RECORD_PREFIX}${secret.kid}`, v: JSON.stringify(secret, null, 2) }),
  );
}

async function newSecret(kid: string): Promise<SecretKeyData> {
  return (await createKeyPersistence({ type: 'memory' })).getOrCreateSecret(kid);
}

describe('createKeyPersistence with IndexedDB', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'indexedDB', {
      value: new MemoryIndexedDB(),
      writable: true,
      configurable: true,
    });
  });

  afterAll(() => {
    Reflect.deleteProperty(globalThis, 'indexedDB');
  });

  it('keeps clear-text records without either option, and warns once, naming the option', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const keys = await createKeyPersistence({ type: 'indexeddb' });
    const secret = await keys.getOrCreateSecret('session');
    await keys.getOrCreateSecret('other');

    expect((await storedRecords()).map((record) => record.k)).toContain(`${PLAIN_RECORD_PREFIX}session`);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('requireEncryptedStorage: true');
    warn.mockRestore();
    const encrypted = await createKeyPersistence({ type: 'indexeddb', requireEncryptedStorage: true });
    expect(await encrypted.getSecret('session')).toEqual(secret);
  });

  it('refuses an IndexedDBStorageAdapter without an encryptionKey where storage must be encrypted', () => {
    const storage = new IndexedDBStorageAdapter();
    expect(() => new KeyPersistence({ storage, requireEncryptedStorage: true })).toThrow(PlaintextKeyStorageError);
  });

  it('encrypts records with a non-extractable key kept in IndexedDB, so none reads as JSON', async () => {
    const keys = await createKeyPersistence({ type: 'indexeddb', requireEncryptedStorage: true });
    const secret = await keys.getOrCreateSecret('session');

    const records = await storedRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ k: `${RECORD_PREFIX}session`, v: '', _enc: { alg: 'A256GCM' } });
    expect(JSON.stringify(records)).not.toContain(secret.secret);
    expect(() => JSON.parse(records[0].v)).toThrow();
    const [keptKey] = (await keptKeys()) as CryptoKey[];
    expect(keptKey).toBeInstanceOf(CryptoKey);
    expect(keptKey.extractable).toBe(false);

    const reopened = await createKeyPersistence({
      type: 'indexeddb',
      requireEncryptedStorage: true,
      enableCache: false,
    });
    expect(await reopened.getSecret('session')).toEqual(secret);
  });

  it("encrypts with an encryptionKey it is given, keeping no key in IndexedDB, and 'auto' in a browser does too", async () => {
    const encryptionKey = randomBytes(32);
    browserLike = true;
    try {
      const keys = await createKeyPersistence({ type: 'auto', encryptionKey });
      const secret = await keys.getOrCreateSecret('session');

      expect((await storedRecords())[0]).toMatchObject({ k: `${RECORD_PREFIX}session`, _enc: { alg: 'A256GCM' } });
      expect(await keptKeys()).toEqual([]);
      const reopened = await createKeyPersistence({ type: 'indexeddb', encryptionKey, enableCache: false });
      expect(await reopened.getSecret('session')).toEqual(secret);
    } finally {
      browserLike = false;
    }
  });

  it('encrypts the clear-text records written without encryption, and deletes them', async () => {
    const secret = await newSecret('session');
    await plainRecordOf(secret);

    const keys = await createKeyPersistence({ type: 'indexeddb', requireEncryptedStorage: true, enableCache: false });

    expect(await keys.getSecret('session')).toEqual(secret);
    const records = await storedRecords();
    expect(records.map((record) => record.k)).toEqual([`${RECORD_PREFIX}session`]);
    expect(JSON.stringify(records)).not.toContain(secret.secret);
  });

  it('keeps the encrypted record over a clear-text one another tab wrote later, and deletes that one', async () => {
    const secret = await (
      await createKeyPersistence({ type: 'indexeddb', requireEncryptedStorage: true })
    ).getOrCreateSecret('session');
    await plainRecordOf(await newSecret('session'));

    const keys = await createKeyPersistence({ type: 'indexeddb', requireEncryptedStorage: true, enableCache: false });

    expect(await keys.getSecret('session')).toEqual(secret);
    expect((await storedRecords()).map((record) => record.k)).toEqual([`${RECORD_PREFIX}session`]);
  });

  it('keeps a clear-text record whose encrypted copy the key cannot read, and fails instead of deleting it', async () => {
    await (await createKeyPersistence({ type: 'indexeddb', encryptionKey: randomBytes(32) })).getOrCreateSecret('s');
    await plainRecordOf(await newSecret('s'));

    const opened = createKeyPersistence({ type: 'indexeddb', encryptionKey: randomBytes(32) });

    await expect(opened).rejects.toThrow(IndexedDBKeyMigrationError);
    expect((await storedRecords()).map((record) => record.k).sort()).toEqual([
      `${RECORD_PREFIX}s`,
      `${PLAIN_RECORD_PREFIX}s`,
    ]);
  });

  it("fails in 'auto' when the move fails part way, rather than keeping keys in another store", async () => {
    const encryptionKey = randomBytes(32);
    await (await createKeyPersistence({ type: 'indexeddb', encryptionKey: randomBytes(32) })).getOrCreateSecret('b');
    await plainRecordOf(await newSecret('a'));
    await plainRecordOf(await newSecret('b'));
    browserLike = true;
    try {
      await expect(createKeyPersistence({ type: 'auto', encryptionKey })).rejects.toThrow(IndexedDBKeyMigrationError);
    } finally {
      browserLike = false;
    }
    expect((await storedRecords()).map((record) => record.k)).toContain(`${PLAIN_RECORD_PREFIX}b`);
  });

  it('reads a record another key encrypted as missing, and refuses to replace it', async () => {
    await (await createKeyPersistence({ type: 'indexeddb', encryptionKey: randomBytes(32) })).getOrCreateSecret('s');

    const keys = await createKeyPersistence({ type: 'indexeddb', encryptionKey: randomBytes(32) });

    expect(await keys.getSecret('s')).toBeNull();
    await expect(keys.getOrCreateSecret('s')).rejects.toThrow(UnreadableKeyRecordError);
  });

  it('does not read a clear-text record planted under the encrypted prefix', async () => {
    const secret = await newSecret('planted');
    await withStore('frontmcp', 'kv', 'readwrite', (store) =>
      store.put({ k: `${RECORD_PREFIX}planted`, v: JSON.stringify(secret) }),
    );

    const keys = await createKeyPersistence({ type: 'indexeddb', requireEncryptedStorage: true });

    expect(await keys.getSecret('planted')).toBeNull();
  });

  describe('without WebCrypto', () => {
    beforeEach(async () => {
      await plainRecordOf(await newSecret('session'));
      Object.defineProperty(globalThis.crypto, 'subtle', { value: undefined, configurable: true });
    });

    afterEach(() => {
      Reflect.deleteProperty(globalThis.crypto, 'subtle');
    });

    it("refuses 'indexeddb' without an encryptionKey, naming it, and leaves clear-text records as they are", async () => {
      const refused = createKeyPersistence({ type: 'indexeddb', requireEncryptedStorage: true });
      await expect(refused).rejects.toThrow(IndexedDBKeyRequiredError);
      await expect(refused).rejects.toThrow(/encryptionKey/);
      expect((await storedRecords()).map((record) => record.k)).toEqual([`${PLAIN_RECORD_PREFIX}session`]);
    });

    it("keeps 'auto' keys elsewhere than IndexedDB, leaving clear-text records as they are", async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      browserLike = true;
      try {
        const keys = await createKeyPersistence({ type: 'auto', requireEncryptedStorage: true });
        await keys.getOrCreateSecret('other');
        expect((await storedRecords()).map((record) => record.k)).toEqual([`${PLAIN_RECORD_PREFIX}session`]);
      } finally {
        browserLike = false;
        jest.restoreAllMocks();
      }
    });

    it('encrypts with an encryptionKey it is given', async () => {
      const keys = await createKeyPersistence({ type: 'indexeddb', encryptionKey: randomBytes(32) });
      expect(await keys.getSecret('session')).not.toBeNull();
      expect((await storedRecords())[0]).toMatchObject({ k: `${RECORD_PREFIX}session`, _enc: { alg: 'A256GCM' } });
    });
  });
});
