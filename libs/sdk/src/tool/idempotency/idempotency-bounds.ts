import { sha256Hex, type RootStorage } from '@frontmcp/utils';

import {
  DEFAULT_IDEMPOTENCY_MAX_BYTES,
  DEFAULT_IDEMPOTENCY_MAX_BYTES_IN_MEMORY,
  DEFAULT_IDEMPOTENCY_MAX_BYTES_PER_CALLER,
  DEFAULT_IDEMPOTENCY_MAX_BYTES_PER_CALLER_IN_MEMORY,
  DEFAULT_IDEMPOTENCY_MAX_KEYS,
  DEFAULT_IDEMPOTENCY_MAX_KEYS_IN_MEMORY,
  DEFAULT_IDEMPOTENCY_MAX_KEYS_PER_CALLER,
  DEFAULT_IDEMPOTENCY_MAX_KEYS_PER_CALLER_IN_MEMORY,
  DEFAULT_IDEMPOTENCY_MAX_RESULT_BYTES,
  IDEMPOTENCY_KEY_BYTES,
} from '../../common/metadata/idempotency-limits';
import { type IdempotencyOptions } from '../../common/metadata/idempotency.metadata';

/** How much the ledger keeps: as a whole, and for one caller. */
export type IdempotencyLimits = Required<
  Pick<IdempotencyOptions, 'maxKeys' | 'maxBytes' | 'maxKeysPerCaller' | 'maxBytesPerCaller' | 'maxResultBytes'>
>;

/**
 * The limits of `idempotency`, with the defaults for those it leaves out. They are smaller in memory, and
 * when one of them is set, the default of the other leaves room for as many bytes of results as the keys take.
 */
export function idempotencyLimitsOf(options: IdempotencyOptions | undefined, isInMemory = true): IdempotencyLimits {
  const keys = isInMemory ? DEFAULT_IDEMPOTENCY_MAX_KEYS_IN_MEMORY : DEFAULT_IDEMPOTENCY_MAX_KEYS;
  const bytes = isInMemory ? DEFAULT_IDEMPOTENCY_MAX_BYTES_IN_MEMORY : DEFAULT_IDEMPOTENCY_MAX_BYTES;
  const ownKeys = isInMemory
    ? DEFAULT_IDEMPOTENCY_MAX_KEYS_PER_CALLER_IN_MEMORY
    : DEFAULT_IDEMPOTENCY_MAX_KEYS_PER_CALLER;
  const ownBytes = isInMemory
    ? DEFAULT_IDEMPOTENCY_MAX_BYTES_PER_CALLER_IN_MEMORY
    : DEFAULT_IDEMPOTENCY_MAX_BYTES_PER_CALLER;
  const maxResultBytes = options?.maxResultBytes ?? DEFAULT_IDEMPOTENCY_MAX_RESULT_BYTES;
  const allBytes = options?.maxBytes ?? Infinity;
  const mostKeys = Math.floor(Math.min(allBytes / 2, allBytes - 8 * maxResultBytes) / IDEMPOTENCY_KEY_BYTES);
  const maxKeys = options?.maxKeys ?? Math.min(keys, mostKeys);
  const keyBytes = maxKeys * IDEMPOTENCY_KEY_BYTES;
  return {
    maxKeys,
    maxBytes: options?.maxBytes ?? Math.max(bytes, 2 * keyBytes, keyBytes + 8 * maxResultBytes),
    maxKeysPerCaller: options?.maxKeysPerCaller ?? ownKeys,
    maxBytesPerCaller: options?.maxBytesPerCaller ?? Math.max(ownBytes, 4 * maxResultBytes),
    maxResultBytes,
  };
}

/** What the ledger needs of its storage. */
export type LedgerStorage = Pick<
  RootStorage,
  | 'get'
  | 'set'
  | 'mget'
  | 'mset'
  | 'mdelete'
  | 'exists'
  | 'incrBy'
  | 'extendTtl'
  | 'setIfEquals'
  | 'expireIfEquals'
  | 'deleteIfEquals'
>;

/** Whose calls count against one limit. */
export interface LimitedCaller {
  id: string;
  /**
   * A caller without a sign-in. Together they get half of the ledger, and take nothing of the other half. None has a
   * limit of its own: it could open another session.
   */
  isAnonymous: boolean;
}

/** Where a result that is not in its record is: in parts under keys of their own, with their places in each ring. */
export interface StoredParts {
  id: string;
  since: number;
  count: number;
  shared: PartPlaces;
  own?: PartPlaces;
}

