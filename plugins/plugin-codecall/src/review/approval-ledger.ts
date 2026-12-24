import type { OnShutdown, Reference } from '@frontmcp/sdk';
import { sha256Hex, type NamespacedStorage } from '@frontmcp/utils';

import { RunStarts } from '../runs/run-starts';
import { admitsEntry, storeFullError } from '../runs/stored-keys';

/** What the Approval plugin's grants of review approvals let through, in shared storage: one key per grant. */
export class CodeCallApprovalLedger implements OnShutdown {
  /** The runs a client's retry started with a person's answers. */
  readonly starts: RunStarts;

  /** @param maxEntries - The entries a memory storage holds at most, past which no new grant is counted; 0 for no limit. */
  constructor(
    private readonly storage: NamespacedStorage,
    private readonly now: () => number = Date.now,
    private readonly maxEntries = 0,
  ) {
    this.starts = new RunStarts(storage, maxEntries);
  }

  /** How many calls the grant named `grantKey` let through; a stored value that is not a count counts as all. */
  async callsOf(grantKey: string): Promise<number> {
    const stored = await this.storage.get(callsKeyOf(grantKey));
    const calls = Number(stored ?? 0);
    return Number.isNaN(calls) ? Number.POSITIVE_INFINITY : calls;
  }

  /** Counts one call against a grant of `maxCalls` calls that counts until `countsUntil` (epoch ms): whether it may run. */
  async spendCall(grantKey: string, maxCalls: number, countsUntil: number): Promise<boolean> {
    const ttlSeconds = this.secondsUntil(countsUntil);
    if (ttlSeconds <= 0) return false;
    const key = callsKeyOf(grantKey);
    if (!(await admitsEntry(this.storage, this.maxEntries, key))) throw storeFullError();
    const calls = await this.storage.incrBy(key, 1);
    await this.storage.extendTtl(key, ttlSeconds);
    return calls <= maxCalls && this.now() < countsUntil;
  }

  /** Gives a grant of a whole script to the run `runId`, when no other run has it: whether that run holds it. */
  async holdForRun(grantKey: string, runId: string, countsUntil: number): Promise<boolean> {
    const ttlSeconds = this.secondsUntil(countsUntil);
    if (ttlSeconds <= 0) return false;
    const key = runKeyOf(grantKey);
    if (!(await admitsEntry(this.storage, this.maxEntries, key))) throw storeFullError();
    await this.storage.set(key, runId, { ttlSeconds, ifNotExists: true });
    return (await this.storage.get(key)) === runId && this.now() < countsUntil;
  }

  async onShutdown(): Promise<void> {
    await this.storage.disconnect();
  }

  private secondsUntil(epochMs: number): number {
    return Math.ceil((epochMs - this.now()) / 1000);
  }
}

function callsKeyOf(grantKey: string): string {
  return `calls:${sha256Hex(grantKey)}`;
}

function runKeyOf(grantKey: string): string {
  return `run:${sha256Hex(grantKey)}`;
}

/** The ledger of review approvals: `this.get(CodeCallApprovalLedgerToken)`, registered while `review` is set. */
export const CodeCallApprovalLedgerToken = Symbol('plugin:codecall:approvals') as Reference<CodeCallApprovalLedger>;
