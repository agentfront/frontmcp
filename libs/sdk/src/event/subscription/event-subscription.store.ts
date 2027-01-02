import type { EventDeliveryErrorCategory } from '@frontmcp/protocol';
import { bytesToHex, hmacSha256, sha256Hex, type NamespacedStorage } from '@frontmcp/utils';

import { type EventSubscriber } from '../../common';
import { deserializeAndDecrypt, encryptAndSerialize } from '../../elicitation/store/elicitation-encryption';
import { EventSubscriptionStoreError } from '../../errors';
import { SharedStartLock } from '../../shared/start-lock';
import { type EventDialect } from '../event-dialect';
import { type EventOwnerIdentity } from '../event-owner';
import { callerBytesOf } from './event-subscription-size';

/** Where a webhook subscription is delivered, and the secrets its deliveries are signed with. */
export interface EventWebhookDelivery {
  mode: 'webhook';
  url: string;
  secret: string;
  /** The secret a refresh replaced: deliveries are also signed with it until `previousSecretUntil`. */
  previousSecret?: string;
  previousSecretUntil?: number;
}

export interface EventSubscriptionStatus {
  lastDeliveryAt?: number;
  lastError?: EventDeliveryErrorCategory;
  /** When the row of failures began; without `failures`, the one before the last refresh. */
  failedSince?: number;
  /** Failed delivery attempts in a row; a delivery the callback acknowledges, or a refresh, ends the count. */
  failures?: number;
  /** When delivery was suspended. */
  suspendedSince?: number;
}

/** The deliveries one `check()` produced, and the position after them. */
export interface EventReplayBatch {
  cursor: string | null;
  deliveryIds: string[];
}

/** Where the webhook subscription of an event with `check()` stands in its upstream. */
export interface EventReplayState {
  /** The position the next `check()` reads from. */
  cursor: string | null;
  /** The position a client may persist: everything at or before it was acknowledged or abandoned. */
  watermark: string | null;
  /** The batches whose deliveries are not all done, oldest first. */
  pending: EventReplayBatch[];
  /** A gap the client has not been told about yet: its next refresh answers `truncated`. */
  truncated?: boolean;
  /** How many of the items `check()` returns from `cursor` are already queued: a turn that failed part-way. */
  queuedAtCursor?: number;
  /** The oldest event time a deferred first read may deliver: the request's `maxAgeMs` from when it was made. */
  notBefore?: number;
  /** Whether the first read of the subscription skipped events, which a concurrent subscribe that adopts it answers. */
  firstReadTruncated?: boolean;
  /** When a clock's tick reads for it again; the loop of a process keeps that to itself. */
  nextCheckAt?: number;
}

export interface EventSubscriptionRecord {
  /** `sub_` and 32 hex characters, derived from the owner, the callback, the event and the arguments as sent. */
  id: string;
  principalKey: string;
  /** The owner as the server knew them at the last `events/subscribe`. */
  subscriber: EventSubscriber;
  /**
   * What names the owner in the requests the server makes for them later: absent on one stored before this field, and
   * without `sub` on one whose version kept the issuer only.
   */
  owner?: Partial<EventOwnerIdentity>;
  eventName: string;
  /** The arguments, as the event's input schema parsed them. */
  arguments: Record<string, unknown>;
  /** The canonical JSON of the arguments as sent. */
  argumentsKey: string;
  /** Absent on one an earlier version stored, whose id is made of the parsed arguments. */
  keyedAsSent?: true;
  delivery: EventWebhookDelivery;
  dialect: EventDialect;
  createdAt: number;
  updatedAt: number;
  /** A random id each `events/subscribe` stores anew, so two refreshes in one millisecond differ; `update` keeps it. */
  revision?: string;
  /** When the subscription ends, in Unix milliseconds; `null` for one that never expires. */
  expiresAt: number | null;
  verifiedAt: number | null;
  lastAuthorizedAt: number;
  /** `false` while delivery is suspended; the next `events/subscribe` sets it again. */
  active: boolean;
  status: EventSubscriptionStatus;
  /** Set for an event with `check()`: the position of the loop that feeds this subscription. */
  replay?: EventReplayState;
  /** What the last `events/subscribe` asked for besides its key and secret; `update` keeps it. */
  requested?: EventSubscribeTerms;
  /** `false` until a new subscription's `onSubscribe` returned; absent on one stored before this field. */
  ready?: boolean;
  /**
   * `true` on a subscription a server with `auth.tenant` stored, whose owner key has the caller's tenant; absent on one
   * stored before or without it, which such a server ends instead of serving.
   */
  tenantKeyed?: boolean;
}

