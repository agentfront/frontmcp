/**
 * Key records in IndexedDB, encrypted at rest with a caller key or a non-extractable key kept in IndexedDB, and the
 * move of the clear-text records 1.x wrote.
 *
 * @module @frontmcp/utils/key-persistence
 */

import { IndexedDBStorageAdapter } from '../../storage/adapters/indexeddb';
import type { SetOptions, StorageAdapter } from '../../storage/types';
import { INDEXEDDB_RECORDS_KEY_ID, loadKeptKey, UnreadableKeyRecordError } from './local-storage-key';

const KEY_RECORD_PREFIX = 'frontmcp:keys-v2:';
/** Where 1.x keeps the records, as clear text. */
const PLAIN_KEY_RECORD_PREFIX = 'frontmcp:keys:';

/** IndexedDB key records under `encryptionKey`, each bound to its key id; a record the key doesn't read is never replaced. */
class IndexedDBKeyRecordAdapter extends IndexedDBStorageAdapter {
  constructor(encryptionKey: Uint8Array | CryptoKey) {
    super({ prefix: KEY_RECORD_PREFIX, encryptionKey, bindRecordKey: true });
  }

  override async set(key: string, value: string, options?: SetOptions): Promise<void> {
    if ((await this.holdsRecord(key)) && (await this.get(key)) === null) {
      throw new UnreadableKeyRecordError(key);
    }
    await super.set(key, value, options);
  }

  /**
   * Encrypt each clear-text record that has no encrypted copy yet (never over one another tab wrote meanwhile), then
   * delete the clear-text one once an encrypted copy this key reads is stored. One it cannot read keeps the clear-text
   * record, and throws.
   */
  async movePlainRecords(plainRecords: IndexedDBStorageAdapter): Promise<void> {
    for (const kid of await plainRecords.keys()) {
      const value = await plainRecords.get(kid);
      if (value !== null) {
        if (!(await this.holdsRecord(kid))) await this.addIfAbsent(kid, value);
        if ((await this.get(kid)) === null) throw new UnreadableKeyRecordError(kid);
      }
      await plainRecords.delete(kid);
    }
  }
}

/**
 * The clear-text key records 1.x wrote could not all be moved to encrypted ones: those not moved are kept. Thrown
 * rather than keeping keys in another store, where a key already moved would be created again.
 */
export class IndexedDBKeyMigrationError extends Error {
  constructor(cause: unknown) {
    super(
      'createKeyPersistence: the key records saved in IndexedDB by an earlier version could not all be encrypted; ' +
        'the ones not moved are kept. A record encrypted with another encryptionKey is not readable with this one.',
      { cause },
    );
    this.name = 'IndexedDBKeyMigrationError';
  }
}

/** IndexedDB or WebCrypto is unavailable, so no key can be kept for the IndexedDB key records, and none was given. */
export class IndexedDBKeyRequiredError extends Error {
  constructor(cause: unknown) {
    super(
      'createKeyPersistence: WebCrypto or IndexedDB is unavailable, so the IndexedDB key records need encryptionKey, ' +
        'a 32-byte key kept outside browser storage.',
      { cause },
    );
    this.name = 'IndexedDBKeyRequiredError';
  }
}

async function keptIndexedDBKey(): Promise<CryptoKey> {
  try {
    return (await loadKeptKey(INDEXEDDB_RECORDS_KEY_ID, true)) as CryptoKey;
  } catch (error) {
    throw new IndexedDBKeyRequiredError(error);
  }
}

/**
 * Key records in IndexedDB, encrypted with `encryptionKey`, or else with a non-extractable key kept in IndexedDB.
 * The clear-text records 1.x wrote are encrypted once and deleted.
 *
 * @throws IndexedDBKeyMigrationError when a clear-text record could not be moved
 */
export async function createIndexedDBKeyAdapter(encryptionKey?: Uint8Array): Promise<StorageAdapter> {
  const plainRecords = new IndexedDBStorageAdapter({ prefix: PLAIN_KEY_RECORD_PREFIX });
  await plainRecords.connect();
  try {
    const records = new IndexedDBKeyRecordAdapter(encryptionKey ?? (await keptIndexedDBKey()));
    await records.connect();
    try {
      await records.movePlainRecords(plainRecords);
    } catch (error) {
      await records.disconnect();
      throw new IndexedDBKeyMigrationError(error);
    }
    return records;
  } finally {
    await plainRecords.disconnect();
  }
}
