import type { OnShutdown, Reference } from '@frontmcp/sdk';
import { randomUUID, sha256Hex, StorageNotSupportedError, type NamespacedStorage } from '@frontmcp/utils';

import type { CodeCallBudget } from '../codecall.types';
import { RunStarts } from '../runs/run-starts';
import { admitsEntry, storeFullError } from '../runs/stored-keys';

/** A budget the caller reached the limit of, and the seconds until its window ends. */
export interface ExceededBudget {
  budget: CodeCallBudget;
  resetsInSeconds: number;
}

/** One call counted against the caller's `toolCalls` budgets at once, and the budgets that leaves it over. */
export interface CallReservation {
  exceeded: ExceededBudget[];
  /** Takes the call back off its `toolCalls` budgets, once; rejects when a count could not be taken back. */
  release(): Promise<void>;
}

/** Each caller's counts in shared storage: one key per budget, caller and fixed window, kept for at least the window. */
export class CodeCallBudgetStore implements OnShutdown {
  /** The runs a client's retry started with a person's answers. */
  readonly starts: RunStarts;

  /**
   * @param maxEntries - The entries a memory storage holds at most, past which no new count begins; 0 for no limit.
   * @param canCount - Whether the storage has an atomic increment; without one every check fails, so no call runs.
   * @param countsPrefix - What the keys of the counts start with, so servers on one storage count apart. The marks of
   *   grants and of started runs have ids of their own, and stay common: each counts once, whichever server reads it.
   */
  constructor(
    private readonly storage: NamespacedStorage,
    readonly budgets: readonly CodeCallBudget[],
    private readonly now: () => number = Date.now,
    private readonly maxEntries = 0,
    private readonly canCount = true,
    private readonly countsPrefix = '',
  ) {
    this.starts = new RunStarts(storage, maxEntries);
  }

  /** The budgets the caller reached in their windows. Rejects where the storage cannot count. */
  async exceededOf(caller: string): Promise<ExceededBudget[]> {
    this.checkCanCount();
    const nowSeconds = this.now() / 1000;
    const stored = await this.storage.mget(this.budgets.map((budget) => this.keyOf(budget, caller, nowSeconds)));
    return this.budgets
      .filter((budget, position) => isReached(stored[position], budget.limit))
      .map((budget) => exceededAt(budget, nowSeconds));
  }

  /**
   * Counts one call against the caller's `toolCalls` budgets with an atomic increment each, after reading the others.
   * Once the call is over a budget that denies, what it counted is taken back and no later budget is touched. Rejects
   * where the storage cannot count, whatever the budgets count.
   */
  async reserveCall(caller: string): Promise<CallReservation> {
    this.checkCanCount();
    const nowSeconds = this.now() / 1000;
    const reservedKeys: string[] = [];
    const release = async () => {
      const results = await Promise.allSettled(reservedKeys.splice(0).map((key) => this.storage.incrBy(key, -1)));
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    };
    const readFirst = [
      ...this.budgets.filter((budget) => budget.counts === 'recordsChanged'),
      ...this.budgets.filter((budget) => budget.counts === 'toolCalls'),
    ];
    const exceeded: ExceededBudget[] = [];
    try {
      for (const budget of readFirst) {
        const key = this.keyOf(budget, caller, nowSeconds);
        if (!(await this.isOverWithCall(budget, key, reservedKeys))) continue;
        exceeded.push(exceededAt(budget, nowSeconds));
        if (budget.onExceeded === 'denied') {
          await release();
          break;
        }
      }
    } catch (error: unknown) {
      await release();
      throw error;
    }
    return { exceeded, release };
  }

  private checkCanCount(): void {
    if (!this.canCount) throw new StorageNotSupportedError('Counting for budgets', 'budgets.storage');
  }

  /** Whether the call leaves the caller over `budget`: a `toolCalls` one counts it first, adding its key to `reserved`. */
  private async isOverWithCall(budget: CodeCallBudget, key: string, reserved: string[]): Promise<boolean> {
    if (!(await admitsEntry(this.storage, this.maxEntries, key))) throw storeFullError();
    if (budget.counts === 'recordsChanged') return isReached(await this.storage.get(key), budget.limit);
    const countWithCall = await this.storage.incrBy(key, 1);
    reserved.push(key);
    await this.storage.extendTtl(key, budget.windowSeconds);
    return countWithCall > budget.limit;
  }

  /** Adds the records a call changed to the caller's `recordsChanged` budgets. */
  async addRecords(caller: string, count: number): Promise<void> {
    const nowSeconds = this.now() / 1000;
    const counting = this.budgets.filter((budget) => budget.counts === 'recordsChanged');
    await Promise.all(
      counting.map(async (budget) => {
        const key = this.keyOf(budget, caller, nowSeconds);
        await this.storage.incrBy(key, count);
        await this.storage.extendTtl(key, budget.windowSeconds);
      }),
    );
  }

  /** Whether a call already spent the grant named `grantKey`. */
  async isSpent(grantKey: string): Promise<boolean> {
    return this.storage.exists(spentKeyOf(grantKey));
  }

  /** Spends a grant that counts until `countsUntil` (epoch ms): the claimant, for the one claim that marked it first. */
  async claim(grantKey: string, countsUntil: number): Promise<string | undefined> {
    const ttlSeconds = Math.ceil((countsUntil - this.now()) / 1000);
    if (ttlSeconds <= 0) return undefined;
    const key = spentKeyOf(grantKey);
    if (!(await admitsEntry(this.storage, this.maxEntries, key))) throw storeFullError();
    const claimant = randomUUID();
    await this.storage.set(key, claimant, { ttlSeconds, ifNotExists: true });
    return (await this.storage.get(key)) === claimant && this.now() < countsUntil ? claimant : undefined;
  }

  /** Gives back a grant its claimant spent, while the marker is still that claimant's. */
  async release(grantKey: string, claimant: string): Promise<void> {
    await this.storage.deleteIfEquals(spentKeyOf(grantKey), claimant);
  }

  async onShutdown(): Promise<void> {
    await this.storage.disconnect();
  }

  /** The caller is hashed: a subject or session id never appears in a key. */
  private keyOf(budget: CodeCallBudget, caller: string, nowSeconds: number): string {
    return `${this.countsPrefix}${budget.name}:${sha256Hex(caller)}:${windowStartOf(budget, nowSeconds)}`;
  }
}

/** A `.` keeps the marker apart from every budget's keys, whose names have none. */
function spentKeyOf(grantKey: string): string {
  return `grant.spent:${sha256Hex(grantKey)}`;
}

/** Whether a stored count reached the limit; one that is not a number counts as reached. */
function isReached(stored: string | null | undefined, limit: number): boolean {
  const used = Number(stored ?? 0);
  return Number.isNaN(used) || used >= limit;
}

function exceededAt(budget: CodeCallBudget, nowSeconds: number): ExceededBudget {
  const windowEnd = windowStartOf(budget, nowSeconds) + budget.windowSeconds;
  return { budget, resetsInSeconds: Math.ceil(windowEnd - nowSeconds) };
}

function windowStartOf(budget: CodeCallBudget, nowSeconds: number): number {
  return Math.floor(nowSeconds / budget.windowSeconds) * budget.windowSeconds;
}

/** The store of budget counts: `this.get(CodeCallBudgetStoreToken)`, registered while `budgets` is set. */
export const CodeCallBudgetStoreToken = Symbol('plugin:codecall:budgets') as Reference<CodeCallBudgetStore>;