/** The places of a result's parts in one ring, in the order of the parts. */
interface PartPlaces {
  ring: string;
  at: number[];
}

/** The places a record or a part has in the ledger and, when its caller signed in, among its caller's. */
export interface Places {
  /** When they were taken, or when the call of the record finished, in Unix milliseconds. */
  since: number;
  /** Tells them from the places of an earlier record of the same key. */
  life: string;
  shared: string;
  own?: string;
}

/** What a place holds: the key of a record or a part, with its places. */
interface Slot extends Places {
  key: string;
  value: string;
}

interface Place {
  key: string;
  slot?: Slot;
}

/** A place a key can have, with the finished record that is forgotten for it. */
interface Candidate {
  place: Place;
  record?: { key: string; raw: string };
}

/** A result up to this long is in its key's record, and counts as a part of it. */
export const LONGEST_IN_RECORD = 1024;
const PART_LENGTH = 4 * 1024;
/** What a part takes with its two places, in bytes. */
const PART_BYTES = PART_LENGTH + 1024;

/** How long a key or a result is safe from the ones that come after it, in milliseconds: the time retries take. */
export const PROTECTED_MS = 600_000;
/** How long a caller's count of places outlives its last call, in seconds. By then none of its keys is protected. */
const CALLER_COUNT_SECONDS = 1200;

