import { getRunningTool } from '@frontmcp/sdk';

import { CachePluginConfigurationError } from './cache.errors';
import {
  appOfTool,
  generationKeysOfTarget,
  identifyCaller,
  type CallerSource,
  type InvalidationSource,
  type ValidatedInputs,
} from './cache.keys';
import { reasonOf } from './cache.store-outage';
import type { CacheInvalidation, CacheStoreInterface } from './cache.types';

/** Why an invalidation API refused to run: `invalidation` is off. */
export const INVALIDATION_OFF_MESSAGE =
  'CachePlugin invalidation is off: set CachePlugin.init({ invalidation: true }) to use this.cache.invalidate(), ' +
  'cache.tags and cache.invalidates.';

/** What an invalidation needs from the server: how long a renewed generation is kept, and the tools' inputs. */
export interface InvalidationSettings {
  /** Seconds a renewed generation is kept, or undefined for no expiry. */
  generationTtl(): number | undefined;
  validatedInputs: ValidatedInputs;
}

declare module '@frontmcp/sdk' {
  interface ExecutionContextBase {
    /** Invalidates cache entries before they expire. Only available when CachePlugin is installed. */
    readonly cache: CacheAccessor;
  }
}

/**
 * `this.cache` in a tool, resource, prompt or agent: invalidates cache entries before they expire. On Redis or
 * Upstash this holds for every server instance that shares the store.
 */
export class CacheAccessor {
  constructor(
    private readonly store: CacheStoreInterface,
    private readonly context: CallerSource & { flow?: unknown },
    /** Undefined when `invalidation` is off. */
    private readonly invalidation: InvalidationSettings | undefined,
  ) {}

  /**
   * Invalidate the entries of one or more targets: later calls no longer find them, and they expire unread.
   *
   * @throws CachePluginConfigurationError when the plugin's `invalidation` is off
   *
   * @example
   * ```typescript
   * await this.cache.invalidate({ tool: 'get_customer', input: { id } });
   * await this.cache.invalidate(['list_customers', { tag: `customer:${id}` }]);
   * ```
   */
  async invalidate(targets: CacheInvalidation | readonly CacheInvalidation[]): Promise<void> {
    if (!this.invalidation) throw new CachePluginConfigurationError(INVALIDATION_OFF_MESSAGE);
    const targetList = Array.isArray(targets) ? targets : [targets as CacheInvalidation];
    const source: InvalidationSource = {
      callerIdentity: identifyCaller(this.context)?.invalidatedWith[0],
      callingApp: callingAppOf(this.context.flow),
      validatedInputs: this.invalidation.validatedInputs,
    };
    const generationKeys = await generationKeysOfTargets(targetList, source);
    if (generationKeys.length === 0) return;
    try {
      await this.store.renewGenerations?.(generationKeys, this.invalidation.generationTtl());
    } catch (error) {
      throw reasonOf(error);
    }
  }
}

/** The generations the targets renew, each once. */
export async function generationKeysOfTargets(
  targets: readonly CacheInvalidation[],
  source: InvalidationSource,
): Promise<string[]> {
  const keysOfTargets = await Promise.all(targets.map((target) => generationKeysOfTarget(target, source)));
  return [...new Set(keysOfTargets.flat())];
}

/** The app of the running tool, else of the resource, prompt or agent the request's flow runs; undefined for none. */
function callingAppOf(flow: unknown): string | undefined {
  const tool = getRunningTool();
  if (tool) return appOfTool(tool.fullName, tool.name);
  const state = (flow as { state?: Record<string, { owner?: { id?: unknown } } | undefined> } | undefined)?.state;
  const owner = (state?.['resource'] ?? state?.['prompt'] ?? state?.['agent'])?.owner?.id;
  return typeof owner === 'string' ? owner : undefined;
}
