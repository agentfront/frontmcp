import { canonicalJson, randomUUID, sha256Hex } from '@frontmcp/utils';

import {
  IdempotencyKeyConflictError,
  IdempotencyKeyInProgressError,
  IdempotencyLimitError,
  IdempotencyResultNotKeptError,
} from '../../errors/idempotency.errors';
import {
  asciiJson,
  idempotencyLimitsOf,
  LedgerBounds,
  LONGEST_IN_RECORD,
  type IdempotencyLimits,
  type LedgerStorage,
  type LimitedCaller,
  type Places,
  type StoredParts,
} from './idempotency-bounds';

/** One call to an `idempotent` tool: who called which tool, with which key and arguments. */
export interface IdempotentCall {
  tool: string;
  owner: string;
  /** Whose limits the call counts against. @default the owner, as a caller that signed in */
  caller?: LimitedCaller;
  key: string;
  arguments: unknown;
  /** Seconds a completed result is replayed. */
  ttlSeconds: number;
  /** Seconds a running call holds its key, renewed while it runs; a repeat after it ends takes the call over. */
  leaseSeconds: number;
  /** Whether a kept result is a checkpoint the call resumes from (it claims the key again) rather than replays. */
  resumable?: (output: unknown) => boolean;
}

/** The call's result to replay, or the key claimed for this run. */
export type IdempotencyClaim =
  | { replay: true; output: unknown }
  | {
      replay: false;
      /** The checkpoint this run resumes from, when the key held one (see `IdempotentCall.resumable`). */
      resumed?: unknown;
      /**
       * Set when this run took over a call whose holder stopped: the checkpoint that call kept, if it kept one, or
       * `notKept` when it had one that the limits of a result leave out.
       */
      takenOver?: { checkpoint?: unknown; notKept?: true };
      /**
       * Keep `checkpoint` for the running call, within the limits of a result: a run that takes the call over gets it, or
       * that there was one. False when the claim was lost.
       */
      checkpoint(checkpoint: unknown): Promise<boolean>;
      /**
       * Keep the result, unless another call claimed the key after this claim's lease ended (then it rejects). False
       * when only the key is kept: the result is larger than `maxResultBytes`, or the ledger has no room for it.
       */
      complete(output: unknown): Promise<boolean>;
      release(): Promise<void>;
      /** Keep the key of a call that timed out held while `running` still runs, and then until its lease ends. */
      holdWhile(running: Promise<unknown>): void;
    };

/** A running call; `leased` ones hold their lease in a key of its own and outlive it, unlike those written before. */
type RunningRecord = {
  state: 'running';
  claim: string;
  argumentsHash: string;
  leased?: true;
  /** Its checkpoint, the parts it is stored in, or neither when it was too large to keep. */
  checkpoint?: unknown;
  parts?: StoredParts;
  notKept?: true;
  /** Its key's places among its caller's and the ledger's; none in a record written before there were places. */
  places?: Places;
};

/** A result, the parts it is stored in, or neither when it was too large to keep. */
type StoredResult = { output?: unknown; parts?: StoredParts; notKept?: true };

/** A finished call, with its result. */
type DoneRecord = StoredResult & {
  state: 'done';
  argumentsHash: string;
  places?: Places;
};

type LedgerRecord = RunningRecord | DoneRecord;

function parseRecord(raw: string | null): LedgerRecord | undefined {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as LedgerRecord;
  } catch {
    return undefined;
  }
}

