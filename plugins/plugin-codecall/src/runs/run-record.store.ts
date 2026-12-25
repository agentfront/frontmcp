import { resultOwnerOf, type ResultHandleStore, type ResultOwner } from '@frontmcp/plugin-result-handles';
import type { OnShutdown } from '@frontmcp/sdk';
import { canonicalJson, randomUUID, sha256Hex, type NamespacedStorage } from '@frontmcp/utils';

import { continuationOf } from './run-continuation';
import { jsonBytes } from './run-journal';
import type {
  CodeCallJournalEntry,
  CodeCallRunContinuation,
  CodeCallRunPause,
  CodeCallRunRecord,
} from './run-record.types';
import { countForOwner, hasRoomFor, sealedHandleOf, storeKeyOf } from './stored-keys';

/** The tool context a run ran in, which names its owner. */
export type CodeCallRunCaller = Parameters<typeof resultOwnerOf>[0];

/** A run record before the store gives it an owner, and an id unless the run has one already. */
export type CodeCallRunInput = Omit<CodeCallRunRecord, 'runId' | 'owner' | 'omittedEntries'> & { runId?: string };

export interface CodeCallRunStoreOptions {
  maxRecordBytes: number;
  /** Whether journal entries keep each call's result (`runs.resume`). */
  resume: boolean;
  /** Where resumes claim a paused run, on the records' storage: a claim is set only where none is. */
  claims?: NamespacedStorage;
  /** Where a request is linked to the run its client stop paused, so the same request from its owner continues it. */
  links?: NamespacedStorage;
  /** The server secret records are stored under; by default from the environment (see `storeSecretFromEnv`). */
  secret?: string;
  /** The most new runs one owner keeps within `windowSeconds` (`runs.maxRecordsPerOwner`), counted in `counters`. */
  perOwner?: { counters: NamespacedStorage; maxRecords: number; windowSeconds: number };
  /** The records' storage and, should it be memory, the most entries it holds: past them a new run keeps no record. */
  capacity?: { storage: NamespacedStorage; maxEntries: number };
}

/** How {@link CodeCallRunStore.keep} keeps a record. */
export interface CodeCallRunKeepOptions {
  /** A run kept for the first time, which counts against its owner's limit; false for a run kept again. */
  newRun?: boolean;
}

/** The record of a run that is paused and can be resumed. */
export type CodeCallPausedRunRecord = CodeCallRunRecord & { pause: CodeCallRunPause };

/**
 * The claim key of one pause, or of the run's note `unplaced`, from its sealed handle; an owner with a caller uses a
 * tag no older claim has.
 */
function claimKeyOf(handle: string, owner: ResultOwner, pauseId: string): string {
  const tag = owner.caller === undefined ? 'codecall-run-claim' : 'codecall-caller-run-claim';
  return sha256Hex(canonicalJson([tag, handle, owner.session ?? null, owner.caller ?? null, pauseId]));
}

/** What {@link CodeCallRunStore.noteUnplaced} keeps once it was given two sets of arguments. */
const ANY_ARGUMENTS = '*';

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function hasOwner(owner: ResultOwner): boolean {
  return owner.session !== undefined || owner.caller !== undefined;
}

/** `record` with as many of its first journal entries as fit in `maxBytes`, counting the ones left out. */
function fittedRecord(record: CodeCallRunRecord, maxBytes: number): CodeCallRunRecord {
  const { journal } = record;
  let bytes = jsonBytes({ ...record, journal: [], omittedEntries: journal.length });
  if (bytes > maxBytes) {
    throw new RangeError(`The run record's metadata takes ${bytes} bytes, over runs.maxRecordBytes (${maxBytes})`);
  }
  const kept: CodeCallJournalEntry[] = [];
  for (const entry of journal) {
    bytes += jsonBytes(entry) + 1;
    if (bytes > maxBytes) break;
    kept.push(entry);
  }
  const omittedEntries = journal.length - kept.length;
  return omittedEntries === 0 ? record : { ...record, journal: kept, omittedEntries };
}