/** The lifetime and replay start an `events/subscribe` asked for. */
export interface EventSubscribeTerms {
  ttlMs?: number | null;
  cursor: string | null;
  maxAgeMs?: number;
}

/** A stored subscription as flow hooks get it: its webhook delivery without the secrets its deliveries are signed with. */
export type EventSubscriptionWithoutSecrets = Omit<EventSubscriptionRecord, 'delivery'> & {
  delivery: Omit<EventWebhookDelivery, 'secret' | 'previousSecret' | 'previousSecretUntil'>;
};

/** The subscription without its signing secrets, current and replaced. */
export function subscriptionWithoutSecrets(record: EventSubscriptionWithoutSecrets): EventSubscriptionWithoutSecrets {
  const {
    secret: _secret,
    previousSecret: _previous,
    previousSecretUntil: _until,
    ...delivery
  } = record.delivery as Partial<EventWebhookDelivery> & EventSubscriptionWithoutSecrets['delivery'];
  return { ...record, delivery };
}

/** What `update` may change; identity and lifetime change through `upsert` alone. */
export type EventSubscriptionChanges = Partial<
  Pick<
    EventSubscriptionRecord,
    'active' | 'status' | 'verifiedAt' | 'lastAuthorizedAt' | 'subscriber' | 'delivery' | 'replay' | 'ready'
  >
>;

export type EventSubscriptionPatch =
  EventSubscriptionChanges | ((current: EventSubscriptionRecord) => EventSubscriptionChanges);

/** What one `events/subscribe` stored: a refresh, or a new subscription under the same id, stores another. */
export type EventSubscriptionRevision = Pick<EventSubscriptionRecord, 'createdAt' | 'updatedAt' | 'revision'>;

/** Stored subscriptions, shared by every node of a server. Reads leave out a subscription whose lifetime is over. */
export interface EventSubscriptionStore {
  /**
   * Create or replace the subscription; with `expected`, only over that revision, or over none live for `null`. With
   * `maxPerPrincipal`, it stores nothing and answers `'full'` when the owner holds that many others. The revision it is
   * `replacing` is not counted among them while it is stored. With `maxBytesPerPrincipal`, it answers `'too-large'`
   * when this one and those others take more for what the owner chose (`callerBytesOf`).
   */
  upsert(
    record: EventSubscriptionRecord,
    expected?: EventSubscriptionRevision | null,
    maxPerPrincipal?: number,
    replacing?: EventSubscriptionRecord,
    maxBytesPerPrincipal?: number,
  ): Promise<boolean | 'full' | 'too-large'>;
  get(id: string): Promise<EventSubscriptionRecord | undefined>;
  /** Remove a subscription, expired or not, with `revision` only while it is that one; resolves to it for its remover. */
  delete(id: string, revision?: EventSubscriptionRevision): Promise<EventSubscriptionRecord | undefined>;
  /** Remove a subscription whose lifetime ended at or before `now`; resolves to it for the caller that removed it. */
  deleteExpired(id: string, now: number): Promise<EventSubscriptionRecord | undefined>;
  listByEvent(eventName: string): Promise<EventSubscriptionRecord[]>;
  countByPrincipal(principalKey: string): Promise<number>;
  /** Change a subscription in place, and with `revision` only while it is still that one; undefined when it is not. */
  update(
    id: string,
    patch: EventSubscriptionPatch,
    revision?: EventSubscriptionRevision,
  ): Promise<EventSubscriptionRecord | undefined>;
  /** The subscriptions whose lifetime ended at or before `now` and that are still stored. */
  listExpired(now: number, atMost?: number): Promise<EventSubscriptionRecord[]>;
  close(): Promise<void>;
}

