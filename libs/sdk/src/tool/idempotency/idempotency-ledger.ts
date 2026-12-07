import { canonicalJson, randomUUID, sha256Hex, type StorageAdapter } from '@frontmcp/utils';

import { IdempotencyKeyConflictError, IdempotencyKeyInProgressError } from '../../errors/idempotency.errors';

/** One call to an `idempotent` tool: who called which tool, with which key and arguments. */
export interface IdempotentCall {
  tool: string;
  owner: string;
  key: string;
  arguments: unknown;
  /** Seconds a completed result is replayed. */
  ttlSeconds: number;
  /** Seconds a running call holds its key before another call may claim it (a crashed process frees it). */
  leaseSeconds: number;
}

/** The call's result to replay, or the key claimed for this run. */
export type IdempotencyClaim =
  | { replay: true; output: unknown }
  | { replay: false; complete(output: unknown): Promise<void>; release(): Promise<void> };

type LedgerRecord =
  | { state: 'running'; claim: string; argumentsHash: string }
  | { state: 'done'; argumentsHash: string; output: unknown };

type LedgerStorage = Pick<StorageAdapter, 'get' | 'set' | 'delete'>;

function parseRecord(raw: string | null): LedgerRecord | undefined {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as LedgerRecord;
  } catch {
    return undefined;
  }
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
    const running: LedgerRecord = { state: 'running', claim, argumentsHash };
    await this.storage.set(recordKey, JSON.stringify(running), {
      ifNotExists: true,
      ttlSeconds: call.leaseSeconds,
    });

    const record = parseRecord(await this.storage.get(recordKey));
    if (!record || (record.state === 'running' && record.claim !== claim)) {
      if (record && record.argumentsHash !== argumentsHash) throw new IdempotencyKeyConflictError(call.tool);
      throw new IdempotencyKeyInProgressError(call.tool);
    }
    if (record.argumentsHash !== argumentsHash) throw new IdempotencyKeyConflictError(call.tool);
    if (record.state === 'done') return { replay: true, output: record.output };

    return {
      replay: false,
      complete: async (output) => {
        const done: LedgerRecord = { state: 'done', argumentsHash, output };
        await this.storage.set(recordKey, JSON.stringify(done), { ttlSeconds: call.ttlSeconds });
      },
      release: async () => {
        const current = parseRecord(await this.storage.get(recordKey));
        if (current?.state === 'running' && current.claim === claim) await this.storage.delete(recordKey);
      },
    };
  }
}