/** Run `renew` every third of the lease until stopped or it answers false, so a call that runs longer keeps its key. */
function renewLease(leaseSeconds: number, renew: () => Promise<boolean>): () => void {
  const timer = setInterval(
    () => {
      renew().then(
        (held) => held || clearInterval(timer),
        () => undefined,
      );
    },
    Math.max(1, Math.floor(leaseSeconds / 3)) * 1000,
  );
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

/**
 * The results of `idempotent` tools, kept per caller, tool and key. The first call claims the key, and its result is
 * kept once it succeeds; a repeat with the same arguments gets that result, one with other arguments a conflict. What
 * it keeps is limited, for one caller and as a whole (see `LedgerBounds`).
 */
export class IdempotencyLedger {
  constructor(
    private readonly storage: LedgerStorage,
    private readonly limits: IdempotencyLimits = idempotencyLimitsOf(undefined),
  ) {}

  async claim(call: IdempotentCall): Promise<IdempotencyClaim> {
    const recordKey = sha256Hex(canonicalJson([call.owner, call.tool, call.key]));
    const leaseKey = `${recordKey}:lease`;
    const argumentsHash = sha256Hex(canonicalJson(call.arguments ?? {}));
    const claim = randomUUID();
    const caller = call.caller ?? { id: call.owner, isAnonymous: false };
    const bounds = new LedgerBounds(this.storage, this.limits, caller);

    const raw = await this.storage.get(recordKey);
    const record = parseRecord(raw);
    if (record && record.argumentsHash !== argumentsHash) throw new IdempotencyKeyConflictError(call.tool);
    const finished = record?.state === 'done' ? await this.resultOf(record, bounds) : undefined;
    if (finished && !finished.kept) throw new IdempotencyResultNotKeptError(call.tool);
    const resumes = finished !== undefined && call.resumable?.(finished.output) === true;
    if (finished && !resumes) return { replay: true, output: finished.output };
    // A running call written before leases had keys of their own ends with its record, and is never taken over
    if ((raw !== null && !record) || (record?.state === 'running' && !record.leased))
      throw new IdempotencyKeyInProgressError(call.tool);

    // A fresh claim, a resume and a takeover of a call whose lease ended each take the lease first (SET NX): one wins
    await this.storage.set(leaseKey, claim, { ifNotExists: true, ttlSeconds: call.leaseSeconds });
    if ((await this.storage.get(leaseKey)) !== claim) throw new IdempotencyKeyInProgressError(call.tool);

    const runningTtl = call.ttlSeconds + call.leaseSeconds;
    let held: RunningRecord;
    let running: string;
    let places: Places;
    let takenOver: { checkpoint?: unknown; notKept?: true } | undefined;
    try {
      const stopped = record?.state === 'running' ? record : undefined;
      if (stopped) {
        const kept = await this.resultOf({ ...stopped, output: stopped.checkpoint }, bounds);
        takenOver = kept.kept ? { checkpoint: kept.output } : { notKept: true };
      }
      places = await this.placesOf(call.tool, record, recordKey, claim, bounds, runningTtl);
      held = {
        state: 'running',
        claim,
        argumentsHash,
        leased: true,
        places,
        checkpoint: stopped?.checkpoint,
        parts: stopped?.parts,
        notKept: stopped?.notKept,
      };
      running = JSON.stringify(held);
      const taken = record
        ? await this.storage.setIfEquals(recordKey, raw as string, running, { ttlSeconds: runningTtl })
        : await this.createRecord(recordKey, running, runningTtl);
      if (!taken) throw new IdempotencyKeyInProgressError(call.tool);
    } catch (error) {
      await this.storage.deleteIfEquals(leaseKey, claim).catch(() => undefined);
      throw error;
    }

    const stopRenewing = renewLease(call.leaseSeconds, async () => {
      const [lease] = await Promise.all([
        this.storage.expireIfEquals(leaseKey, claim, call.leaseSeconds),
        this.storage.expireIfEquals(recordKey, running, runningTtl),
        bounds.keepPlaces(recordKey, places, runningTtl),
      ]);
      return lease;
    });
    const freeLease = () => this.storage.deleteIfEquals(leaseKey, claim).catch(() => false);
    return {
      replay: false,
      ...(resumes && { resumed: finished?.output }),
      ...(takenOver && { takenOver }),
      checkpoint: async (checkpoint) => {
        const { output, parts, notKept } = await this.storedResult(
          checkpoint,
          randomUUID(),
          bounds,
          runningTtl,
          held.parts,
        );
        const next: RunningRecord = { ...held, checkpoint: output, parts, notKept };
        const text = JSON.stringify(next);
        if (!(await this.storage.setIfEquals(recordKey, running, text, { ttlSeconds: runningTtl }))) return false;
        held = next;
        running = text;
        return true;
      },
      complete: async (output) => {
        stopRenewing();
        const result = await this.storedResult(output, claim, bounds, call.ttlSeconds, held.parts);
        const finished = { ...places, since: Date.now() };
        const done = asciiJson({ state: 'done', argumentsHash, places: finished, ...result } satisfies DoneRecord);
        if (!(await this.storage.setIfEquals(recordKey, running, done, { ttlSeconds: call.ttlSeconds }))) {
          throw new Error(`The key of ${call.tool} was claimed again after its lease ended; the result was not kept`);
        }
        await bounds.renewPlaces(recordKey, places, finished, call.ttlSeconds);
        if (held.parts) await bounds.forgetParts(held.parts);
        await freeLease();
        return !result.notKept;
      },
      release: async () => {
        stopRenewing();
        if (await this.storage.deleteIfEquals(recordKey, running)) {
          await bounds.freePlaces(recordKey, places);
          if (held.parts) await bounds.forgetParts(held.parts);
        }
        await freeLease();
      },
      holdWhile: (execution) => {
        const settled = () => {
          stopRenewing();
          // A timed-out call is no crash: once it stops, its key ends with one more lease, as before leases had keys
          const stopped = { ...places, since: Date.now() };
          const bound = JSON.stringify({
            state: 'running',
            claim,
            argumentsHash,
            places: stopped,
          } satisfies RunningRecord);
          const ttlSeconds = call.leaseSeconds;
          void this.storage
            .setIfEquals(recordKey, running, bound, { ttlSeconds })
            .then((moved) => moved && bounds.renewPlaces(recordKey, places, stopped, ttlSeconds).then(freeLease))
            .catch(() => undefined);
        };
        execution.then(settled, settled);
      },
    };
  }

  /** What was kept of a result or a checkpoint; nothing when it was too large, or newer ones took the place of its parts. */
  private async resultOf(record: StoredResult, bounds: LedgerBounds): Promise<{ kept: boolean; output?: unknown }> {
    if (record.notKept) return { kept: false };
    if (!record.parts) return { kept: true, output: record.output };
    const text = await bounds.readParts(record.parts);
    return text === undefined ? { kept: false } : { kept: true, output: JSON.parse(text) };
  }

  /** What a record says of a result: a short one is in it, a longer one in parts, in the places of `replaced` first. */
  private async storedResult(
    output: unknown,
    id: string,
    bounds: LedgerBounds,
    ttlSeconds: number,
    replaced?: StoredParts,
  ): Promise<StoredResult> {
    const text = asciiJson(output);
    if (text.length > this.limits.maxResultBytes) return { notKept: true };
    if (text.length <= LONGEST_IN_RECORD) return { output };
    const parts = await bounds.storeParts(text, id, ttlSeconds, replaced);
    return parts ? { parts } : { notKept: true };
  }

  /** The key's places: the ones it has, or new ones, whose finished keys are forgotten. */
  private async placesOf(
    tool: string,
    record: LedgerRecord | undefined,
    recordKey: string,
    life: string,
    bounds: LedgerBounds,
    ttlSeconds: number,
  ): Promise<Places> {
    if (record?.places) {
      if (await bounds.keepPlaces(recordKey, record.places, ttlSeconds)) return record.places;
      await bounds.freePlaces(recordKey, record.places);
    }
    const places = await bounds.takePlaces(recordKey, life, ttlSeconds);
    if ('full' in places) throw new IdempotencyLimitError(tool, places.full);
    return places;
  }

  /** Write the record of a fresh claim unless one exists (a writer without leases may have won), and say if it did. */
  private async createRecord(recordKey: string, running: string, ttlSeconds: number): Promise<boolean> {
    await this.storage.set(recordKey, running, { ifNotExists: true, ttlSeconds });
    return (await this.storage.get(recordKey)) === running;
  }
}
