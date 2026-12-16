import { principalScopeIdentity, type FrontMcpContext, type OnShutdown } from '@frontmcp/sdk';
import {
  base64urlEncode,
  deserializeAndDecrypt,
  encryptAndSerialize,
  hkdfSha256,
  randomUUID,
  type NamespacedStorage,
} from '@frontmcp/utils';

/** Who may read a folded answer: the session and the authenticated caller it was folded for. */
export interface ResultOwner {
  /** The verified session; undefined on a transport without sessions. */
  session?: string;
  /** The signed-in caller with its issuer and tenant (`principalScopeIdentity`); undefined for an anonymous caller. */
  caller?: string;
}

const HANDLE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const encoder = new TextEncoder();
const KEY_SALT = encoder.encode('frontmcp-result-handles-v1');
/** Answers of an owner with a caller: none saved while `caller` was a bare subject is derived under this salt. */
const CALLER_KEY_SALT = encoder.encode('frontmcp-result-handles-caller-v2');

/** A 32-byte secret of `handle` and `owner`: the storage key (`'id'`) or the AES-256-GCM key (`'key'`) of an answer. */
function deriveFromHandle(purpose: 'id' | 'key', handle: string, owner: ResultOwner): Uint8Array {
  const info = encoder.encode(JSON.stringify([purpose, owner.session ?? null, owner.caller ?? null]));
  const salt = owner.caller === undefined ? KEY_SALT : CALLER_KEY_SALT;
  return hkdfSha256(encoder.encode(handle), salt, info, 32);
}

function storageKeyOf(handle: string, owner: ResultOwner): string {
  return base64urlEncode(deriveFromHandle('id', handle, owner));
}

/** The caller of a tool or a hook's call: its verified session and, unless anonymous, its `principalScopeIdentity`. */
export function resultOwnerOf(context: {
  tryGetContext(): { verifiedSessionId?: string; authInfo?: FrontMcpContext['authInfo'] } | undefined;
  auth: { isAnonymous: boolean; user: { sub?: string } };
}): ResultOwner {
  const request = context.tryGetContext();
  const session = request?.verifiedSessionId;
  const caller = context.auth.isAnonymous ? undefined : callerIdentityOf(request?.authInfo, context.auth.user.sub);
  return { ...(session && { session }), ...(caller && { caller }) };
}

/** The caller's identity from the request's auth info, else from its subject alone, as the server's own issuer's. */
function callerIdentityOf(
  authInfo: FrontMcpContext['authInfo'] | undefined,
  subject: string | undefined,
): string | undefined {
  return principalScopeIdentity(authInfo) ?? (subject ? principalScopeIdentity({ clientId: subject }) : undefined);
}

/** How long a store keeps its answers past their first TTL, and how many of them. */
export interface ResultHandleRetention {
  /** Each read starts the answer's TTL again, up to `maxLifetimeSeconds` after it was folded. */
  slidingTtl?: boolean;
  /** With `slidingTtl`, the most seconds an answer stays readable after it was folded, however often it is read. */
  maxLifetimeSeconds?: number;
  /** The most bytes of stored answers; past it the caller that holds the most loses its least recently used. */
  maxStoredBytes?: number;
  /** The most stored answers; past it the caller that holds the most loses its least recently used. */
  maxStoredAnswers?: number;
}

/** What the store encrypts: the answer, and when it was folded. */
interface StoredAnswer {
  answer: unknown;
  savedAt: number;
}

interface KeptAnswer {
  bytes: number;
  expiresAt: number;
  owner: string;
}

/** The answers one owner has kept, least recently used first, and their bytes. */
interface OwnerShare {
  keys: Set<string>;
  bytes: number;
}

function ownerIdOf(owner: ResultOwner): string {
  return JSON.stringify([owner.session ?? null, owner.caller ?? null]);
}

function isStoredAnswer(value: unknown): value is StoredAnswer {
  return typeof value === 'object' && value !== null && 'answer' in value && 'savedAt' in value
    ? typeof value.savedAt === 'number'
    : false;
}