export interface StorageEventSubscriptionStoreOptions {
  /** Owned by the store: it is disconnected on `close()`. */
  storage: NamespacedStorage;
  /** Encrypts each record and keys the indexes by HMACs. Required for a store that outlives the process. */
  secret?: string;
}

interface StoredSubscription {
  raw: string;
  record: EventSubscriptionRecord;
}

const RECORD_PREFIX = 's:';
const EVENT_INDEX_PREFIX = 'e:';
const PRINCIPAL_INDEX_PREFIX = 'p:';
const EXPIRY_INDEX_PREFIX = 'x:';
const OWNER_LOCK_PREFIX = 'l:';
/** How long an owner's lock outlives a node that stopped while it held it. */
const OWNER_LOCK_SECONDS = 5;
const OWNER_LOCK_RETRY_MS = 20;
/** How long an expired subscription stays stored, so the expiry sweep can still tell its event. */
const EXPIRED_RETENTION_SECONDS = 3600;
/** How many records are read at once to find the expired ones. */
const READ_TOGETHER = 25;
/** Attempts at a compare-and-set before giving up on a record other writers keep changing. */
const MAX_ATTEMPTS = 16;
const textEncoder = new TextEncoder();

/** Whether the subscription's lifetime is over at `now`. */
function isExpired(record: EventSubscriptionRecord, now: number): boolean {
  return record.expiresAt !== null && record.expiresAt <= now;
}

/** The storage TTL of a record and its index keys: its lifetime plus the retention, or none without an expiry. */
function ttlOptionsOf(record: EventSubscriptionRecord): { ttlSeconds?: number } {
  if (record.expiresAt === null) return {};
  const remainingSeconds = Math.max(0, Math.ceil((record.expiresAt - Date.now()) / 1000));
  return { ttlSeconds: remainingSeconds + EXPIRED_RETENTION_SECONDS };
}

/** Whether a stored subscription is the one `revision` names; any is, without a revision. */
/** Whether a new subscription's setup stopped before `onSubscribe` returned: still unready once its lease ran out. */
export function isAbandonedSetup(record: EventSubscriptionRecord, now: number, setupLeaseMs: number): boolean {
  return record.ready === false && now - record.updatedAt >= setupLeaseMs;
}

export function isRevision(record: EventSubscriptionRecord, revision: EventSubscriptionRevision | undefined): boolean {
  if (!revision) return true;
  return (
    record.createdAt === revision.createdAt &&
    record.updatedAt === revision.updatedAt &&
    record.revision === revision.revision
  );
}

/** The subscription id an index key ends with. */
function idOfIndexKey(indexKey: string): string {
  return indexKey.slice(indexKey.lastIndexOf(':') + 1);
}

/** The expiry index key a subscription has now; undefined for one that never expires. */
function expiryKeyOf({ id, expiresAt }: EventSubscriptionRecord): string | undefined {
  return expiresAt === null ? undefined : `${EXPIRY_INDEX_PREFIX}${expiresAt}:${id}`;
}

/** Subscriptions in a storage with atomic compare-and-set (memory, Redis, SQLite), indexed by event and by owner. */
export class StorageEventSubscriptionStore implements EventSubscriptionStore {
  /** Takes the storage it owns and the secret, if any, that encrypts the records and keys the indexes. */
  constructor(private readonly options: StorageEventSubscriptionStoreOptions) {}

