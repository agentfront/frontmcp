import type { ReferenceEntry } from '@enclave-vm/core/worker';

import { ResultHandleStore, resultOwnerOf, type ResultOwner } from '@frontmcp/plugin-result-handles';
import type { OnShutdown } from '@frontmcp/sdk';
import { randomUUID, type NamespacedStorage } from '@frontmcp/utils';

import { jsonBytes } from '../runs/run-journal';
import type { CodeCallRunCaller } from '../runs/run-record.store';
import { countedOwnerOf, countForOwner, hasRoomFor, sealedHandleOf, storeKeyOf } from '../runs/stored-keys';
import { KeptValueCalls, type KeptValueCallsOptions } from './kept-value-calls';
import type { KeptValue } from './kept-value.types';

export interface KeptValueStoreOptions {
  ttlSeconds: number;
  /** The most bytes one owner keeps: the signed-in subject across its sessions, else the session. */
  maxBytes: number;
  /** The most names one owner keeps values under, counted like `maxBytes` (`keep.maxValues`); unlimited by default. */
  maxValues?: number;
  /** The server secret values are stored under; by default from the environment (see `storeSecretFromEnv`). */
  secret?: string;
  /** In a memory store, the most entries it holds: past them a new name keeps nothing, and none is dropped for it. */
  maxMemoryEntries?: number;
}

/** A kept value as stored: with the bytes it counts, the window they count in, and the slot that releases them once. */
interface StoredValue {
  kept: KeptValue;
  bytes: number;
  window: number;
  slot: string;
}

/** The most names one run starts with the large values of. */
const MAX_PRELOADED_NAMES = 100;

function countedKeyOf(owner: ResultOwner, window: number): string {
  return `bytes:${countedOwnerOf(owner)}:${window}`;
}

/**
 * Values scripts keep: each encrypted in a {@link ResultHandleStore} under keys of its name and owner, readable by that
 * owner until `ttlSeconds` runs out. What an owner keeps counts against `maxBytes` in atomic counters, one per window
 * of `ttlSeconds`: a value counts in the window it was kept in, the current and the previous windows count together,
 * so a value counts at most twice its TTL. Bytes are reserved before the value is written, released by a keep refused
 * before the write, and kept by one whose write fails; the value a keep replaces leaves room for it while those
 * counters hold its bytes, and releases them once the new one is written.
 */
export class KeptValueStore implements OnShutdown {
  private readonly handles: ResultHandleStore;
  private readonly key: Uint8Array;

  constructor(
    private readonly storage: NamespacedStorage,
    private readonly options: KeptValueStoreOptions,
  ) {
    this.handles = new ResultHandleStore(storage, options.ttlSeconds);
    this.key = storeKeyOf(options.secret);
  }

  /** The handle a name is stored under, sealed with the server secret: the storage never sees a name. */
  private handleOf(name: string): string {
    return sealedHandleOf(this.key, 'kept', name);
  }

  /** `keep` and `recall` for one run, for the owner of the tool context it runs in. */
  callsFor(caller: CodeCallRunCaller, options: Omit<KeptValueCallsOptions, 'store' | 'owner'>): KeptValueCalls {
    return new KeptValueCalls({ ...options, store: this, owner: resultOwnerOf(caller) });
  }

  /** Keeps `kept` under `name` for `owner`, in place of what it held; a RangeError past `maxBytes`, keeping nothing. */
  async keep(owner: ResultOwner, name: string, kept: KeptValue): Promise<void> {
    const bytes = jsonBytes(kept);
    const window = Math.floor(Date.now() / (this.options.ttlSeconds * 1000));
    const counter = countedKeyOf(owner, window);
    const reserved = await this.storage.incrBy(counter, bytes);
    let previous: StoredValue | undefined;
    try {
      await this.storage.expire(counter, 2 * this.options.ttlSeconds);
      previous = await this.storedValueOf(owner, name);
      const before = Number(await this.storage.get(countedKeyOf(owner, window - 1))) || 0;
      const counted = Math.max(reserved, 0) + Math.max(before, 0) - this.creditOf(previous, window);
      if (counted > this.options.maxBytes) {
        throw new RangeError(
          `Keeping "${name}" (${bytes} bytes) would bring what this caller keeps to ${counted} bytes, ` +
            `over the ${this.options.maxBytes}-byte limit. Keep less, or let earlier values expire.`,
        );
      }
      if (!previous) await this.admitNewName(owner);
    } catch (error: unknown) {
      await this.storage.incrBy(counter, -bytes);
      throw error;
    }
    // A write that fails keeps its reservation: it may have been applied, and counting too much heals with the window.
    await this.handles.save(this.handleOf(name), { kept, bytes, window, slot: randomUUID() }, owner);
    if (previous) await this.releaseOnce(owner, previous).catch(() => undefined);
  }

  /** The value kept under `name`, or undefined when it expired, was never kept, or `owner` did not keep it. */
  async recall(owner: ResultOwner, name: string): Promise<KeptValue | undefined> {
    return (await this.storedValueOf(owner, name))?.kept;
  }

  /** The sidecar entries of the large values `owner` keeps under `names`. */
  async referencesOf(owner: ResultOwner, names: readonly string[]): Promise<ReferenceEntry[]> {
    const wanted = [...new Set(names)].slice(0, MAX_PRELOADED_NAMES);
    const kept = await Promise.all(wanted.map((name) => this.recall(owner, name)));
    return kept.flatMap((value) => (value && 'reference' in value ? [value.reference] : []));
  }

  async onShutdown(): Promise<void> {
    await this.handles.onShutdown();
  }

  private async storedValueOf(owner: ResultOwner, name: string): Promise<StoredValue | undefined> {
    return (await this.handles.read(this.handleOf(name), owner))?.value as StoredValue | undefined;
  }

  /** Room for a value under a name the owner does not keep yet: under `maxValues`, and in a memory store not full. */
  private async admitNewName(owner: ResultOwner): Promise<void> {
    const { maxValues, maxMemoryEntries, ttlSeconds } = this.options;
    if (maxMemoryEntries !== undefined && !hasRoomFor(this.storage, maxMemoryEntries)) {
      throw new RangeError(`The kept value store holds ${maxMemoryEntries} entries, the most it keeps in memory`);
    }
    if (maxValues === undefined) return;
    await countForOwner(this.storage, owner, { what: 'kept values', limit: maxValues, windowSeconds: ttlSeconds });
  }

  /** The bytes of the value a keep replaces, while the counters it checks in `window` hold them. */
  private creditOf(previous: StoredValue | undefined, window: number): number {
    return previous && (previous.window === window || previous.window === window - 1) ? previous.bytes : 0;
  }

  /** Releases what a replaced value counted, once, however many keeps replaced it at the same time. */
  private async releaseOnce(owner: ResultOwner, { slot, window, bytes }: StoredValue): Promise<void> {
    const releasedKey = `released:${slot}`;
    if ((await this.storage.incr(releasedKey)) !== 1) return;
    await this.storage.expire(releasedKey, 2 * this.options.ttlSeconds);
    await this.storage.incrBy(countedKeyOf(owner, window), -bytes);
  }
}
