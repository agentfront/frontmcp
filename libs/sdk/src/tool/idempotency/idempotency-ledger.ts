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
  /** Seconds a running call holds its key, renewed while it runs; a crashed process frees it when they end. */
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
      /** Keep the result, unless another call claimed the key after this claim's lease ended (then it rejects). */
      complete(output: unknown): Promise<void>;
      release(): Promise<void>;
      /** Keep the key of a call that timed out held while `running` still runs, and then until its lease ends. */
      holdWhile(running: Promise<unknown>): void;
    };

type LedgerRecord =
  | { state: 'running'; claim: string; argumentsHash: string }
  | { state: 'done'; argumentsHash: string; output: unknown };

type LedgerStorage = Pick<RootStorage, 'get' | 'set' | 'setIfEquals' | 'expireIfEquals' | 'deleteIfEquals'>;

function parseRecord(raw: string | null): LedgerRecord | undefined {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as LedgerRecord;
  } catch {
    return undefined;
  }
}

/** Renew a running claim's lease every third of it until stopped or lost, so a call that runs longer keeps its key. */
function renewLease(storage: LedgerStorage, recordKey: string, running: string, leaseSeconds: number): () => void {
  const timer = setInterval(
    () => {
      storage.expireIfEquals(recordKey, running, leaseSeconds).then(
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
    const argumentsHash = sha256Hex(canonicalJson(call.arguments ?? {}));
    const claim = randomUUID();
    const running = JSON.stringify({ state: 'running', claim, argumentsHash } satisfies LedgerRecord);
    await this.storage.set(recordKey, running, {
      ifNotExists: true,
      ttlSeconds: call.leaseSeconds,
    });

    const raw = await this.storage.get(recordKey);
    const record = parseRecord(raw);
    if (!record || (record.state === 'running' && record.claim !== claim)) {
      if (record && record.argumentsHash !== argumentsHash) throw new IdempotencyKeyConflictError(call.tool);
      throw new IdempotencyKeyInProgressError(call.tool);
    }
    if (record.argumentsHash !== argumentsHash) throw new IdempotencyKeyConflictError(call.tool);
    const resumes = record.state === 'done' && call.resumable?.(record.output) === true;
    if (record.state === 'done' && !resumes) return { replay: true, output: record.output };
    // One repeat takes a checkpoint over, in one step; a repeat alongside it finds the key running
    if (
      resumes &&
      !(await this.storage.setIfEquals(recordKey, raw as string, running, { ttlSeconds: call.leaseSeconds }))
    )
      throw new IdempotencyKeyInProgressError(call.tool);

    const stopRenewing = renewLease(this.storage, recordKey, running, call.leaseSeconds);
    return {
      replay: false,
      ...(resumes && { resumed: record.output }),
      complete: async (output) => {
        stopRenewing();
        const done = JSON.stringify({ state: 'done', argumentsHash, output } satisfies LedgerRecord);
        if (!(await this.storage.setIfEquals(recordKey, running, done, { ttlSeconds: call.ttlSeconds }))) {
          throw new Error(`The key of ${call.tool} was claimed again after its lease ended; the result was not kept`);
        }
      },
      release: async () => {
        stopRenewing();
        await this.storage.deleteIfEquals(recordKey, running);
      },
      holdWhile: (execution) => {
        execution.then(stopRenewing, stopRenewing);
      },
    };
  }
}
