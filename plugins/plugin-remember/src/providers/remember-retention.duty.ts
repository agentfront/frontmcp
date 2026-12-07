import { Duty, type DutyRunContext, type FrontMcpLogger } from '@frontmcp/sdk';

import type { RememberPluginOptions } from '../remember.types';
import { allOwnerIndexPattern, readIndexEntry } from './remember-owner-index';
import type { RememberStoreInterface } from './remember-store.interface';

/** How often the sweep runs when `retention.sweepEvery` is not set. */
const DEFAULT_SWEEP_EVERY = '1h';

/** Deletes the values older than their scope's `retention`, by the index entries written beside them. */
export class RememberRetentionSweep {
  private readonly keyPrefix: string;

  constructor(
    private readonly store: RememberStoreInterface,
    private readonly config: RememberPluginOptions,
    private readonly logger?: Pick<FrontMcpLogger, 'info' | 'warn'>,
  ) {
    this.keyPrefix = config.keyPrefix ?? 'remember:';
  }

  /** One sweep; resolves to how many values were deleted. */
  async sweep(now = Date.now(), signal?: AbortSignal): Promise<number> {
    const retention = this.config.retention ?? {};
    let deleted = 0;
    for (const indexKey of await this.store.keys(allOwnerIndexPattern(this.keyPrefix))) {
      if (signal?.aborted) break;
      const entry = await readIndexEntry(this.store, indexKey);
      const maxAge = entry ? retention[entry.scope] : undefined;
      if (!entry || !maxAge || entry.createdAt + maxAge * 1000 > now) continue;
      await this.store.delete(entry.key);
      await this.store.delete(indexKey);
      deleted++;
    }
    if (deleted > 0) this.logger?.info(`Remember retention: deleted ${deleted} values past their retention`);
    return deleted;
  }

  async run(context: DutyRunContext): Promise<void> {
    await this.sweep(Date.now(), context.signal);
  }
}

/** The retention sweep as a `@Duty`, run every `retention.sweepEvery` in one process of the machine. */
export function retentionSweepDuty(every: number | string = DEFAULT_SWEEP_EVERY): typeof RememberRetentionSweep {
  class RememberRetentionDuty extends RememberRetentionSweep {}
  Duty({ name: 'remember-retention', every, scope: 'machine' })(RememberRetentionDuty);
  return RememberRetentionDuty;
}