/** Folded answers, encrypted under keys of their handle and owner; past a limit, the largest owner loses its oldest. */
export class ResultHandleStore implements OnShutdown {
  /** The size, expiry and owner of each answer this store saved, least recently used first. */
  private readonly kept = new Map<string, KeptAnswer>();
  private readonly shares = new Map<string, OwnerShare>();
  private keptBytes = 0;
  /** The saves, one at a time: each counts, drops and writes before the next counts. */
  private saving: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: NamespacedStorage,
    private readonly ttlSeconds: number,
    private readonly retention: ResultHandleRetention = {},
  ) {}

  /** A new handle: a random UUID, which says nothing about the answer it will hold. */
  newHandle(): string {
    return randomUUID();
  }

  /** Keep `value` under `handle` for `owner` until the TTL, the store's or `ttlSeconds`, runs out. */
  async save(handle: string, value: unknown, owner: ResultOwner, ttlSeconds = this.ttlSeconds): Promise<void> {
    const stored: StoredAnswer = { answer: value, savedAt: Date.now() };
    const encrypted = encryptAndSerialize(stored, deriveFromHandle('key', handle, owner));
    const key = storageKeyOf(handle, owner);
    // A save that counted and dropped while another was still writing could drop that one, which then stored uncounted.
    const saved = this.saving.then(() => this.saveCounted(key, ownerIdOf(owner), encrypted, ttlSeconds));
    this.saving = saved.catch(() => undefined);
    await saved;
  }

  private async saveCounted(key: string, owner: string, encrypted: string, ttlSeconds: number): Promise<void> {
    await this.makeRoom(key, { bytes: encrypted.length, expiresAt: Date.now() + ttlSeconds * 1000, owner });
    try {
      await this.storage.set(key, encrypted, { ttlSeconds });
    } catch (error) {
      this.forget(key);
      throw error;
    }
  }

  /** The value under `handle`, or undefined when it expired, never existed, or `owner` is not its owner. */
  async read(handle: string, owner: ResultOwner): Promise<{ value: unknown } | undefined> {
    if (!HANDLE.test(handle)) return undefined;
    const key = storageKeyOf(handle, owner);
    const stored = await this.storage.get(key);
    if (stored === null) {
      this.forget(key);
      return undefined;
    }
    let opened: unknown;
    try {
      opened = deserializeAndDecrypt(stored, deriveFromHandle('key', handle, owner));
    } catch {
      return undefined;
    }
    if (!isStoredAnswer(opened)) return undefined;
    const lifetimeLeftMs = this.lifetimeLeftMs(opened.savedAt);
    if (lifetimeLeftMs <= 0) {
      this.forget(key);
      await this.storage.delete(key).catch(() => false);
      return undefined;
    }
    await this.touch(key, lifetimeLeftMs);
    return { value: opened.answer };
  }

  /** How long an answer folded at `savedAt` may still be read, however often it is read; unbounded without slidingTtl. */
  private lifetimeLeftMs(savedAt: number): number {
    const { slidingTtl, maxLifetimeSeconds } = this.retention;
    if (!slidingTtl || maxLifetimeSeconds === undefined) return Infinity;
    return savedAt + maxLifetimeSeconds * 1000 - Date.now();
  }

  /** Counts `answer` and drops the oldest answers of the largest owner past a limit; if that fails, the save fails. */
  private async makeRoom(key: string, answer: KeptAnswer): Promise<void> {
    const { maxStoredBytes = Infinity, maxStoredAnswers = Infinity } = this.retention;
    if (answer.bytes > maxStoredBytes) {
      throw new Error(`it takes ${answer.bytes} bytes stored, over maxStoredBytes (${maxStoredBytes})`);
    }
    this.forget(key);
    const now = Date.now();
    const dropped: Array<[string, KeptAnswer]> = [];
    for (const [expired, entry] of this.kept) if (entry.expiresAt <= now) dropped.push([expired, entry]);
    for (const [expired] of dropped) this.forget(expired);
    this.count(key, answer);
    for (;;) {
      const overBytes = this.keptBytes > maxStoredBytes;
      if (!overBytes && this.kept.size <= maxStoredAnswers) break;
      const oldest = this.oldestOfLargestShare(key, overBytes);
      if (oldest === undefined) {
        // The largest share is this answer alone: it takes no smaller owner's room, and the save fails
        for (const [droppedKey, entry] of dropped) if (entry.expiresAt > now) this.count(droppedKey, entry);
        this.forget(key);
        throw new Error('the store is full, and this answer alone would be its largest share');
      }
      dropped.push([oldest, this.kept.get(oldest) as KeptAnswer]);
      this.forget(oldest);
    }
    if (dropped.length === 0) return;
    try {
      await this.storage.mdelete(dropped.map(([droppedKey]) => droppedKey));
    } catch (error) {
      for (const [droppedKey, entry] of dropped) if (entry.expiresAt > now) this.count(droppedKey, entry);
      this.forget(key);
      throw error;
    }
  }

  /** The least recently used answer, other than `except`, of the owner with the most bytes (or answers). */
  private oldestOfLargestShare(except: string, byBytes: boolean): string | undefined {
    let largest: { keys: Set<string>; size: number } | undefined;
    for (const share of this.shares.values()) {
      const size = byBytes ? share.bytes : share.keys.size;
      if (!largest || size > largest.size) largest = { keys: share.keys, size };
    }
    for (const oldest of largest?.keys ?? []) if (oldest !== except) return oldest;
    return undefined;
  }

  /** Marks the answer under `key` as just read: last to be dropped, and with `slidingTtl` its TTL started again. */
  private async touch(key: string, lifetimeLeftMs: number): Promise<void> {
    const ttlSeconds = Math.min(this.ttlSeconds, Math.ceil(lifetimeLeftMs / 1000));
    const entry = this.kept.get(key);
    if (entry) {
      this.forget(key);
      this.count(key, this.retention.slidingTtl ? { ...entry, expiresAt: Date.now() + ttlSeconds * 1000 } : entry);
    }
    if (!this.retention.slidingTtl) return;
    // The answer was read; a TTL not renewed keeps its first expiry
    await this.storage.expire(key, ttlSeconds).catch(() => false);
  }

  private count(key: string, entry: KeptAnswer): void {
    this.kept.set(key, entry);
    this.keptBytes += entry.bytes;
    const share = this.shares.get(entry.owner) ?? { keys: new Set<string>(), bytes: 0 };
    share.keys.add(key);
    share.bytes += entry.bytes;
    this.shares.set(entry.owner, share);
  }

  private forget(key: string): void {
    const entry = this.kept.get(key);
    if (!entry) return;
    this.kept.delete(key);
    this.keptBytes -= entry.bytes;
    const share = this.shares.get(entry.owner);
    if (!share) return;
    share.keys.delete(key);
    share.bytes -= entry.bytes;
    if (share.keys.size === 0) this.shares.delete(entry.owner);
  }

  async onShutdown(): Promise<void> {
    await this.storage.disconnect();
  }
}

const foldingStoresByScope = new WeakMap<object, Set<ResultHandleStore>>();

/** Records that `store` folded an answer in `scope`, whose one listed `result_query` may belong to another app's copy. */
export function addFoldingStore(scope: object, store: ResultHandleStore): void {
  const stores = foldingStoresByScope.get(scope) ?? new Set<ResultHandleStore>();
  foldingStoresByScope.set(scope, stores.add(store));
}

/** The stores of every copy of the plugin that folded an answer in `scope`. */
export function foldingStoresOf(scope: object): ReadonlySet<ResultHandleStore> {
  return foldingStoresByScope.get(scope) ?? new Set<ResultHandleStore>();
}
