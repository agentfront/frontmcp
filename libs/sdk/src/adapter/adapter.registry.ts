import 'reflect-metadata';

import { tokenName, type Token } from '@frontmcp/di';

import {
  FrontMcpLogger,
  type AdapterEntry,
  type AdapterRecord,
  type AdapterRegistryInterface,
  type AdapterType,
} from '../common';
import { initAdapterIdentity } from '../common/dynamic/adapter-token';
import { DynamicAdapterNameError, RegistryDefinitionNotFoundError, RegistryGraphEntryNotFoundError } from '../errors';
import type ProviderRegistry from '../provider/provider.registry';
import { RegistryAbstract, type RegistryBuildMapResult } from '../regsitry';
import { AdapterInstance } from './adapter.instance';
import { adapterDiscoveryDeps, normalizeAdapter } from './adapter.utils';

export default class AdapterRegistry
  extends RegistryAbstract<AdapterInstance, AdapterRecord, AdapterType[]>
  implements AdapterRegistryInterface
{
  private logger?: FrontMcpLogger;

  constructor(providers: ProviderRegistry, list: AdapterType[]) {
    super('AdapterRegistry', providers, list, false);
    try {
      this.logger = providers.get(FrontMcpLogger);
    } catch {
      // Logger not available - optional dependency
    }
    this.logger?.debug(`AdapterRegistry: ${list.length} adapter(s) registered`);
    this.buildGraph();
    this.ready = this.initialize();
  }

  protected override buildMap(list: AdapterType[]): RegistryBuildMapResult<AdapterRecord> {
    const tokens = new Set<Token>();
    const defs = new Map<Token, AdapterRecord>();
    const graph = new Map<Token, Set<Token>>();
    const initRecords = new Map<Token, AdapterType>();

    for (const raw of list) {
      const rec = normalizeAdapter(raw);
      const provide = rec.provide;
      refuseDuplicateInitName(initRecords, provide, raw);
      tokens.add(provide);
      defs.set(provide, rec);
      graph.set(provide, new Set());
    }

    return { tokens, defs, graph };
  }

  protected buildGraph() {
    for (const token of this.tokens) {
      const rec = this.defs.get(token);
      if (!rec) {
        throw new RegistryDefinitionNotFoundError('AdapterRegistry', tokenName(token));
      }
      const deps = adapterDiscoveryDeps(rec);

      for (const d of deps) {
        // providers.get(d) throws ProviderNotAvailableError if not found
        this.providers.get(d);
        const graphEntry = this.graph.get(token);
        if (!graphEntry) {
          throw new RegistryGraphEntryNotFoundError('AdapterRegistry', tokenName(token));
        }
        graphEntry.add(d);
      }
    }
  }

  /** Instantiate adapters, run fetch/transform, and populate registries. */
  protected async initialize(): Promise<void> {
    const readyArr: Promise<void>[] = [];
    try {
      for (const token of this.tokens) {
        const rec = this.defs.get(token);
        if (!rec) {
          throw new RegistryDefinitionNotFoundError('AdapterRegistry', tokenName(token));
        }
        const deps = this.graph.get(token);
        if (!deps) {
          throw new RegistryGraphEntryNotFoundError('AdapterRegistry', tokenName(token));
        }

        const instance = new AdapterInstance(rec, deps, this.providers);

        this.instances.set(token, instance);
        readyArr.push(instance.ready);
        this.logger?.verbose(`AdapterRegistry: initialized adapter '${rec.metadata?.name ?? tokenName(token)}'`);
      }
      await Promise.all(readyArr);
    } catch (err) {
      // Every adapter settles and those that started stop again, so a failed start-up leaves none polling (#678).
      await Promise.allSettled(readyArr);
      this.dispose();
      throw err;
    }
    this.logger?.verbose(`AdapterRegistry: initialization complete (${this.instances.size} adapter(s))`);
  }

  getAdapters(): AdapterEntry[] {
    return [...this.instances.values()];
  }

  /** Stop the adapters' polling and update subscriptions; the owning scope calls it when disposed. */
  dispose(): void {
    for (const [token, instance] of this.instances) {
      try {
        instance.dispose();
      } catch (error) {
        const adapterName = instance.metadata?.name ?? tokenName(token);
        const reason = error instanceof Error ? error.message : String(error);
        this.logger?.warn(`AdapterRegistry: disposing adapter '${adapterName}' failed: ${reason}`);
      }
    }
  }
}

/**
 * Two `init()` records of one adapter class and name in one list: the second would replace the first, so the
 * server refuses them. The same record listed twice is one adapter, as it always was.
 */
function refuseDuplicateInitName(seen: Map<Token, AdapterType>, provide: Token, raw: AdapterType): void {
  const identity = initAdapterIdentity(provide);
  if (!identity) return;
  const earlier = seen.get(provide);
  if (earlier !== undefined && earlier !== raw) {
    const names = [...seen.keys()].flatMap((token) => {
      const other = initAdapterIdentity(token);
      return other && other.className === identity.className ? [other.name] : [];
    });
    throw new DynamicAdapterNameError(
      `Duplicate adapter name '${identity.name}' for ${identity.className}. ` +
        `Each adapter instance must have a unique name within the same adapter class. ` +
        `Already registered: [${names.join(', ')}]`,
    );
  }
  seen.set(provide, raw);
}