  /** Write the record and its index keys, one at a time for an owner whose subscriptions are counted. */
  async upsert(
    record: EventSubscriptionRecord,
    expected?: EventSubscriptionRevision | null,
    maxPerPrincipal?: number,
    replacing?: EventSubscriptionRecord,
    maxBytesPerPrincipal?: number,
  ): Promise<boolean | 'full' | 'too-large'> {
    if (maxPerPrincipal === undefined && maxBytesPerPrincipal === undefined) return this.write(record, expected);
    return this.whileOwnerLocked(record.principalKey, async () => {
      const held = await this.liveRecordsOf(this.principalIndexPattern(record.principalKey));
      const isReplaced = (other: EventSubscriptionRecord) => other.id === replacing?.id && isRevision(other, replacing);
      const others = held.filter((other) => other.id !== record.id && !isReplaced(other));
      if (maxPerPrincipal !== undefined && others.length >= maxPerPrincipal) return 'full';
      const bytes = [record, ...others].reduce((total, one) => total + callerBytesOf(one), 0);
      if (maxBytesPerPrincipal !== undefined && bytes > maxBytesPerPrincipal) return 'too-large';
      return this.write(record, expected);
    });
  }

  /** Write the record and its index keys, with a storage TTL that outlasts a finite lifetime. */
  private async write(record: EventSubscriptionRecord, expected?: EventSubscriptionRevision | null): Promise<boolean> {
    const { storage } = this.options;
    const ttlOptions = ttlOptionsOf(record);
    const raw = await this.encode(record);
    if (expected === undefined) await storage.set(RECORD_PREFIX + record.id, raw, ttlOptions);
    else if (!(await this.replaceIf(record.id, raw, expected, ttlOptions))) return false;
    await storage.set(this.eventIndexKey(record), '1', ttlOptions);
    await storage.set(this.principalIndexKey(record), '1', ttlOptions);
    const expiryKey = expiryKeyOf(record);
    if (expiryKey) await storage.set(expiryKey, '1', ttlOptions);
    return true;
  }

  /** The live subscription of an id. */
  async get(id: string): Promise<EventSubscriptionRecord | undefined> {
    const stored = await this.read(id);
    return stored && !isExpired(stored.record, Date.now()) ? stored.record : undefined;
  }

  /** Remove a subscription, expired or not, while it is still `revision` when one is given. */
  async delete(id: string, revision?: EventSubscriptionRevision): Promise<EventSubscriptionRecord | undefined> {
    return this.remove(id, (record) => isRevision(record, revision));
  }

  /** Remove a subscription only when its lifetime is over. */
  async deleteExpired(id: string, now: number): Promise<EventSubscriptionRecord | undefined> {
    return this.remove(id, (record) => isExpired(record, now));
  }

  /** The live subscriptions of an event, through its index. */
  async listByEvent(eventName: string): Promise<EventSubscriptionRecord[]> {
    return this.liveRecordsOf(`${EVENT_INDEX_PREFIX}${this.digest('event', eventName)}:*`);
  }

  /** How many live subscriptions an owner holds, through its index. */
  async countByPrincipal(principalKey: string): Promise<number> {
    return (await this.liveRecordsOf(this.principalIndexPattern(principalKey))).length;
  }

