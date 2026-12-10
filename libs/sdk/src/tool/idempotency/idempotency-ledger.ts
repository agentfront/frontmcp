import { canonicalJson, randomUUID, sha256Hex, type RootStorage } from '@frontmcp/utils';

import { IdempotencyKeyConflictError, IdempotencyKeyInProgressError } from '../../errors/idempotency.errors';

/** One call to an `idempotent` tool: who called which tool, with which key and arguments. */
export interface IdempotentCall {
  tool: string;
  owner: string;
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
      /** Set when this run took over a call whose holder stopped: the checkpoint that call kept, if it kept one. */
      takenOver?: { checkpoint?: unknown };
      /** Keep `checkpoint` on the running call, which a run that takes it over gets; false when the claim was lost. */
      checkpoint(checkpoint: unknown): Promise<boolean>;
      /** Keep the result, unless another call claimed the key after this claim's lease ended (then it rejects). */
      complete(output: unknown): Promise<void>;
      release(): Promise<void>;
      /** Keep the key of a call that timed out held while `running` still runs, and then until its lease ends. */
      holdWhile(running: Promise<unknown>): void;
    };

/** A running call; `leased` ones hold their lease in a key of its own and outlive it, unlike those written before. */
type RunningRecord = { state: 'running'; claim: string; argumentsHash: string; leased?: true; checkpoint?: unknown };

type LedgerRecord = RunningRecord | { state: 'done'; argumentsHash: string; output: unknown };

type LedgerStorage = Pick<RootStorage, 'get' | 'set' | 'setIfEquals' | 'expireIfEquals' | 'deleteIfEquals'>;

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
 * kept once it succeeds; a repeat with the same arguments gets that result, one with other arguments a conflict.
 */
export class IdempotencyLedger {
  constructor(private readonly storage: LedgerStorage) {}

  async claim(call: IdempotentCall): Promise<IdempotencyClaim> {
    const recordKey = sha256Hex(canonicalJson([call.owner, call.tool, call.key]));
    const leaseKey = `${recordKey}:lease`;
    const argumentsHash = sha256Hex(canonicalJson(call.arguments ?? {}));
    const claim = randomUUID();

    const raw = await this.storage.get(recordKey);
    const record = parseRecord(raw);
    if (record && record.argumentsHash !== argumentsHash) throw new IdempotencyKeyConflictError(call.tool);
    const resumes = record?.state === 'done' && call.resumable?.(record.output) === true;
    if (record?.state === 'done' && !resumes) return { replay: true, output: record.output };
    // A running call written before leases had keys of their own ends with its record, and is never taken over
    if ((raw !== null && !record) || (record?.state === 'running' && !record.leased))
      throw new IdempotencyKeyInProgressError(call.tool);

    // A fresh claim, a resume and a takeover of a call whose lease ended each take the lease first (SET NX): one wins
    await this.storage.set(leaseKey, claim, { ifNotExists: true, ttlSeconds: call.leaseSeconds });
    if ((await this.storage.get(leaseKey)) !== claim) throw new IdempotencyKeyInProgressError(call.tool);

    const runningTtl = call.ttlSeconds + call.leaseSeconds;
    const held: RunningRecord = {
      state: 'running',
      claim,
      argumentsHash,
      leased: true,
      ...(record?.state === 'running' && record.checkpoint !== undefined && { checkpoint: record.checkpoint }),
    };
    let running = JSON.stringify(held);
    try {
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
      ]);
      return lease;
    });
    const freeLease = () => this.storage.deleteIfEquals(leaseKey, claim).catch(() => false);
    return {
      replay: false,
      ...(resumes && { resumed: (record as { output: unknown }).output }),
      ...(record?.state === 'running' && { takenOver: { checkpoint: record.checkpoint } }),
      checkpoint: async (checkpoint) => {
        const next = JSON.stringify({ ...held, checkpoint } satisfies RunningRecord);
        if (!(await this.storage.setIfEquals(recordKey, running, next, { ttlSeconds: runningTtl }))) return false;
        running = next;
        return true;
      },
      complete: async (output) => {
        stopRenewing();
        const done = JSON.stringify({ state: 'done', argumentsHash, output } satisfies LedgerRecord);
        if (!(await this.storage.setIfEquals(recordKey, running, done, { ttlSeconds: call.ttlSeconds }))) {
          throw new Error(`The key of ${call.tool} was claimed again after its lease ended; the result was not kept`);
        }
        await freeLease();
      },
      release: async () => {
        stopRenewing();
        await this.storage.deleteIfEquals(recordKey, running);
        await freeLease();
      },
      holdWhile: (execution) => {
        const settled = () => {
          stopRenewing();
          // A timed-out call is no crash: once it stops, its key ends with one more lease, as before leases had keys
          const bound = JSON.stringify({ state: 'running', claim, argumentsHash } satisfies RunningRecord);
          void this.storage.setIfEquals(recordKey, running, bound, { ttlSeconds: call.leaseSeconds }).then(
            (moved) => moved && freeLease(),
            () => undefined,
          );
        };
        execution.then(settled, settled);
      },
    };
  }

  /** Write the record of a fresh claim unless one exists (a writer without leases may have won), and say if it did. */
  private async createRecord(recordKey: string, running: string, ttlSeconds: number): Promise<boolean> {
    await this.storage.set(recordKey, running, { ifNotExists: true, ttlSeconds });
    return (await this.storage.get(recordKey)) === running;
  }
}