/**
 * Run records in a {@link ResultHandleStore}: encrypted under keys of the run id, sealed with the server secret, and
 * the owner, readable by that owner.
 */
export class CodeCallRunStore implements OnShutdown {
  private readonly key: Uint8Array;

  constructor(
    private readonly handles: ResultHandleStore,
    private readonly options: CodeCallRunStoreOptions,
  ) {
    this.key = storeKeyOf(options.secret);
  }

  /** The handle the record of `runId` is stored under. */
  private handleOf(runId: string): string {
    return sealedHandleOf(this.key, 'run', runId);
  }

  /** The most one record may take (`runs.maxRecordBytes`): a run whose results pass it cannot pause. */
  get maxRecordBytes(): number {
    return this.options.maxRecordBytes;
  }

  get keepsResults(): boolean {
    return this.options.resume;
  }

  /** Whether the caller's runs are kept with their calls' results, which needs `runs.resume` and an owner. */
  keepsResultsOf(caller: CodeCallRunCaller): boolean {
    return this.options.resume && hasOwner(resultOwnerOf(caller));
  }

  /** Whether `run` is kept with every journal entry, as a paused run must be: what {@link keep} would keep of it. */
  fitsWhole(caller: CodeCallRunCaller, { runId = this.handles.newHandle(), ...run }: CodeCallRunInput): boolean {
    try {
      const record = fittedRecord({ runId, owner: resultOwnerOf(caller), ...run }, this.options.maxRecordBytes);
      return record.omittedEntries === undefined;
    } catch {
      return false;
    }
  }