  /** Apply a patch with compare-and-set, on top of whatever another writer stored first, to `revision` when given. */
  async update(
    id: string,
    patch: EventSubscriptionPatch,
    revision?: EventSubscriptionRevision,
  ): Promise<EventSubscriptionRecord | undefined> {
    const { storage } = this.options;
    const recordKey = RECORD_PREFIX + id;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const stored = await this.read(id);
      if (!stored || isExpired(stored.record, Date.now())) return undefined;
      if (!isRevision(stored.record, revision)) return undefined;
      const changes = typeof patch === 'function' ? patch(stored.record) : patch;
      const next: EventSubscriptionRecord = { ...stored.record, ...changes };
      const nextRaw = await this.encode(next);
      if (!(await storage.setIfEquals(recordKey, stored.raw, nextRaw))) continue;
      const { ttlSeconds } = ttlOptionsOf(next);
      if (ttlSeconds !== undefined) await storage.expireIfEquals(recordKey, nextRaw, ttlSeconds);
      return next;
    }
    throw new EventSubscriptionStoreError(`subscription ${id} kept changing while it was updated`);
  }

  /**
   * The expired subscriptions the expiry index names, the oldest expiry first. Each counts for the key of its present
   * expiry; the other keys are dropped, as a refresh leaves the one it had before.
   */
  async listExpired(now: number, atMost = Infinity): Promise<EventSubscriptionRecord[]> {
    const { storage } = this.options;
    const expiryOf = (expiryKey: string) => Number(expiryKey.split(':')[1]);
    const expiryKeys = new Set(await storage.keys(`${EXPIRY_INDEX_PREFIX}*`));
    const dueKeys = [...expiryKeys]
      .filter((expiryKey) => expiryOf(expiryKey) <= now)
      .sort((one, other) => expiryOf(one) - expiryOf(other));
    const expired: EventSubscriptionRecord[] = [];
    for (let start = 0; start < dueKeys.length && expired.length < atMost; start += READ_TOGETHER) {
      const keys = dueKeys.slice(start, start + READ_TOGETHER);
      const raws = await storage.mget(keys.map((key) => RECORD_PREFIX + idOfIndexKey(key)));
      const leftBehind: string[] = [];
      for (const [index, key] of keys.entries()) {
        const raw = raws[index];
        const record = raw === null || raw === undefined ? undefined : await this.decode(raw, idOfIndexKey(key));
        const presentKey = record && expiryKeyOf(record);
        if (record && key === presentKey) {
          expired.push(record);
          continue;
        }
        // Missing after a refresh that was cut off: without it nothing would find the subscription again
        if (record && presentKey && !expiryKeys.has(presentKey)) {
          await storage.set(presentKey, '1', ttlOptionsOf(record));
        }
        leftBehind.push(key);
      }
      if (leftBehind.length > 0) await storage.mdelete(leftBehind);
    }
    return expired.slice(0, atMost);
  }

  /** Disconnect the storage. */
  async close(): Promise<void> {
    await this.options.storage.disconnect();
  }

  /** Run `work` while no other subscribe, on any node, counts and stores the owner's subscriptions. */
  private async whileOwnerLocked<T>(principalKey: string, work: () => Promise<T>): Promise<T> {
    const lockKey = OWNER_LOCK_PREFIX + this.digest('principal', principalKey);
    const lock = new SharedStartLock(this.options.storage, lockKey, OWNER_LOCK_SECONDS);
    const giveUpAt = Date.now() + 2 * OWNER_LOCK_SECONDS * 1000;
    while (!(await lock.acquire())) {
      if (Date.now() >= giveUpAt) throw new EventSubscriptionStoreError('its owner stores too many at once');
      await new Promise((resolve) => setTimeout(resolve, OWNER_LOCK_RETRY_MS));
    }
    try {
      return await work();
    } finally {
      await lock.release();
    }
  }

  /** Write a record with compare-and-set while the stored one is `expected`, or while none is live for `null`. */
  private async replaceIf(
    id: string,
    raw: string,
    expected: EventSubscriptionRevision | null,
    ttlOptions: { ttlSeconds?: number },
  ): Promise<boolean> {
    const { storage } = this.options;
    const recordKey = RECORD_PREFIX + id;
    const storedRaw = await storage.get(recordKey);
    if (storedRaw === null) return expected === null && storage.setIfAbsent(recordKey, raw, ttlOptions);
    const stored = await this.decode(storedRaw, id);
    const live = stored && !isExpired(stored, Date.now()) ? stored : undefined;
    const replaceable = expected === null ? live === undefined : live !== undefined && isRevision(live, expected);
    return replaceable && storage.setIfEquals(recordKey, storedRaw, raw, ttlOptions);
  }

  /** Remove the stored subscription when `shouldRemove` accepts it, once across every node. */
  private async remove(
    id: string,
    shouldRemove: (record: EventSubscriptionRecord) => boolean,
  ): Promise<EventSubscriptionRecord | undefined> {
    const { storage } = this.options;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const stored = await this.read(id);
      if (!stored || !shouldRemove(stored.record)) return undefined;
      if (!(await storage.deleteIfEquals(RECORD_PREFIX + id, stored.raw))) continue;
      await storage.mdelete([this.eventIndexKey(stored.record), this.principalIndexKey(stored.record)]);
      return stored.record;
    }
    throw new EventSubscriptionStoreError(`subscription ${id} kept changing while it was removed`);
  }

  /** The live subscriptions an index pattern names. */
  private async liveRecordsOf(indexPattern: string): Promise<EventSubscriptionRecord[]> {
    const { storage } = this.options;
    const indexKeys = await storage.keys(indexPattern);
    if (indexKeys.length === 0) return [];
    const ids = indexKeys.map(idOfIndexKey);
    const raws = await storage.mget(ids.map((id) => RECORD_PREFIX + id));
    const now = Date.now();
    const records: EventSubscriptionRecord[] = [];
    for (let index = 0; index < ids.length; index++) {
      const raw = raws[index];
      const record = raw === null || raw === undefined ? undefined : await this.decode(raw, ids[index]);
      if (record && !isExpired(record, now)) records.push(record);
    }
    return records;
  }

  /** The stored subscription, expired or not, with the exact value a compare-and-set needs. */
  private async read(id: string): Promise<StoredSubscription | undefined> {
    const raw = await this.options.storage.get(RECORD_PREFIX + id);
    if (raw === null) return undefined;
    const record = await this.decode(raw, id);
    return record ? { raw, record } : undefined;
  }

  /** The record as stored: encrypted under a key of its own when the store has a secret. */
  private async encode(record: EventSubscriptionRecord): Promise<string> {
    const { secret } = this.options;
    return secret === undefined ? JSON.stringify(record) : encryptAndSerialize(record, `events:${record.id}`, secret);
  }

  /** The record a stored value holds; undefined for one that cannot be read or belongs to another id. */
  private async decode(raw: string, id: string): Promise<EventSubscriptionRecord | undefined> {
    const { secret } = this.options;
    try {
      const record =
        secret === undefined
          ? (JSON.parse(raw) as EventSubscriptionRecord)
          : await deserializeAndDecrypt<EventSubscriptionRecord>(raw, `events:${id}`, secret);
      return record?.id === id ? record : undefined;
    } catch {
      return undefined;
    }
  }

  /** The index key that lists the subscription under its event. */
  private eventIndexKey(record: EventSubscriptionRecord): string {
    return `${EVENT_INDEX_PREFIX}${this.digest('event', record.eventName)}:${record.id}`;
  }

  /** The pattern of the index keys that list an owner's subscriptions. */
  private principalIndexPattern(principalKey: string): string {
    return `${PRINCIPAL_INDEX_PREFIX}${this.digest('principal', principalKey)}:*`;
  }

  /** The index key that lists the subscription under its owner. */
  private principalIndexKey(record: EventSubscriptionRecord): string {
    return `${PRINCIPAL_INDEX_PREFIX}${this.digest('principal', record.principalKey)}:${record.id}`;
  }

  /** A key part that names `value` without showing it: an HMAC with the secret, else a SHA-256. */
  private digest(kind: string, value: string): string {
    const { secret } = this.options;
    const text = `${kind}:${value}`;
    if (secret === undefined) return sha256Hex(text);
    return bytesToHex(hmacSha256(textEncoder.encode(secret), textEncoder.encode(text)));
  }
}
