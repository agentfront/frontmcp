/**
 * Key records in IndexedDB, encrypted at rest with a caller key or a non-extractable key kept in IndexedDB, and the
 * move of the clear-text records written without encryption.
 *
 * @module @frontmcp/utils/key-persistence
 */

import { IndexedDBStorageAdapter } from '../../storage/adapters/indexeddb';
import type { SetOptions, StorageAdapter } from '../../storage/types';
import {
  INDEXEDDB_RECORDS_KEY_ID,
  IndexedDBKeyMigrationError,
  IndexedDBKeyRequiredError,
  loadKeptKey,
  UnreadableKeyRecordError,
} from './local-storage-key';

const KEY_RECORD_PREFIX = 'frontmcp:keys-v2:';
/** Where the records are without encryption, as clear text. */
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

async function keptIndexedDBKey(): Promise<CryptoKey> {
  try {
    return (await loadKeptKey(INDEXEDDB_RECORDS_KEY_ID, true)) as CryptoKey;
  } catch (error) {
    throw new IndexedDBKeyRequiredError(error);
  }
}

/**
 * Key records in IndexedDB, encrypted with `encryptionKey`, or else with a non-extractable key kept in IndexedDB.
 * The clear-text records written without encryption are encrypted once and deleted.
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
