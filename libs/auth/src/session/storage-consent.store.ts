/**
 * StorageConsentStore
 *
 * {@link ConsentStore} backed by a `@frontmcp/utils` `StorageAdapter`
 * (memory / Redis / SQLite). Parallel to {@link StorageFederatedAuthSessionStore}:
 * it stores the {@link RememberedConsentRecord} as a JSON blob keyed by
 * {@link consentRecordKey}.
 *
 * Unlike federated sessions (short-lived flow state), a remembered consent
 * selection is intentionally long-lived — it survives restarts so a returning
 * user keeps their prior tool selection — so no TTL is applied here.
 */

import { TypedStorage, type NamespacedStorage, type StorageAdapter } from '@frontmcp/utils';

import { type UserStoreOwner } from '../utils/user-store-owner';
import {
  consentRecordKey,
  consentRecordOwner,
  isConsentRecordOf,
  type ConsentStore,
  type RememberedConsentRecord,
} from './consent.store';

export interface StorageConsentStoreOptions {
  /**
   * Namespace prefix for all keys.
   * @default 'remembered-consent'
   */
  namespace?: string;
}

export class StorageConsentStore implements ConsentStore {
  private readonly storage: TypedStorage<RememberedConsentRecord>;
  private readonly namespace: string;
  private readonly storageIsNamespaced: boolean;

  constructor(storage: StorageAdapter | NamespacedStorage, options: StorageConsentStoreOptions = {}) {
    this.namespace = options.namespace ?? 'remembered-consent';
    this.storageIsNamespaced = this.isNamespacedStorage(storage);

    const namespacedStorage = this.storageIsNamespaced
      ? (storage as NamespacedStorage).namespace(this.namespace)
      : storage;

    this.storage = new TypedStorage<RememberedConsentRecord>(namespacedStorage);
  }

  async get(user: UserStoreOwner, clientId: string, destination?: string): Promise<RememberedConsentRecord | null> {
    const record = await this.storage.get(this.key(user, clientId, destination));
    // A record names its user, client and destination
    if (!record || !isConsentRecordOf(record, user, clientId, destination)) return null;
    return record;
  }

  async set(record: RememberedConsentRecord): Promise<void> {
    await this.storage.set(this.key(consentRecordOwner(record), record.clientId, record.destination), record);
  }

  async delete(user: UserStoreOwner, clientId: string, destination?: string): Promise<void> {
    await this.storage.delete(this.key(user, clientId, destination));
  }

  private key(user: UserStoreOwner, clientId: string, destination: string | undefined): string {
    const base = consentRecordKey(user, clientId, destination);
    return this.storageIsNamespaced ? base : `${this.namespace}:${base}`;
  }

  private isNamespacedStorage(storage: StorageAdapter | NamespacedStorage): storage is NamespacedStorage {
    return 'namespace' in storage && typeof storage.namespace === 'function';
  }
}