/** A value as JSON in ASCII, so each character is a byte and a text can be cut anywhere. */
export function asciiJson(value: unknown): string {
  const json = JSON.stringify(value) ?? 'null';
  return json.replace(/[\u0080-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function slotValue(key: string, { since, life, shared, own }: Places): string {
  return [since, life, key, shared, own ?? ''].join('|');
}

function readSlot(value: string | null): Slot | undefined {
  if (value === null) return undefined;
  const [since, life, key, shared, own] = value.split('|');
  return { value, since: Number(since), life, key, shared, ...(own && { own }) };
}

function isProtected(since: number): boolean {
  return Date.now() - since < PROTECTED_MS;
}

/** What a place is to who looks for one: `reusable` when what it holds can go. */
type Use = 'free' | 'reusable' | 'taken';

/**
 * Numbered places that are handed out in turn, so the next one holds what is there longest. The store holds no more than
 * the places do, however many instances write to it.
 */
class Ring {
  constructor(
    private readonly storage: LedgerStorage,
    private readonly prefix: string,
    private readonly size: number,
    private readonly countSeconds?: number,
  ) {}

  /**
   * `count` places that are free, or else can be reused: the next ones, then some more, then some all over the ring, so a
   * stretch of taken ones does not hide the rest. Undefined when they are too few.
   */
  async pick(
    count: number,
    ttlSeconds: number,
    useOf: (places: Place[]) => Promise<Use[]>,
  ): Promise<Place[] | undefined> {
    const picked = new Map<string, Place>();
    const reusable: Place[] = [];
    let last = 0;
    for (const look of ['next', 'more', 'spread'] as const) {
      const most = Math.min(this.size, Math.max(count, { next: 1, more: 32, spread: 128 }[look]));
      if (look !== 'spread') last = await this.advance(most, ttlSeconds);
      const step = look === 'spread' ? Math.max(1, Math.floor(this.size / most)) : 1;
      const places = await this.read(
        Array.from({ length: most }, (_, i) => (last - (most - 1 - i) * step) % this.size),
      );
      // Before the first round is over, a place that holds something was counted by a count that has ended since
      const isLaterRound = last >= this.size;
      for (const [i, use] of (await useOf(places)).entries()) {
        if (use === 'reusable' && !isLaterRound) reusable.push(places[i]);
        else if (use !== 'taken' && picked.size < count) picked.set(places[i].key, places[i]);
      }
      if (picked.size === count) return [...picked.values()];
    }
    for (const place of reusable) if (picked.size < count) picked.set(place.key, place);
    return picked.size === count ? [...picked.values()] : undefined;
  }

  /** The places of these keys or numbers, and what they hold. */
  async read(places: Array<number | string>): Promise<Place[]> {
    const keys = places.map((place) =>
      typeof place === 'string' ? place : `${this.prefix}:${((place % this.size) + this.size) % this.size}`,
    );
    const values = keys.length > 0 ? await this.storage.mget(keys) : [];
    return keys.map((key, i) => ({ key, slot: readSlot(values[i]) }));
  }

  private async advance(count: number, ttlSeconds: number): Promise<number> {
    const counter = `${this.prefix}:last`;
    const last = await this.storage.incrBy(counter, count);
    await this.storage.extendTtl(counter, this.countSeconds ?? ttlSeconds);
    return last;
  }
}

/**
 * What the ledger keeps, in rings of numbered places: one for each key, and one for each 4 KiB part of a result that is
 * too long for its key's record. A key and a part each have a place in the ledger, and one among those of a caller that
 * signed in. They lose both when a later one takes either, so all that the ledger writes has a limit or is gone within
 * minutes: a running call's lease, and the count of a caller's places.
 *
 * - A key is not forgotten while its call runs, nor within ten minutes after: a repeat of it would run the tool again.
 *   When that leaves no place, the new call is refused, and nothing is forgotten for it.
 * - A caller at its own limit takes the places of its own older keys and results, never those of others. What is kept for
 *   less than ten minutes goes for no other caller: when that leaves no place, the new result is not kept.
 */
export class LedgerBounds {
  private readonly callerKeys?: Ring;
  private readonly callerParts?: Ring;
  private readonly allKeys: Ring;
  private readonly allParts: Ring;

  constructor(
    private readonly storage: LedgerStorage,
    limits: IdempotencyLimits,
    caller: LimitedCaller,
  ) {
    const shared = caller.isAnonymous ? 'anonymous' : 'signed-in';
    const partBytes = limits.maxBytes - limits.maxKeys * IDEMPOTENCY_KEY_BYTES;
    this.allKeys = new Ring(storage, `${shared}:key`, Math.floor(limits.maxKeys / 2));
    this.allParts = new Ring(storage, `${shared}:part`, Math.floor(partBytes / 2 / PART_BYTES));
    if (caller.isAnonymous) return;
    const own = `caller:${sha256Hex(caller.id).slice(0, 32)}`;
    const parts = Math.floor(limits.maxBytesPerCaller / PART_LENGTH);
    this.callerKeys = new Ring(storage, `${own}:key`, limits.maxKeysPerCaller, CALLER_COUNT_SECONDS);
    this.callerParts = new Ring(storage, `${own}:part`, parts, CALLER_COUNT_SECONDS);
  }

  /** Give a key's record its places, and forget the finished keys that had them. Without room, names the limit. */
  async takePlaces(
    recordKey: string,
    life: string,
    ttlSeconds: number,
  ): Promise<Places | { full: 'maxKeys' | 'maxKeysPerCaller' }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const own = this.callerKeys && (await this.candidateOf(this.callerKeys, ttlSeconds));
      if (this.callerKeys && !own) return { full: 'maxKeysPerCaller' };
      // What the caller forgets of its own leaves a place in the ledger too
      const left = own?.record && own.place.slot;
      const shared = left
        ? { place: { key: left.shared, slot: left } }
        : await this.candidateOf(this.allKeys, ttlSeconds);
      if (!shared) return { full: 'maxKeys' };

      const candidates = own ? [own, shared] : [shared];
      if (!(await this.forget(candidates))) continue;
      const places = { since: Date.now(), life, shared: shared.place.key, ...(own && { own: own.place.key }) };
      const value = slotValue(recordKey, places);
      const written = await Promise.all(candidates.map(({ place }) => this.write(place, value, ttlSeconds)));
      await this.freeOthers(candidates.map(({ place }) => place));
      if (written.every(Boolean)) return places;
      await this.freePlaces(recordKey, places);
    }
    return { full: 'maxKeys' };
  }

  /** A place for a key: free, left by an earlier record of its key, or of a finished key that is no longer protected. */
  private async candidateOf(ring: Ring, ttlSeconds: number): Promise<Candidate | undefined> {
    const records = new Map<string, string>();
    const picked = await ring.pick(1, ttlSeconds, async (places) => {
      const held = places.flatMap(({ slot }) => (slot ? [slot.key] : []));
      const raws = held.length > 0 ? await this.storage.mget(held) : [];
      for (const [i, raw] of raws.entries()) if (raw !== null) records.set(held[i], raw);
      return Promise.all(places.map(({ slot }) => this.useOfKey(slot, slot && records.get(slot.key))));
    });
    if (!picked) return undefined;
    const [place] = picked;
    const raw = place.slot && records.get(place.slot.key);
    const isHeld = place.slot && raw !== undefined && placesOfRecord(raw)?.life === place.slot.life;
    return { place, ...(isHeld && { record: { key: (place.slot as Slot).key, raw: raw as string } }) };
  }

  private async useOfKey(slot: Slot | undefined, raw: string | undefined): Promise<Use> {
    if (!slot) return 'free';
    const isLeased = () => this.storage.exists(`${slot.key}:lease`);
    const places = raw === undefined ? undefined : placesOfRecord(raw);
    // Left by an earlier record of the key, or taken by a call that has still to write its record
    if (places?.life !== slot.life) return isProtected(slot.since) && (await isLeased()) ? 'taken' : 'free';
    // A call that just finished has its time in the record before its places do
    if (isProtected(Math.max(slot.since, places.since))) return 'taken';
    return (await isLeased()) ? 'taken' : 'reusable';
  }

  /** Delete the records of finished keys, with the parts of their results; false when one of them changed meanwhile. */
  private async forget(candidates: Candidate[]): Promise<boolean> {
    for (const { record } of candidates) {
      if (!record) continue;
      if (!(await this.storage.deleteIfEquals(record.key, record.raw))) return false;
      const { parts } = JSON.parse(record.raw) as { parts?: StoredParts };
      if (parts) await this.forgetParts(parts);
    }
    return true;
  }

  /** Delete a result's parts, and free their places unless later ones have them. */
  async forgetParts({ id, since, count, shared, own }: StoredParts): Promise<void> {
    const parts = Array.from({ length: count }, (_, i) => {
      const places = {
        since,
        life: id,
        shared: `${shared.ring}:${shared.at[i]}`,
        ...(own && { own: `${own.ring}:${own.at[i]}` }),
      };
      return { key: partKey(id, i), places };
    });
    await this.storage.mdelete(parts.map(({ key }) => key));
    await Promise.all(parts.map(({ key, places }) => this.freePlaces(key, places)));
  }

  /** Free the other places of what was in `taken`. */
  private async freeOthers(taken: Place[]): Promise<void> {
    const keys = new Set(taken.map(({ key }) => key));
    const others = taken.flatMap(({ slot }) =>
      slot ? placeKeys(slot).flatMap((key) => (keys.has(key) ? [] : [{ key, value: slot.value }])) : [],
    );
    await Promise.all(others.map(({ key, value }) => this.storage.deleteIfEquals(key, value).catch(() => false)));
  }

  /** Write a place while it holds what it held when it was read. */
  private async write({ key, slot }: Place, value: string, ttlSeconds: number): Promise<boolean> {
    if (slot) return this.storage.setIfEquals(key, slot.value, value, { ttlSeconds });
    await this.storage.set(key, value, { ifNotExists: true, ttlSeconds });
    return (await this.storage.get(key)) === value;
  }

  /** Have a record's places end in `ttlSeconds`; false when it lost one. */
  async keepPlaces(recordKey: string, places: Places, ttlSeconds: number): Promise<boolean> {
    const value = slotValue(recordKey, places);
    const kept = await Promise.all(placeKeys(places).map((key) => this.storage.expireIfEquals(key, value, ttlSeconds)));
    return kept.every(Boolean);
  }

  /** Write the time a call finished, which is in `next`, into its record's places. */
  async renewPlaces(recordKey: string, places: Places, next: Places, ttlSeconds: number): Promise<void> {
    const [value, renewed] = [slotValue(recordKey, places), slotValue(recordKey, next)];
    await Promise.all(placeKeys(places).map((key) => this.storage.setIfEquals(key, value, renewed, { ttlSeconds })));
  }

  /** Free a record's places, unless a later key has them. */
  async freePlaces(recordKey: string, places: Places): Promise<void> {
    const value = slotValue(recordKey, places);
    await Promise.all(placeKeys(places).map((key) => this.storage.deleteIfEquals(key, value).catch(() => false)));
  }

  /**
   * Store a result's text in parts, in place of older ones; undefined when the ledger has no room for it, and then it
   * drops nothing. It takes the places of `replaced` first. A caller at its own limit drops its own oldest parts, and uses
   * their places in the ledger.
   */
  async storeParts(
    text: string,
    id: string,
    ttlSeconds: number,
    replaced?: StoredParts,
  ): Promise<StoredParts | undefined> {
    const count = Math.ceil(text.length / PART_LENGTH);
    const ownBefore = await this.placesStillOf(replaced, replaced?.own);
    const own =
      this.callerParts &&
      (await this.pickWith(ownBefore, this.callerParts, count, ttlSeconds, async (places) =>
        places.map(({ slot }) => (slot ? 'reusable' : 'free')),
      ));
    if (this.callerParts && !own) return undefined;
    const left = new Map((own ?? []).flatMap(({ slot }) => (slot ? [[slot.shared, slot.value]] : [])));
    const sharedBefore = own
      ? (await this.allParts.read([...left.keys()])).filter(({ key, slot }) => slot?.value === left.get(key))
      : await this.placesStillOf(replaced, replaced?.shared);
    const shared = await this.pickWith(sharedBefore, this.allParts, count, ttlSeconds, (places) =>
      this.useOfParts(places),
    );
    if (!shared) return undefined;

    const taken = [...shared, ...(own ?? [])];
    await this.storage.mdelete([...new Set(taken.flatMap(({ slot }) => (slot ? [slot.key] : [])))]);
    await this.freeOthers(taken);
    const options = { ttlSeconds };
    const since = Date.now();
    const parts = separateParts(text);
    await this.storage.mset(
      parts.flatMap((value, i) => {
        const key = partKey(id, i);
        const places = { since, life: id, shared: shared[i].key, ...(own && { own: own[i].key }) };
        const slot = slotValue(key, places);
        return [...placeKeys(places).map((place) => ({ key: place, value: slot, options })), { key, value, options }];
      }),
    );
    return { id, since, count, shared: partPlaces(shared), ...(own && { own: partPlaces(own) }) };
  }

  /** The places in one ring that a result's parts still have. */
  private async placesStillOf(parts: StoredParts | undefined, places: PartPlaces | undefined): Promise<Place[]> {
    if (!parts || !places) return [];
    const read = await this.allParts.read(places.at.map((number) => `${places.ring}:${number}`));
    return read.filter(({ slot }) => slot?.life === parts.id);
  }

  /** `count` places: the `first` ones, then others that can be used. */
  private async pickWith(
    first: Place[],
    ring: Ring,
    count: number,
    ttlSeconds: number,
    useOf: (places: Place[]) => Promise<Use[]>,
  ): Promise<Place[] | undefined> {
    if (first.length >= count) return first.slice(0, count);
    const picked = new Set(first.map(({ key }) => key));
    const others = await ring.pick(count - first.length, ttlSeconds, async (places) =>
      (await useOf(places)).map((use, i) => (picked.has(places[i].key) ? 'taken' : use)),
    );
    return others && [...first, ...others];
  }

  private useOfParts(places: Place[]): Promise<Use[]> {
    return Promise.all(
      places.map(async ({ slot }): Promise<Use> => {
        if (!slot) return 'free';
        return isProtected(slot.since) && (await this.storage.exists(slot.key)) ? 'taken' : 'reusable';
      }),
    );
  }

  /** The text of a result in parts; undefined when a later result took the place of one. */
  async readParts({ id, count }: Pick<StoredParts, 'id' | 'count'>): Promise<string | undefined> {
    const parts = await this.storage.mget(Array.from({ length: count }, (_, i) => partKey(id, i)));
    return parts.every((part) => part !== null) ? parts.join('') : undefined;
  }
}

/** The places a record names as its own; undefined for one that names none. */
function placesOfRecord(raw: string): Places | undefined {
  try {
    return (JSON.parse(raw) as { places?: Places }).places;
  } catch {
    return undefined;
  }
}

function placeKeys({ shared, own }: Places): string[] {
  return own === undefined ? [shared] : [shared, own];
}

function partPlaces(places: Place[]): PartPlaces {
  const numberAt = places[0].key.lastIndexOf(':') + 1;
  return { ring: places[0].key.slice(0, numberAt - 1), at: places.map(({ key }) => Number(key.slice(numberAt))) };
}

/** The parts of an ASCII text. A slice would keep the whole text in memory, so each part is decoded on its own. */
function separateParts(text: string): string[] {
  const bytes = new TextEncoder().encode(text);
  const decoder = new TextDecoder();
  const count = Math.ceil(bytes.length / PART_LENGTH);
  return Array.from({ length: count }, (_, i) =>
    decoder.decode(bytes.subarray(i * PART_LENGTH, (i + 1) * PART_LENGTH)),
  );
}

function partKey(id: string, index: number): string {
  return `part:${id}:${index}`;
}