  /**
   * Claims one pause of a run for the caller, once, and returns the claim's token: the first claim wins, on this instance
   * or another one sharing the storage, and every later one gets none. A storage that cannot set a key only where none is
   * cannot claim, and fails; a claim that may have been set when reading it back fails is released.
   */
  async claim(
    runId: string,
    caller: CodeCallRunCaller,
    pauseId: string,
    ttlSeconds: number,
  ): Promise<string | undefined> {
    const { claims } = this.options;
    if (!claims) return undefined;
    const key = claimKeyOf(this.handleOf(runId), resultOwnerOf(caller), pauseId);
    const token = randomUUID();
    await claims.set(key, token, { ifNotExists: true, ttlSeconds });
    try {
      return (await claims.get(key)) === token ? token : undefined;
    } catch (error: unknown) {
      await claims.deleteIfEquals(key, token).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Notes that a resume brought arguments of this hash, and no pause of the run notes the call they were for: the resume
   * was refused. The run has one such note, of the first arguments by their hash and from the second on of any.
   */
  async noteUnplaced(
    runId: string,
    caller: CodeCallRunCaller,
    argumentsHash: string,
    ttlSeconds: number,
  ): Promise<void> {
    const { claims } = this.options;
    if (!claims) return;
    const key = this.unplacedKeyOf(runId, caller);
    await claims.set(key, argumentsHash, { ifNotExists: true, ttlSeconds });
    if ((await claims.get(key)) !== argumentsHash) await claims.set(key, ANY_ARGUMENTS, { ttlSeconds });
  }

  /** Whether arguments of this hash may be some that {@link noteUnplaced} noted. */
  async mayBeUnplaced(runId: string, caller: CodeCallRunCaller, argumentsHash: string): Promise<boolean> {
    const noted = await this.options.claims?.get(this.unplacedKeyOf(runId, caller));
    return noted === argumentsHash || noted === ANY_ARGUMENTS;
  }

  private unplacedKeyOf(runId: string, caller: CodeCallRunCaller): string {
    return claimKeyOf(this.handleOf(runId), resultOwnerOf(caller), 'unplaced');
  }

  /**
   * Links `request` (a tool and its arguments, as {@link requestKeyOf} names them) of the caller to the pause its run
   * stopped at for the client, for `ttlSeconds`: the same request from the same owner then continues that run.
   */
  async link(
    caller: CodeCallRunCaller,
    request: string,
    continuation: Required<CodeCallRunContinuation>,
    ttlSeconds: number,
  ): Promise<void> {
    await this.options.links?.set(this.linkKeyOf(caller, request), canonicalJson(continuation), { ttlSeconds });
  }

  /** The pause `request` of the caller is linked to, or undefined. */
  async linked(caller: CodeCallRunCaller, request: string): Promise<Required<CodeCallRunContinuation> | undefined> {
    const links = this.options.links;
    const continuation = links && continuationOf((await links.get(this.linkKeyOf(caller, request))) ?? undefined);
    return continuation?.pauseId ? (continuation as Required<CodeCallRunContinuation>) : undefined;
  }

  /** Removes the link of `request` to `continuation`'s pause; a link to another pause stays. */
  async unlink(caller: CodeCallRunCaller, request: string, continuation: CodeCallRunContinuation): Promise<void> {
    await this.options.links?.deleteIfEquals(this.linkKeyOf(caller, request), canonicalJson(continuation));
  }

  /** The storage key of a request's link: sealed with the server's key, so it names neither the request nor its owner. */
  private linkKeyOf(caller: CodeCallRunCaller, request: string): string {
    const owner = resultOwnerOf(caller);
    return sealedHandleOf(this.key, 'link', canonicalJson([request, owner.session ?? null, owner.caller ?? null]));
  }

  /** Releases the claim `token` holds, before its resumed run started; a claim another resume holds stays. */
  async release(runId: string, caller: CodeCallRunCaller, pauseId: string, token: string): Promise<void> {
    await this.options.claims?.deleteIfEquals(claimKeyOf(this.handleOf(runId), resultOwnerOf(caller), pauseId), token);
  }

  /**
   * Keeps `run` for the caller, for `ttlSeconds` (`runs.ttlSeconds` by default), and returns its id; none without an
   * owner, and a RangeError for metadata over the limit, or a new run past its owner's limit or a full memory store.
   */
  async keep(
    caller: CodeCallRunCaller,
    { runId = this.handles.newHandle(), ...run }: CodeCallRunInput,
    ttlSeconds?: number,
    { newRun = false }: CodeCallRunKeepOptions = {},
  ): Promise<string | undefined> {
    const owner = resultOwnerOf(caller);
    if (!hasOwner(owner)) return undefined;
    const record = fittedRecord({ runId, owner, ...run }, this.options.maxRecordBytes);
    if (newRun) await this.admitNewRun(owner);
    await this.handles.save(this.handleOf(runId), record, owner, ttlSeconds);
    return runId;
  }

  /** The record of `runId`, or undefined when it expired, never existed, or the caller is not its owner. */
  async read(runId: string, caller: CodeCallRunCaller): Promise<CodeCallRunRecord | undefined> {
    if (!RUN_ID.test(runId)) return undefined;
    const stored = await this.handles.read(this.handleOf(runId), resultOwnerOf(caller));
    return stored?.value as CodeCallRunRecord | undefined;
  }

  /** Room for one more run of `owner`: under its limit, and in a memory store that is not full. */
  private async admitNewRun(owner: ResultOwner): Promise<void> {
    const { perOwner, capacity } = this.options;
    if (capacity && !hasRoomFor(capacity.storage, capacity.maxEntries)) {
      throw new RangeError(`The run store holds ${capacity.maxEntries} entries, the most it keeps in memory`);
    }
    if (!perOwner) return;
    const { counters, maxRecords, windowSeconds } = perOwner;
    await countForOwner(counters, owner, { what: 'run records', limit: maxRecords, windowSeconds });
  }

  /**
   * The paused run `runId` of the caller; undefined when it expired, never existed, is not the caller's, is no longer
   * paused, or its script is not the one its record names.
   */
  async readPaused(
    runId: string,
    caller: CodeCallRunCaller,
    now = Date.now(),
  ): Promise<CodeCallPausedRunRecord | undefined> {
    const record = await this.read(runId, caller);
    const pause = record?.status === 'paused' ? record.pause : undefined;
    if (!record || !pause || !(Date.parse(pause.expiresAt) > now)) return undefined;
    return sha256Hex(pause.script) === record.scriptHash ? { ...record, pause } : undefined;
  }

  async onShutdown(): Promise<void> {
    await this.handles.onShutdown();
  }
}
