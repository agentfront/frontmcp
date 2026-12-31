import { Duty, type DutyRunContext, type FrontMcpLogger } from '@frontmcp/sdk';

import type { RememberServerOptions } from '../remember.types';
import { allOwnerIndexPattern, parseIndexEntry } from './remember-owner-index';
import type { RememberStoreInterface } from './remember-store.interface';

/** How often the sweep runs when `retention.sweepEvery` is not set. */
const DEFAULT_SWEEP_EVERY = '1h';

/** Deletes the values older than their scope's `retention`, by the index entries written beside them. */
export class RememberRetentionSweep {
  private readonly keyPrefix: string;

  constructor(
    private readonly store: RememberStoreInterface,
    private readonly config: RememberServerOptions,
    private readonly logger?: Pick<FrontMcpLogger, 'info' | 'warn'>,
  ) {
    this.keyPrefix = config.keyPrefix ?? 'remember:';
  }

  /** One sweep; resolves to how many values were deleted. */
  async sweep(now = Date.now(), signal?: AbortSignal): Promise<number> {
    const retention = this.config.retention ?? {};
    const { earlierKeyPrefix } = this.config;
    const indexKeys = await this.store.keys(allOwnerIndexPattern(this.keyPrefix));
    if (earlierKeyPrefix !== undefined)
      indexKeys.push(...(await this.store.keys(allOwnerIndexPattern(earlierKeyPrefix))));
    let deleted = 0;
    for (const indexKey of indexKeys) {
      if (signal?.aborted) break;
      const storedIndex = await this.store.getValue<unknown>(indexKey);
      const entry = parseIndexEntry(storedIndex);
      const maxAge = entry ? retention[entry.scope] : undefined;
      if (!entry || !maxAge || entry.createdAt + maxAge * 1000 > now) continue;
      if (await this.deleteUnlessReplaced(indexKey, storedIndex, entry.key)) deleted++;
    }
    if (deleted > 0) this.logger?.info(`Remember retention: deleted ${deleted} values past their retention`);
    return deleted;
  }

  /**
   * Deletes a value and its index entry unless a write replaced them since the index was read. Writes put the index
   * entry before the value, so an index entry unchanged after the value was read means the value read is the old one;
   * a store with `deleteIfEquals` then deletes each only while it still holds what was read.
   */
  private async deleteUnlessReplaced(indexKey: string, storedIndex: unknown, valueKey: string): Promise<boolean> {
    const storedValue = await this.store.getValue<unknown>(valueKey);
    if (!sameStored(await this.store.getValue<unknown>(indexKey), storedIndex)) return false;
    if (storedValue !== undefined) await this.deleteIfUnchanged(valueKey, storedValue);
    await this.deleteIfUnchanged(indexKey, storedIndex);
    return true;
  }

  private async deleteIfUnchanged(key: string, expected: unknown): Promise<void> {
    if (this.store.deleteIfEquals) await this.store.deleteIfEquals(key, expected);
    else await this.store.delete(key);
  }

  async run(context: DutyRunContext): Promise<void> {
    await this.sweep(Date.now(), context.signal);
  }
}

function sameStored(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The retention sweep as a `@Duty`, run every `retention.sweepEvery` in one process of the machine. */
export function retentionSweepDuty(every: number | string = DEFAULT_SWEEP_EVERY): typeof RememberRetentionSweep {
  class RememberRetentionDuty extends RememberRetentionSweep {}
  Duty({ name: 'remember-retention', every, scope: 'machine' })(RememberRetentionDuty);
  return RememberRetentionDuty;
}
