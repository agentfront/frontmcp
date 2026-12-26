import 'reflect-metadata';

import {
  depsOfClass,
  hasAsyncWith,
  isClass,
  isPromise,
  ProviderKind,
  ProviderScope,
  tokenName,
  type Ctor,
  type ProviderInjectedRecord,
  type ProviderRecord,
  type Token,
} from '@frontmcp/di';

import {
  dutyMetadataOf,
  FrontMcpServer,
  workerMetadataOf,
  type ProviderEntry,
  type ProviderRegistryInterface,
  type ProviderType,
  type RegistryKind,
  type RegistryType,
  type ScopeEntry,
} from '../common';
import { shouldCacheProviders, type DistributedEnabled } from '../common/types/options/transport';
import { FrontMcpContext, validateSessionId } from '../context/frontmcp-context';
import { FRONTMCP_CONTEXT } from '../context/frontmcp-context.provider';
import {
  ContainerDisposedError,
  DependencyCycleError,
  InternalMcpError,
  InvalidDependencyScopeError,
  PluginDependencyError,
  ProviderConstructionError,
  ProviderDependencyError,
  ProviderNotAvailableError,
  ProviderNotInstantiatedError,
  ProviderNotRegisteredError,
  ProviderScopedAccessError,
  ProviderScopeMismatchError,
} from '../errors';
import { FrontMcpConfig } from '../front-mcp/front-mcp.tokens';
import { isManifestMode } from '../front-mcp/manifest-mode.flag';
import { refuseUnknownHooks } from '../hooks/entry-class-hooks';
import { RegistryAbstract, type RegistryBuildMapResult } from '../regsitry';
import { Scope } from '../scope';
import { STATELESS_SESSION_ID } from '../transport/transport.types';
import { type ContainerHandle } from './container-handle';
import {
  bootstrapProvider,
  DEFAULT_SHUTDOWN_HOOK_TIMEOUT_MS,
  endSessionOnProviders,
  lifecycleHooksOf,
  messageOf,
  outlasts,
  readyProviders,
  shutdownProviders,
  type BackgroundLifecycle,
  type LifecycleEntry,
  type LifecycleLogger,
  type SharedLifecycle,
} from './provider.lifecycle';
import { type ProviderViews } from './provider.types';
import {
  assertProviderScope,
  normalizeProvider,
  providerDiscoveryDeps,
  providerInvocationTokens,
} from './provider.utils';
import { opensStore, storeNotOpened } from './store.provider';

/**
 * Configuration options for ProviderRegistry.
 */
export interface ProviderRegistryOptions {
  /**
   * Distributed mode setting.
   * Controls provider caching behavior for serverless/distributed deployments.
   */
  distributedMode?: DistributedEnabled;
  /**
   * Override for provider session caching.
   * When undefined, defaults based on distributedMode setting; a registry with a parent and neither
   * option follows its parent's setting.
   */
  providerCaching?: boolean;
  /** How long each provider's `onShutdown()` may run; a registry with a parent and no value follows its parent. */
  shutdownHookTimeoutMs?: number;
  /**
   * The lifecycle bookkeeping of the tree, for the root registry: `createContainer()` keeps its own, and a server
   * started on the container shares it. A registry with a parent uses its parent's.
   */
  sharedLifecycles?: WeakMap<object, SharedLifecycle>;
  /** The container a server starts on (`@FrontMcp({ container })`); a registry with a parent follows its parent. */
  container?: ContainerHandle;
}

interface HierarchyDef {
  registry: ProviderRegistry;
  rec: ProviderRecord;
}

interface SessionProviderStore {
  /** Instances built without a context source, or for one that overrides nothing in this hierarchy. */
  providers: Map<Token, unknown>;
  /** Instances built for a context source whose tokens this hierarchy re-defines, kept apart per source. */
  bySource: Map<ProviderRegistryInterface, Map<Token, unknown>>;
  lastAccess: number;
}

export default class ProviderRegistry
  extends RegistryAbstract<ProviderEntry, ProviderRecord, ProviderType[], ProviderRegistry | undefined>
  implements ProviderRegistryInterface
{
  /** used to track which registry provided which token */
  private readonly providedBy: Map<Token, ProviderRegistry>;
  /**
   * Tokens merged into this registry on behalf of part of its subtree only (the providers a plugin
   * installed on one app derives from its options), by the registries whose subtree may resolve them.
   * Lookups made on this registry itself (the flows a scope runs) still see them.
   */
  private readonly visibleOnlyBelow = new Map<Token, Set<ProviderRegistry>>();
  /** topo order (deps first) */
  private order: Set<Token> = new Set();

  // /** scoped instance stores by key */
  // private scoped = new Map<string, Map<Token, any>>();

  private registries: Map<RegistryKind, Set<RegistryType>> = new Map();

  /** Session-scoped provider instance cache by sessionKey */
  private sessionStores: Map<string, SessionProviderStore> = new Map();

  /** Locks to prevent concurrent session builds (race condition prevention) */
  private sessionBuildLocks: Map<string, { promise: Promise<void>; resolve: () => void }> = new Map();

  /** Maximum number of sessions to cache (LRU eviction) */
  private static readonly MAX_SESSION_CACHE_SIZE = 10000;

  /** Session cache TTL in milliseconds (1 hour) */
  private static readonly SESSION_CACHE_TTL_MS = 3600000;

  /** Cleanup interval in milliseconds (1 minute) */
  private static readonly SESSION_CLEANUP_INTERVAL_MS = 60000;

  /** Handle for the session cleanup interval */
  private sessionCleanupInterval: ReturnType<typeof setInterval> | null = null;

  /** Whether session caching is enabled (disabled in distributed/serverless mode) */
  private readonly sessionCacheEnabled: boolean;

  /** The registries built below this one (an app's, a plugin's, an agent's), disposed with it. */
  private readonly childRegistries = new Set<ProviderRegistry>();

  /** Every GLOBAL instance with a lifecycle hook this registry holds, one another registry also holds included. */
  private readonly heldEntries: LifecycleEntry[] = [];
  /** The `@Duty` and `@Worker` lifecycles whose ready hooks run here, with the token each was built for. */
  private readonly backgroundEntries: Array<{ token: Token; lifecycle: BackgroundLifecycle }> = [];
  /** What `onReady()` runs on here, in build order: the instances built here, and on a container those it shares. */
  private readonly readyEntries: Array<{ entry: LifecycleEntry; borrowed: boolean; background: boolean }> = [];
  /** The container a server of this tree starts on. */
  readonly container?: ContainerHandle;
  /** Each instance's shared lifecycle in this tree: the first holder bootstraps and readies it, the last shuts it down. */
  private readonly sharedLifecycles: WeakMap<object, SharedLifecycle>;
  /** How long each shutdown hook may run (`lifecycle.shutdownHookTimeoutMs`), in ms. */
  readonly shutdownHookTimeoutMs: number;
  private readyHooksRun?: Promise<unknown[]>;
  private shutdownHooksRun?: Promise<void>;
  /** Whether {@link dispose} ran: what was built on this registry is gone. */
  isDisposed = false;

  constructor(
    list: ProviderType[],
    private readonly parentProviders?: ProviderRegistry,
    options?: ProviderRegistryOptions,
  ) {
    super('ProviderRegistry', parentProviders, list, false);

    this.providedBy = new Map();
    // A registry below another (an app's, a plugin's, an agent's) follows its parent unless configured itself
    const configured = options?.distributedMode !== undefined || options?.providerCaching !== undefined;
    this.sessionCacheEnabled =
      !configured && parentProviders
        ? parentProviders.sessionCacheEnabled
        : shouldCacheProviders(options?.distributedMode, options?.providerCaching);
    this.sharedLifecycles = parentProviders?.sharedLifecycles ?? options?.sharedLifecycles ?? new WeakMap();
    this.container = parentProviders?.container ?? options?.container;
    this.shutdownHookTimeoutMs =
      options?.shutdownHookTimeoutMs ?? parentProviders?.shutdownHookTimeoutMs ?? DEFAULT_SHUTDOWN_HOOK_TIMEOUT_MS;

    this.buildGraph();
    this.topoSort();
    // Joined only once its graph holds: a registry whose constructor throws is never disposed
    parentProviders?.childRegistries.add(this);

    this.ready = this.initialize();
  }

  getProviders(): ProviderEntry[] {
    return [...this.instances.values()] as const;
  }

  /* -------------------- Hierarchy helpers -------------------- */

  /** Walk up the registry chain to find a def for a token, as `requester` (where the lookup started) sees it. */
  private lookupDefInHierarchy(
    token: Token,
    requester: ProviderRegistry = this,
  ): { registry: ProviderRegistry; rec: ProviderRecord } | undefined {
    const rec = this.defs.get(token);
    if (rec && !this.hidesFrom(token, requester)) return { registry: this, rec };
    return this.providers?.lookupDefInHierarchy(token, requester);
  }

  /** Whether `token`, merged here for part of the subtree only, is out of `requester`'s reach. */
  private hidesFrom(token: Token, requester: ProviderRegistry): boolean {
    const roots = this.visibleOnlyBelow.get(token);
    if (!roots || requester === this) return false;
    for (const root of roots) {
      if (requester.isWithin(root)) return false;
    }
    return true;
  }

  /** Whether `root` is this registry or one of its ancestors. */
  private isWithin(root: ProviderRegistry): boolean {
    return this === root || (this.parentProviders?.isWithin(root) ?? false);
  }

  /** The ancestor of this registry (or itself) whose parent is `ancestor`; undefined when `ancestor` is not above it. */
  subtreeBelow(ancestor: ProviderRegistry): ProviderRegistry | undefined {
    if (this.parentProviders === ancestor) return this;
    return this.parentProviders?.subtreeBelow(ancestor);
  }

  /** Resolve a DEFAULT-scoped dependency from the hierarchy, enforcing scope & instantiation. */
  private resolveDefaultFromHierarchy(token: Token): any {
    const found = this.lookupDefInHierarchy(token);
    if (!found) throw new ProviderNotRegisteredError(tokenName(token), 'not registered in hierarchy');
    const { registry, rec } = found;
    const sc = registry.getProviderScope(rec);
    if (sc !== ProviderScope.GLOBAL) {
      const scName = ProviderScope[sc];
      throw new ProviderScopeMismatchError(tokenName(token), scName, registry.constructor.name);
    }
    const inst = registry.instances.get(token);
    if (inst === undefined) {
      throw new ProviderNotInstantiatedError(tokenName(token), 'DEFAULT', registry.constructor.name);
    }
    return inst;
  }

  /* -------------------- Build phase -------------------- */

  protected override buildMap(list: ProviderType[]): RegistryBuildMapResult<ProviderRecord> {
    const tokens = new Set<Token>();
    const defs = new Map<Token, ProviderRecord>();
    const graph = new Map<Token, Set<Token>>();

    for (const raw of list) {
      const rec = normalizeProvider(raw);
      const provide = rec.provide;
      tokens.add(provide);
      defs.set(provide, rec);
      graph.set(provide, new Set());
    }

    return { tokens, defs, graph };
  }

  protected buildGraph() {
    for (const token of this.tokens) {
      const rec = this.defs.get(token)!;
      const deps = this.discoveryDeps(rec);

      for (const d of deps) {
        const isLocal = this.tokens.has(d);
        const up = isLocal ? undefined : this.lookupDefInHierarchy(d);

        if (!isLocal && !up) {
          throw new ProviderDependencyError(
            `Provider ${tokenName(token)} depends on ${tokenName(d)}, which is not registered (local or parent).`,
          );
        }

        this.assertDependencyScope(token, rec, d);

        // Only wire local -> local edges in our local graph; parent deps are external to this DAG.
        if (isLocal) this.graph.get(token)!.add(d);
      }
    }
  }

  /** A DEFAULT-scoped provider cannot depend on a scoped one, here or in a parent registry: it would keep one caller's instance. */
  private assertDependencyScope(token: Token, rec: ProviderRecord, dependency: Token): void {
    if (this.getProviderScope(rec) !== ProviderScope.GLOBAL) return;
    const local = this.defs.get(dependency);
    const up = local ? undefined : this.lookupDefInHierarchy(dependency);
    const depScope = local ? this.getProviderScope(local) : up && up.registry.getProviderScope(up.rec);
    if (depScope === undefined || depScope === ProviderScope.GLOBAL) return;
    throw new InvalidDependencyScopeError(
      `Invalid dependency: DEFAULT-scoped provider ${tokenName(token)} cannot depend on scoped provider ${tokenName(
        dependency,
      )}.`,
    );
  }

  protected topoSort() {
    const WHITE = 0,
      GRAY = 1,
      BLACK = 2;
    const color = new Map<Token, number>();
    const order: Set<Token> = new Set();
    const path: Token[] = [];

    const dfs = (n: Token) => {
      color.set(n, GRAY);
      path.push(n);
      for (const dep of this.graph.get(n) ?? []) {
        const c = color.get(dep) ?? WHITE;
        if (c === GRAY) {
          const idx = path.findIndex((p) => p === dep);
          const cycle = [...path.slice(idx), dep].map((t) => tokenName(t)).join(' -> ');
          throw new DependencyCycleError(cycle);
        }
        if (c === WHITE) dfs(dep);
      }
      color.set(n, BLACK);
      order.add(n);
      path.pop();
    };

    for (const n of this.graph.keys()) if ((color.get(n) ?? WHITE) === WHITE) dfs(n);
    this.order = order;
  }

  /** Incremental instantiation for DEFAULT providers.
   *  - Skips already-built singletons unless force:true.
   *  - Can limit to a subset via onlyTokens.
   */
  protected async initialize(opts?: { force?: boolean; onlyTokens?: Iterable<Token> }) {
    const force = !!opts?.force;
    const only = opts?.onlyTokens ? new Set(opts.onlyTokens) : null;

    for (const token of this.order) {
      const rec = this.defs.get(token)!;
      if (this.getProviderScope(rec) !== ProviderScope.GLOBAL) continue;

      if (only && !only.has(token)) continue;
      if (!force && this.instances.has(token)) continue;

      if (force && this.instances.has(token)) {
        this.instances.delete(token);
      }

      try {
        await this.initiateOne(token, rec);
      } catch (e: any) {
        const msg = e?.message ?? e;
        // Use safe logging to avoid Node.js 24 util.inspect bug with Zod errors
        console.error(`Failed instantiating:`, msg);
        throw new ProviderConstructionError(tokenName(token), e instanceof Error ? e : msg);
      }
      await this.bootstrapBuilt(token);
    }

    // Start background session cleanup after initialization
    // This ensures expired sessions are periodically cleaned up (TTL enforcement)
    // Only start for scope-level registries (those with parentProviders) since
    // SESSION providers are stored in scope registries, not the global registry
    if (this.parentProviders) {
      this.startSessionCleanup();
    }
  }

  /** Run `onBootstrap()` on the instance just built for `token`, and keep it for the ready and shutdown phases. */
  private async bootstrapBuilt(token: Token): Promise<void> {
    const built = this.instances.get(token);
    const background = await this.backgroundLifecycleOf(built);
    const instance = lifecycleHooksOf(background ?? built);
    if (!instance || this.heldEntries.some((held) => held.instance === instance)) return;
    const entry = { token, instance };
    const shared = this.sharedLifecycles.get(instance);
    // A container disposed while this server was built has shut its instances down: none is taken after that
    const borrowed = !!shared && !!this.container?.owned.has(instance);
    if (borrowed && this.container?.disposed) throw new ContainerDisposedError();
    const lifecycle = shared ?? { holders: 0, bootstrapped: bootstrapProvider(entry) };
    if (!shared) this.sharedLifecycles.set(instance, lifecycle);
    lifecycle.holders++;
    await lifecycle.bootstrapped;
    if (!shared && background) this.backgroundEntries.push({ token, lifecycle: background });
    // On a container every holder readies through its one `onReady()` run, whoever built the instance
    if (!shared || this.container) this.readyEntries.push({ entry, borrowed, background: !!background });
    this.heldEntries.push(entry);
  }

  /** The lifecycle hooks of the instances this registry holds, its `@Duty` and `@Worker` lifecycles included. */
  heldLifecycles(): readonly object[] {
    return this.heldEntries.map(({ instance }) => instance);
  }

  /**
   * A `@Duty` or `@Worker` instance's lifecycle, which starts it on `onReady()`; their runtimes load only when one is
   * built.
   */
  private async backgroundLifecycleOf(built: unknown): Promise<BackgroundLifecycle | undefined> {
    if (typeof built !== 'object' || built === null) return undefined;
    const duty = dutyMetadataOf(built);
    if (duty) {
      const { dutyLifecycleOf } = await import('../duty/duty.lifecycle.js');
      return dutyLifecycleOf(built, duty, this);
    }
    const worker = workerMetadataOf(built);
    if (!worker) return undefined;
    const { workerLifecycleOf } = await import('../worker/worker.lifecycle.js');
    return workerLifecycleOf(built, worker, this);
  }

  /** Whether `runReadyHooks()` was called: it does not run the `onReady()` of a provider added after that. */
  get readyHooksStarted(): boolean {
    return this.readyHooksRun !== undefined;
  }

  /**
   * Run `onReady()` on the providers built here, then on those of the registries below, in build order; once. Resolves
   * to what the hooks that failed threw.
   */
  runReadyHooks(logger: LifecycleLogger): Promise<unknown[]> {
    this.readyHooksRun ??= this.readyHereAndBelow(logger);
    return this.readyHooksRun;
  }

  /**
   * Run `onSessionEnd(sessionId)` on the providers held by the registries above (the server's), here, and in the
   * registries below (apps, plugins), each instance once, each within `lifecycle.shutdownHookTimeoutMs`. A hook that
   * throws is logged, and the others still run.
   */
  async runSessionEndHooks(sessionId: string, logger: LifecycleLogger): Promise<void> {
    const seen = new Set<object>();
    const entries: LifecycleEntry[] = [];
    const take = (registry: ProviderRegistry): void => {
      for (const entry of registry.heldEntries) {
        if (typeof entry.instance.onSessionEnd !== 'function' || seen.has(entry.instance)) continue;
        seen.add(entry.instance);
        entries.push(entry);
      }
    };
    const ancestors: ProviderRegistry[] = [];
    for (let parent = this.parentProviders; parent; parent = parent.parentProviders) ancestors.unshift(parent);
    ancestors.forEach(take);
    const collect = (registry: ProviderRegistry): void => {
      take(registry);
      for (const child of registry.childRegistries) collect(child);
    };
    collect(this);
    await endSessionOnProviders(entries, sessionId, this.shutdownHookTimeoutMs, logger);
  }

  /** Run `onShutdown()` on the providers of the registries below, then on those built here, in reverse order; once. */
  runShutdownHooks(logger: LifecycleLogger): Promise<void> {
    this.shutdownHooksRun ??= this.shutdownBelowAndHere(logger);
    return this.shutdownHooksRun;
  }

  private async readyHereAndBelow(logger: LifecycleLogger): Promise<unknown[]> {
    const failures = await this.readyInBuildOrder(logger);
    for (const child of [...this.childRegistries]) failures.push(...(await child.runReadyHooks(logger)));
    return failures;
  }

  /**
   * Run `onReady()` on the providers held here in build order, so each after those it depends on. On a container, an
   * instance is readied by the first server holding it that serves, and the others wait for that run; the `@Duty` and
   * `@Worker` providers of a container that runs its background work itself are left as they are. Resolves to what
   * this server's runs threw.
   */
  private async readyInBuildOrder(logger: LifecycleLogger): Promise<unknown[]> {
    const container = this.container;
    const failures: unknown[] = [];
    for (const { entry, borrowed, background } of this.readyEntries) {
      if (!container) {
        failures.push(...(await readyProviders([entry], logger)));
        continue;
      }
      if (borrowed && background && container.backgroundStarted) continue;
      const running = container.readied.get(entry.instance);
      if (running) {
        await running;
        continue;
      }
      const readying = readyProviders([entry], logger);
      container.readied.set(entry.instance, readying);
      failures.push(...(await readying));
    }
    return failures;
  }

  /** Stop the `@Duty` and `@Worker` work readied here, without their hooks; throws at the first stop to time out. */
  async stopBackgroundWork(logger: LifecycleLogger): Promise<void> {
    const timeoutMs = this.shutdownHookTimeoutMs;
    for (const { token, lifecycle } of this.backgroundEntries) {
      const stillStopping = await outlasts(() => lifecycle.stopBackground(), timeoutMs);
      if (!stillStopping) continue;
      const message = `Provider "${tokenName(token)}" did not stop its background work within ${timeoutMs} ms`;
      logger.warn(message);
      throw new InternalMcpError(message, 'BACKGROUND_STOP_TIMEOUT');
    }
  }

  /** Start again what `stopBackgroundWork()` stopped, each once its stop ended, unawaited; logs the failures. */
  resumeBackgroundWork(logger: LifecycleLogger): void {
    for (const { token, lifecycle } of this.backgroundEntries) {
      void lifecycle.resumeBackground().catch((error: unknown) => {
        logger.error(`Provider "${tokenName(token)}" failed to start again: ${messageOf(error)}`);
      });
    }
  }

  private async shutdownBelowAndHere(logger: LifecycleLogger): Promise<void> {
    for (const child of [...this.childRegistries].reverse()) await child.runShutdownHooks(logger);
    const lastHeld = this.heldEntries.filter((entry) => this.releaseLifecycleHold(entry.instance));
    await shutdownProviders(lastHeld, this.shutdownHookTimeoutMs, logger);
  }

  /** Release this registry's hold on `instance`; true when no other registry of the tree still holds it. */
  private releaseLifecycleHold(instance: object): boolean {
    const lifecycle = this.sharedLifecycles.get(instance);
    if (!lifecycle) return true;
    lifecycle.holders--;
    return lifecycle.holders === 0;
  }

  /* -------------------- Views & session stores -------------------- */

  /** Return the live singleton map as a read-only view. No copying. */
  getAllSingletons(): ReadonlyMap<Token, unknown> {
    return this.instances; // exposed as ReadonlyMap in the type
  }

  /**
   * The CONTEXT-scoped providers defined here whose class is known before any instance exists, so the hooks their
   * class declares can be registered. A factory builds the class in `provide`; one without is read once it built its
   * instance (`refuseUnknownHooks`).
   */
  getContextScopedClasses(): Array<{ token: Token; cls: Ctor<unknown> }> {
    const out: Array<{ token: Token; cls: Ctor<unknown> }> = [];
    for (const [token, rec] of this.defs) {
      if (this.getProviderScope(rec) !== ProviderScope.CONTEXT) continue;
      const cls: unknown =
        rec.kind === ProviderKind.CLASS
          ? rec.useClass
          : rec.kind === ProviderKind.VALUE
            ? (rec.useValue as object | null | undefined)?.constructor
            : rec.provide;
      if (isClass(cls)) out.push({ token, cls: cls as Ctor<unknown> });
    }
    return out;
  }

  /** What each value and factory defined here gave by the end of startup: a CONTEXT-scoped factory gives nothing yet. */
  getProvidedInstances(): Array<{ token: Token; instance: unknown }> {
    const out: Array<{ token: Token; instance: unknown }> = [];
    for (const [token, rec] of this.defs) {
      if (rec.kind === ProviderKind.VALUE) out.push({ token, instance: rec.useValue });
      if (rec.kind !== ProviderKind.FACTORY || this.getProviderScope(rec) === ProviderScope.CONTEXT) continue;
      out.push({ token, instance: this.instances.get(token) });
    }
    return out;
  }

  discoveryDeps(rec: ProviderRecord): Token[] {
    // A factory's dependencies registered here or in a parent registry, so their scope is checked too
    const registered = {
      has: (token: Token) => this.tokens.has(token) || this.lookupDefInHierarchy(token) !== undefined,
    };
    return providerDiscoveryDeps(rec, registered, (k, phase) => depsOfClass(k, phase));
  }

  invocationTokens(_token: Token, rec: ProviderRecord): Token[] {
    return providerInvocationTokens(rec, (k, phase) => depsOfClass(k, phase));
  }

  getProviderScope(rec: ProviderRecord): ProviderScope {
    return rec.metadata?.scope ?? ProviderScope.GLOBAL;
  }

  getScope(): ScopeEntry {
    return this.getActiveScope();
  }

  /* -------------------- Instantiation -------------------- */

  private async withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    if (ms <= 0 || !Number.isFinite(ms)) return p;
    let timer: any;
    try {
      const tm = new Promise<never>(
        (_, rej) => (timer = setTimeout(() => rej(new Error(`Timeout after ${ms}ms: ${label}`)), ms)),
      );
      return await Promise.race([p, tm]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async resolveFactoryArg(t: Token, store: Map<Token, any>, scopeKey?: string): Promise<any> {
    // A factory that injects ProviderRegistry gets the registry that builds it.
    if (t === ProviderRegistry) return this;
    if (store.has(t)) return store.get(t);
    if (this.instances.has(t)) return this.instances.get(t);

    // Local def?
    const rec = this.defs.get(t as any);
    if (rec) {
      const sc = this.getProviderScope(rec);
      if (sc === ProviderScope.GLOBAL) {
        if (!this.instances.has(t)) {
          throw new ProviderNotInstantiatedError(tokenName(t), 'DEFAULT');
        }
        return this.instances.get(t);
      } else {
        await this.buildIntoStore(t, rec, store, scopeKey);
        return store.get(t);
      }
    }

    // Parent def?
    const up = this.lookupDefInHierarchy(t);
    if (up) {
      const sc = up.registry.getProviderScope(up.rec);
      if (sc === ProviderScope.GLOBAL) {
        const inst = up.registry.instances.get(t);
        if (inst === undefined) {
          throw new ProviderNotInstantiatedError(tokenName(t), 'DEFAULT', 'parent');
        }
        return inst;
      } else {
        await up.registry.buildIntoStore(t, up.rec, store, scopeKey);
        return store.get(t);
      }
    }

    // Constructable fallback (non-DI)
    if (isClass(t)) {
      if (hasAsyncWith(t)) {
        const out = (t as any).with();
        return isPromise(out) ? await this.withTimeout(out, this.asyncTimeoutMs, `${t.name}.with(...)`) : out;
      }
      const instance = new (t as Ctor<any>)();
      const init = (instance as any)?.init;
      if (typeof init === 'function') {
        const ret = init.call(instance);
        if (isPromise(ret)) await this.withTimeout(ret, this.asyncTimeoutMs, `${t.name}.init()`);
      }
      return instance;
    }

    throw new ProviderNotRegisteredError(tokenName(t), 'not registered in hierarchy and not constructable');
  }

  /** Whether the server boots only to be read by a build (`createForManifest()`), which opens no store. */
  private bootsForBuild(): boolean {
    const config = this.lookupDefInHierarchy(FrontMcpConfig)?.rec;
    return (
      config?.kind === ProviderKind.VALUE &&
      typeof config.useValue === 'object' &&
      config.useValue !== null &&
      isManifestMode(config.useValue)
    );
  }

  /** Build a single DEFAULT-scoped singleton (used by incremental instantiating). */
  private async initiateOne(token: Token, rec: ProviderRecord): Promise<void> {
    switch (rec.kind) {
      case ProviderKind.VALUE: {
        this.instances.set(token, (rec as any).useValue);
        return;
      }
      case ProviderKind.FACTORY: {
        if (opensStore(rec.useFactory) && this.bootsForBuild()) {
          this.instances.set(token, storeNotOpened(rec.metadata?.name ?? tokenName(token)) as ProviderEntry);
          return;
        }
        const deps = this.invocationTokens(token, rec);
        const args: any[] = [];
        for (const d of deps) args.push(await this.resolveFactoryArg(d, this.instances));
        const out = (rec as any).useFactory(...args);
        const val = isPromise(out)
          ? await this.withTimeout(out, this.asyncTimeoutMs, `${tokenName(token)}.useFactory(...)`)
          : out;
        this.instances.set(token, val);
        return;
      }
      case ProviderKind.CLASS: {
        const depTokens = this.invocationTokens(token, rec);
        const deps = depTokens.map((t) => this.resolveDefaultFromHierarchy(t));
        const klass = (rec as any).useClass;
        if (hasAsyncWith(klass)) {
          const out = (klass as any).with(...deps);
          const val = isPromise(out)
            ? await this.withTimeout(out, this.asyncTimeoutMs, `${klass.name}.with(...)`)
            : out;
          this.instances.set(token, val);
        } else {
          const instance = new (klass as Ctor<any>)(...deps);
          const init = (instance as any)?.init;
          if (typeof init === 'function') {
            const ret = init.call(instance);
            if (isPromise(ret)) await this.withTimeout(ret, this.asyncTimeoutMs, `${klass.name}.init()`);
          }
          this.instances.set(token, instance);
        }
        return;
      }
      case ProviderKind.CLASS_TOKEN: {
        const depTokens = this.invocationTokens(token, rec);
        const deps = depTokens.map((t) => this.resolveDefaultFromHierarchy(t));
        const klass = (rec as any).provide;
        if (hasAsyncWith(klass)) {
          const out = (klass as any).with(...deps);
          const val = isPromise(out)
            ? await this.withTimeout(out, this.asyncTimeoutMs, `${klass.name}.with(...)`)
            : out;
          this.instances.set(token, val);
        } else {
          const instance = new (klass as Ctor<any>)(...deps);
          const init = (instance as any)?.init;
          if (typeof init === 'function') {
            const ret = init.call(instance);
            if (isPromise(ret)) await this.withTimeout(ret, this.asyncTimeoutMs, `${klass.name}.init()`);
          }
          this.instances.set(token, instance);
        }
        return;
      }
    }
  }

  // Build a registered provider into the given scoped store (recursive for scoped deps).
  private async buildIntoStore(
    token: Token,
    rec: ProviderRecord,
    store: Map<Token, any>,
    scopeKey?: string,
    injectedDeps?: any[],
  ): Promise<void> {
    if (store.has(token)) return;

    try {
      switch (rec.kind) {
        case ProviderKind.VALUE: {
          store.set(token, (rec as any).useValue);
          return;
        }
        case ProviderKind.FACTORY: {
          const deps = this.invocationTokens(token, rec);
          const args: any[] = [];
          for (const d of deps) args.push(await this.resolveFactoryArg(d, store, scopeKey));
          const out = (rec as any).useFactory(...args);
          const val = isPromise(out)
            ? await this.withTimeout(out, this.asyncTimeoutMs, `${tokenName(token)}.useFactory(...)`)
            : out;
          // One it was given has its hooks from the provider it is of
          if (!args.includes(val)) refuseUnknownHooks(rec, val);
          store.set(token, val);
          return;
        }
        case ProviderKind.CLASS: {
          const depsTokens = this.invocationTokens(token, rec);
          const deps: any[] = [];
          for (const d of depsTokens) deps.push(await this.resolveManagedForClass(d, store, scopeKey));
          const klass = (rec as any).useClass as Ctor<any>;
          if (hasAsyncWith(klass)) {
            const out = (klass as any).with(...deps);
            const val = isPromise(out)
              ? await this.withTimeout(out, this.asyncTimeoutMs, `${klass.name}.with(...)`)
              : out;
            store.set(token, val);
          } else {
            const instance = new (klass as Ctor<any>)(...deps);
            const init = (instance as any)?.init;
            if (typeof init === 'function') {
              const ret = init.call(instance);
              if (isPromise(ret)) await this.withTimeout(ret, this.asyncTimeoutMs, `${klass.name}.init()`);
            }
            store.set(token, instance);
          }
          return;
        }
        case ProviderKind.CLASS_TOKEN: {
          const depsTokens = this.invocationTokens(token, rec);
          const deps: any[] = injectedDeps ?? [];
          for (const d of depsTokens) deps.push(await this.resolveManagedForClass(d, store, scopeKey));
          const klass = (rec as any).provide as Ctor<any>;
          if (hasAsyncWith(klass)) {
            const out = (klass as any).with(...deps);
            const val = isPromise(out)
              ? await this.withTimeout(out, this.asyncTimeoutMs, `${klass.name}.with(...)`)
              : out;
            store.set(token, val);
          } else {
            const instance = new (klass as Ctor<any>)(...deps);
            const init = (instance as any)?.init;
            if (typeof init === 'function') {
              const ret = init.call(instance);
              if (isPromise(ret)) await this.withTimeout(ret, this.asyncTimeoutMs, `${klass.name}.init()`);
            }
            store.set(token, instance);
          }
          return;
        }
      }
    } catch (e: any) {
      const msg = e?.message ?? e;
      // Use safe logging to avoid Node.js 24 util.inspect bug with Zod errors
      console.error(`Failed constructing:`, msg);
      throw new ProviderConstructionError(tokenName(token), e instanceof Error ? e : msg, 'scoped');
    }
  }

  // Ensure managed dependency value for CLASS/CLASS_TOKEN providers:
  // prefer scoped store, then singleton; recursively build scoped deps.
  // If not local, climb the hierarchy and either read DEFAULT instance or build scoped into this store.
  private async resolveManagedForClass(d: Token, store: Map<Token, any>, scopeKey?: string): Promise<any> {
    if (store.has(d)) return store.get(d);
    if (this.instances.has(d)) return this.instances.get(d);

    // Local DI?
    const depRec = this.defs.get(d as any);
    if (depRec) {
      const sc = this.getProviderScope(depRec);
      if (sc === ProviderScope.GLOBAL) {
        const v = this.instances.get(d);
        if (v === undefined) throw new ProviderNotInstantiatedError(tokenName(d), 'DEFAULT');
        return v;
      } else {
        await this.buildIntoStore(d, depRec, store, scopeKey);
        return store.get(d);
      }
    }

    // Parent DI?
    const up = this.lookupDefInHierarchy(d);
    if (up) {
      const sc = up.registry.getProviderScope(up.rec);
      if (sc === ProviderScope.GLOBAL) {
        const v = up.registry.instances.get(d);
        if (v === undefined) throw new ProviderNotInstantiatedError(tokenName(d), 'DEFAULT', 'parent');
        return v;
      } else {
        await up.registry.buildIntoStore(d, up.rec, store, scopeKey);
        return store.get(d);
      }
    }

    throw new ProviderNotInstantiatedError(tokenName(d));
  }

  get<T>(token: Token<T>): T {
    return this.getFor(token, this);
  }

  /** Whether `get(token)` reads `token` from a GLOBAL provider of this registry or one above it. */
  providesGlobal(token: Token): boolean {
    return this.providesGlobalFor(token, this);
  }

  private providesGlobalFor(token: Token, requester: ProviderRegistry): boolean {
    const visible = !this.hidesFrom(token, requester);
    if (visible && this.instances.has(token)) return true;
    const rec = visible ? this.defs.get(token) : undefined;
    if (rec) return this.getProviderScope(rec) === ProviderScope.GLOBAL;
    return this.providers?.providesGlobalFor(token, requester) ?? false;
  }

  private getFor<T>(token: Token<T>, requester: ProviderRegistry): T {
    const visible = !this.hidesFrom(token, requester);
    if (visible && this.instances.has(token)) return this.instances.get(token) as T;

    const rec = visible ? this.defs.get(token) : undefined;
    if (rec && this.getProviderScope(rec) !== ProviderScope.GLOBAL) {
      const scName = ProviderScope[this.getProviderScope(rec)];
      throw new ProviderScopedAccessError(tokenName(token), scName);
    }

    // bubble to parent
    if (this.providers) return this.providers.getFor<T>(token, requester);

    throw new ProviderNotAvailableError(tokenName(token), 'not found in local or parent registries');
  }

  // noinspection JSUnusedGlobalSymbols
  addRegistry<T extends RegistryKind>(type: T, value: RegistryType[T]) {
    let registry = this.registries.get(type);
    if (!registry) {
      this.registries.set(type, new Set());
      registry = this.registries.get(type);
    }
    registry!.add(value as any);
  }

  getRegistries<T extends RegistryKind>(type: T): RegistryType[T][] {
    return [...(this.registries.get(type) ?? [])] as any;
  }

  getHooksRegistry() {
    return this.getRegistries('HookRegistry')[0];
  }

  // noinspection JSUnusedGlobalSymbols
  getScopeRegistry() {
    return this.getRegistries('ScopeRegistry')[0]!;
  }

  /** bootstrap helper: resolve a dependency usable during app bootstrap (must be GLOBAL). */
  async resolveBootstrapDep(t: Token): Promise<any> {
    if (this.instances.has(t)) return this.instances.get(t);
    if (this.registries.has(t as RegistryKind)) return this.registries.get(t as RegistryKind);

    const found = this.lookupDefInHierarchy(t);
    if (found) {
      const { registry, rec } = found;
      const sc = registry.getProviderScope(rec);
      if (sc !== ProviderScope.GLOBAL)
        throw new PluginDependencyError(`Plugin dependency ${tokenName(t)} must be DEFAULT-scoped at bootstrap`);
      const v = registry.instances.get(t);
      if (v === undefined)
        throw new PluginDependencyError(`Plugin dependency ${tokenName(t)} (DEFAULT scope) is not instantiated`);
      return v;
    }
    throw new PluginDependencyError(`Cannot resolve plugin dependency ${tokenName(t)} (local or parent)`);
  }

  /** Lightweight, synchronous resolver for app-scoped DI.
   *  - If `cls` is a registered DEFAULT provider token, returns the singleton (must be instantiated).
   *  - If `cls` is SCOPED in DI, throws (use getScoped/buildViews instead).
   *  - Otherwise, if `cls` is a constructable class not registered in DI, returns `new cls()`.
   *    If it defines a synchronous init(), it will be invoked (async init() is NOT awaited).
   */
  resolve<T>(cls: any): T {
    // 1) If it's a registered token (local or parent), handle via DI rules
    const found = this.lookupDefInHierarchy(cls as any);
    if (found) {
      const { registry, rec } = found;
      const sc = registry.getProviderScope(rec);
      if (sc !== ProviderScope.GLOBAL) {
        const scName = ProviderScope[sc];
        throw new ProviderScopedAccessError(tokenName(cls), scName);
      }
      if (!registry.instances.has(cls)) {
        throw new ProviderNotInstantiatedError(tokenName(cls), 'DEFAULT', 'Call providers.instantiate() first');
      }
      return registry.instances.get(cls) as T;
    }

    // 2) Not a registered token — best-effort construct (for tools/hooks/wrappers)
    if (isClass(cls)) {
      const instance = new (cls as Ctor<any>)();

      // Call sync init() if present (do NOT await)
      const init = (instance as any)?.init;
      if (typeof init === 'function') {
        // If someone accidentally made init async here, we intentionally do NOT await to keep it sync.
        init.call(instance);
      }

      return instance as T;
    }

    // 3) Unsupported token type
    throw new ProviderNotRegisteredError(
      tokenName(cls),
      'not a registered DEFAULT provider and not a constructable class',
    );
  }

  /**
   * Copy provider definitions (and GLOBAL instances) another registry built into this one.
   *
   * @param visibleBelow - Merge them for this registry's own lookups (the flows a scope runs) and for
   *   `visibleBelow`'s subtree only: other registries below this one resolve them as if they were not
   *   here. A plugin installed on one app passes its app, so another app's tools, resources and
   *   prompts cannot resolve the providers it contributes. A definition merged without this
   *   restriction (a server-level plugin's) is kept and stays visible to every registry below.
   */
  mergeFromRegistry(
    providedBy: ProviderRegistry,
    exported: {
      token: Token<unknown>;
      def: ProviderRecord;
      /** Instance may be undefined for CONTEXT-scoped providers (built per-request) */
      instance: ProviderEntry | undefined;
    }[],
    visibleBelow?: ProviderRegistry,
  ) {
    for (const { token, def, instance } of exported) {
      if (visibleBelow) {
        // Never narrow a definition every registry below already resolves.
        if (this.defs.has(token) && !this.visibleOnlyBelow.has(token)) continue;
        const roots = this.visibleOnlyBelow.get(token) ?? new Set<ProviderRegistry>();
        roots.add(visibleBelow);
        this.visibleOnlyBelow.set(token, roots);
      } else {
        this.visibleOnlyBelow.delete(token);
      }
      // Use default GLOBAL scope when scope is not explicitly set (undefined)
      // This matches the behavior in getProviderScope() and resolveFromViews()
      const scope = def.metadata.scope ?? ProviderScope.GLOBAL;
      if (scope === ProviderScope.GLOBAL && instance !== undefined) {
        this.instances.set(token, instance);
      }
      this.defs.set(token, def);
      this.providedBy.set(token, providedBy);
    }
  }

  /**
   * Used by plugins to get the exported provider definitions.
   */
  getProviderInfo(token: Token<unknown>) {
    const def = this.defs.get(token);
    if (!def)
      throw new ProviderNotRegisteredError(
        tokenName(token),
        'not a registered DEFAULT provider and not a constructable class',
      );
    // Instance may be undefined for CONTEXT-scoped providers (built per-request, not at init)
    const instance = this.instances.get(token);
    return {
      token,
      def,
      instance,
    };
  }

  injectProvider(injected: Omit<ProviderInjectedRecord, 'kind'>) {
    const rec: ProviderInjectedRecord = {
      ...injected,
      kind: ProviderKind.INJECTED,
    };
    assertProviderScope(rec);
    this.tokens.add(rec.provide);
    this.defs.set(rec.provide, rec);
    this.graph.set(rec.provide, new Set());
    this.instances.set(rec.provide, rec.value);
  }

  async addDynamicProviders(dynamicProviders: ProviderType[]) {
    // Normalize ProviderType[] to ProviderRecord[] before instantiation
    const normalized = dynamicProviders.map((p) => normalizeProvider(p));

    // Register all providers in the graph first
    for (const rec of normalized) {
      const provide = rec.provide;
      this.tokens.add(provide);
      this.defs.set(provide, rec);
      if (!this.graph.has(provide)) {
        this.graph.set(provide, new Set());
      }
      // Add edges for dependencies
      const deps = this.discoveryDeps(rec);
      for (const d of deps) {
        if (this.tokens.has(d)) {
          this.graph.get(provide)!.add(d);
        }
      }
    }
    // Once all of them are registered, so one may depend on another added with it
    for (const rec of normalized) {
      for (const d of this.discoveryDeps(rec)) this.assertDependencyScope(rec.provide, rec, d);
    }

    // Only instantiate GLOBAL-scoped providers (skip CONTEXT-scoped)
    // CONTEXT-scoped providers are built per-request via buildViews()
    const globalProviders = normalized.filter((rec) => this.getProviderScope(rec) === ProviderScope.GLOBAL);
    // One at a time, each after those it depends on: one built beside an async dependency would get what that token
    // held before (a plugin's default store) instead of the dependency added with it.
    for (const rec of this.dependenciesFirst(globalProviders)) {
      await this.initiateOne(rec.provide, rec);
      await this.bootstrapBuilt(rec.provide);
    }
  }

  /** The last record per token in `records`, ordered so each comes after the records among them it depends on. */
  private dependenciesFirst(records: ProviderRecord[]): ProviderRecord[] {
    const byToken = new Map(records.map((rec) => [rec.provide, rec]));
    const ordered = new Map<Token, ProviderRecord>();
    const visit = (rec: ProviderRecord, path: Set<Token>) => {
      if (ordered.has(rec.provide) || path.has(rec.provide)) return;
      path.add(rec.provide);
      for (const dep of this.discoveryDeps(rec)) {
        const depRec = byToken.get(dep);
        if (depRec) visit(depRec, path);
      }
      path.delete(rec.provide);
      ordered.set(rec.provide, rec);
    };
    for (const rec of byToken.values()) visit(rec, new Set());
    return [...ordered.values()];
  }

  private getWithParents<T>(token: Token<T>): T {
    if (this.instances.has(token)) {
      return this.get(token);
    }
    const parent = this.parentProviders;
    if (!parent) {
      return this.get(token);
    }
    return parent.getWithParents(token);
  }

  getActiveScope(): ScopeEntry {
    return this.getWithParents(Scope);
  }

  getActiveServer(): FrontMcpServer {
    return this.getWithParents(FrontMcpServer);
  }

  /* -------------------- Session Cache Management -------------------- */

  /**
   * Clean up a specific session's provider cache, here and in the registries below this one (its apps).
   * Call this when a session is terminated or expired.
   *
   * @param sessionKey - The session identifier to clean up
   */
  cleanupSession(sessionKey: string): void {
    for (const child of this.childRegistries) child.cleanupSession(sessionKey);
    this.sessionStores.delete(sessionKey);
    // Resolve any waiters before deleting the lock to prevent hung promises
    const lock = this.sessionBuildLocks.get(sessionKey);
    if (lock) {
      lock.resolve();
      this.sessionBuildLocks.delete(sessionKey);
    }
  }

  /**
   * Clean up expired sessions from the cache.
   * Sessions older than SESSION_CACHE_TTL_MS are removed.
   *
   * @returns Number of sessions cleaned up
   */
  cleanupExpiredSessions(): number {
    const now = Date.now();
    const cutoff = now - ProviderRegistry.SESSION_CACHE_TTL_MS;
    let cleaned = 0;

    for (const [key, entry] of this.sessionStores) {
      if (entry.lastAccess < cutoff) {
        this.sessionStores.delete(key);
        // Resolve any waiters before deleting the lock to prevent hung promises
        const lock = this.sessionBuildLocks.get(key);
        if (lock) {
          lock.resolve();
          this.sessionBuildLocks.delete(key);
        }
        cleaned++;
      }
    }

    return cleaned;
  }

  /**
   * Start the background session cleanup timer.
   * This periodically removes expired sessions from the cache.
   */
  startSessionCleanup(): void {
    // Only start if not already running
    if (this.sessionCleanupInterval) {
      return;
    }

    this.sessionCleanupInterval = setInterval(() => {
      const cleaned = this.cleanupExpiredSessions();
      if (cleaned > 0) {
        console.debug(`[ProviderRegistry] Cleaned up ${cleaned} expired sessions`);
      }
    }, ProviderRegistry.SESSION_CLEANUP_INTERVAL_MS);

    // Allow the process to exit even if the interval is running
    // This is important for graceful shutdown in serverless environments
    if (this.sessionCleanupInterval.unref) {
      this.sessionCleanupInterval.unref();
    }
  }

  /**
   * Stop the background session cleanup timer.
   * Call this when shutting down the server gracefully.
   */
  stopSessionCleanup(): void {
    if (this.sessionCleanupInterval) {
      clearInterval(this.sessionCleanupInterval);
      this.sessionCleanupInterval = null;
    }
  }

  /**
   * Dispose of the registry and every registry built below it, cleaning up all resources.
   * Call this when the registry/scope is being destroyed to prevent:
   * - Memory leaks from retained interval handles
   * - Orphaned session cleanup timers
   *
   * @example
   * ```typescript
   * // In scope teardown
   * scope.providers.dispose();
   * ```
   */
  dispose(): void {
    this.isDisposed = true;
    for (const child of [...this.childRegistries]) child.dispose();
    this.parentProviders?.childRegistries.delete(this);
    this.stopSessionCleanup();
    // Clear all session stores to help garbage collection
    this.sessionStores.clear();
    // Resolve any pending locks to prevent hung promises
    for (const lock of this.sessionBuildLocks.values()) {
      lock.resolve();
    }
    this.sessionBuildLocks.clear();
  }

  /**
   * Get session cache statistics for monitoring.
   */
  getSessionCacheStats(): { enabled: boolean; size: number; maxSize: number; ttlMs: number } {
    return {
      enabled: this.sessionCacheEnabled,
      size: this.sessionStores.size,
      maxSize: ProviderRegistry.MAX_SESSION_CACHE_SIZE,
      ttlMs: ProviderRegistry.SESSION_CACHE_TTL_MS,
    };
  }

  /**
   * Check if session caching is enabled.
   * Returns false in distributed/serverless mode.
   */
  isSessionCacheEnabled(): boolean {
    return this.sessionCacheEnabled;
  }

  /* -------------------- Scoped Provider Views -------------------- */

  /**
   * Build provider instance views for different scopes.
   *
   * This method creates a complete view of providers across all scopes:
   * - GLOBAL: Returns existing singleton instances (read-only)
   * - CONTEXT: Builds per-context providers (unified session + request)
   *
   * Note: For backwards compatibility, SESSION and REQUEST scopes are normalized
   * to CONTEXT. The returned views include `session` and `request` aliases that
   * both point to the `context` store.
   *
   * @param sessionKey - Unique context/session identifier for CONTEXT-scoped providers
   * @param contextProviders - Optional pre-built CONTEXT-scoped providers (e.g., FrontMcpContext)
   * @param contextSource - The ancestor registry whose views built `contextProviders`. Tokens this registry's
   *   hierarchy defines below it are resolved from their own nearest definition instead of the pre-built instance,
   *   so an app's plugin providers are not shadowed by the definition another app merged into the scope.
   * @returns ProviderViews with global and context provider maps (session/request as aliases)
   */
  async buildViews(
    sessionKey: string,
    contextProviders?: Map<Token, unknown>,
    contextSource?: ProviderRegistryInterface,
  ): Promise<ProviderViews> {
    // Early validation BEFORE any cache operations or lock acquisition
    // This prevents cache pollution with invalid session keys
    validateSessionId(sessionKey);

    // 1. Global providers - return existing singletons
    const global = this.getAllSingletons();

    // 2. Context providers - one set of instances per request, or per verified session.
    // A verified session keeps its instances across requests when the session cache is enabled.
    //
    // In distributed/serverless mode, the session cache is disabled because sessions may
    // land on different server instances. CONTEXT providers are stateless facades
    // that delegate to storage, so rebuilding them per-request has minimal cost.
    const ownDefs = (contextSource && this.defsBelow(contextSource)) ?? new Map<Token, HierarchyDef>();
    const cached = this.providerStoreFor(sessionKey, contextProviders?.get(FRONTMCP_CONTEXT));
    let sessionProviders = cached.providers;
    // A source this hierarchy overrides resolves those tokens (and whatever depends on them) differently,
    // so its instances are cached apart from the ones built without it.
    if (contextSource && ownDefs.size > 0) {
      let bySource = cached.bySource.get(contextSource);
      if (!bySource) {
        bySource = new Map<Token, unknown>();
        cached.bySource.set(contextSource, bySource);
      }
      sessionProviders = bySource;
    }

    // Pre-built providers replace cached ones, except for tokens this hierarchy defines below `contextSource`.
    // Anything built from the request's own context (FrontMcpContext and the tokens it carries) is rebuilt
    // instead of cached.
    const requestTokens = requestScopedTokens(contextProviders);
    const contextStore = new Map<Token, unknown>(sessionProviders);
    // The source's views also hold what it keeps from this registry's reach (another app's plugin providers).
    const sourceRegistry =
      contextSource instanceof ProviderRegistry && contextSource !== this ? contextSource : undefined;
    for (const [token, instance] of contextProviders ?? []) {
      if (ownDefs.has(token) || sourceRegistry?.hidesFrom(token, this)) continue;
      contextStore.set(token, instance);
    }

    // Build all CONTEXT-scoped providers
    for (const token of this.order) {
      const rec = this.defs.get(token);
      if (!rec) continue;
      if (this.getProviderScope(rec) !== ProviderScope.CONTEXT) continue;
      if (contextStore.has(token)) continue;

      await this.buildIntoStoreWithViews(token, rec, contextStore, sessionKey, contextStore, global);
    }

    // Also build any merged providers that were added via mergeFromRegistry
    // These providers are in defs but not in order (added dynamically by plugins)
    for (const [token, rec] of this.defs) {
      // Skip if already in order (already processed above)
      if (this.order.has(token as any)) continue;
      // Skip non-CONTEXT scoped providers
      if (this.getProviderScope(rec) !== ProviderScope.CONTEXT) continue;
      // Skip if already built
      if (contextStore.has(token)) continue;

      await this.buildIntoStoreWithViews(token, rec, contextStore, sessionKey, contextStore, global);
    }

    for (const [token, { registry, rec }] of ownDefs) {
      if (registry === this || contextStore.has(token)) continue;
      if (registry.getProviderScope(rec) !== ProviderScope.CONTEXT) continue;
      await registry.buildIntoStoreWithViews(
        token,
        rec,
        contextStore,
        sessionKey,
        contextStore,
        registry.getAllSingletons(),
      );
    }

    // Instances built from the request context are rebuilt by every flow: `http:request` builds the views
    // before it verifies the caller, and a later flow of the same request must see the verified caller.
    for (const [token, instance] of contextStore) {
      if (!sessionProviders.has(token) && !this.dependsOnAny(token, requestTokens)) {
        sessionProviders.set(token, instance);
      }
    }

    return {
      global,
      context: contextStore,
    };
  }

  /**
   * The store that keeps the CONTEXT instances built for `sessionKey`.
   *
   * Only a session id the server verified for the current request identifies one caller across
   * requests, so only that key gets the long-lived session cache, and only while the session cache is
   * enabled. Any other key (a caller with no session, like a token under MCP 2026-07-28, or an
   * `mcp-session-id` the client merely sent) gets a store that lives on the request context, so its
   * instances are built once per request and never reach another caller. Without a request context
   * nothing vouches for the key, so the instances are built for this call only.
   */
  private providerStoreFor(sessionKey: string, requestContext: unknown): SessionProviderStore {
    if (!(requestContext instanceof FrontMcpContext)) {
      return newProviderStore();
    }

    if (!this.sessionCacheEnabled || verifiedSessionOf(requestContext) !== sessionKey) {
      let stores = requestContext.get<WeakMap<ProviderRegistry, SessionProviderStore>>(REQUEST_PROVIDER_STORES);
      if (!stores) {
        stores = new WeakMap();
        requestContext.set(REQUEST_PROVIDER_STORES, stores);
      }
      let store = stores.get(this);
      if (!store) {
        store = newProviderStore();
        stores.set(this, store);
      }
      return store;
    }

    let cached = this.sessionStores.get(sessionKey);
    if (!cached) {
      cached = newProviderStore();
      this.sessionStores.set(sessionKey, cached);
    } else {
      cached.lastAccess = Date.now();
    }
    return cached;
  }

  /** Nearest definition of each token declared between this registry and `ancestor`; undefined when `ancestor` is not above it. */
  private defsBelow(ancestor: ProviderRegistryInterface): Map<Token, HierarchyDef> | undefined {
    if (this === ancestor) return new Map();
    const owned = this.parentProviders?.defsBelow(ancestor);
    if (!owned) return undefined;
    for (const [token, rec] of this.defs) owned.set(token, { registry: this, rec });
    return owned;
  }

  private dependsOnAny(token: Token, targets: ReadonlySet<Token>, visited = new Set<Token>()): boolean {
    if (targets.has(token)) return true;
    if (visited.has(token)) return false;
    visited.add(token);
    const found = this.lookupDefInHierarchy(token);
    if (!found) return false;
    return found.registry.discoveryDeps(found.rec).some((dep) => this.dependsOnAny(dep, targets, visited));
  }

  /**
   * Build a provider into a store, with access to context and global views for dependencies.
   */
  private async buildIntoStoreWithViews(
    token: Token,
    rec: ProviderRecord,
    store: Map<Token, unknown>,
    scopeKey: string,
    contextStore: Map<Token, unknown>,
    globalStore: ReadonlyMap<Token, unknown>,
  ): Promise<void> {
    if (store.has(token)) return;

    try {
      switch (rec.kind) {
        case ProviderKind.VALUE: {
          store.set(token, (rec as any).useValue);
          return;
        }
        case ProviderKind.FACTORY: {
          const deps = this.invocationTokens(token, rec);
          const args: any[] = [];
          for (const d of deps) {
            args.push(await this.resolveFromViews(d, contextStore, globalStore, scopeKey));
          }
          const out = (rec as any).useFactory(...args);
          const val = isPromise(out)
            ? await this.withTimeout(out, this.asyncTimeoutMs, `${tokenName(token)}.useFactory(...)`)
            : out;
          // One it was given has its hooks from the provider it is of
          if (!args.includes(val)) refuseUnknownHooks(rec, val);
          store.set(token, val);
          return;
        }
        case ProviderKind.CLASS:
        case ProviderKind.CLASS_TOKEN: {
          const depsTokens = this.invocationTokens(token, rec);
          const deps: any[] = [];
          for (const d of depsTokens) {
            deps.push(await this.resolveFromViews(d, contextStore, globalStore, scopeKey));
          }
          const klass = rec.kind === ProviderKind.CLASS ? (rec as any).useClass : (rec as any).provide;
          if (hasAsyncWith(klass)) {
            const out = (klass as any).with(...deps);
            const val = isPromise(out)
              ? await this.withTimeout(out, this.asyncTimeoutMs, `${klass.name}.with(...)`)
              : out;
            store.set(token, val);
          } else {
            const instance = new (klass as Ctor<any>)(...deps);
            const init = (instance as any)?.init;
            if (typeof init === 'function') {
              const ret = init.call(instance);
              if (isPromise(ret)) await this.withTimeout(ret, this.asyncTimeoutMs, `${klass.name}.init()`);
            }
            store.set(token, instance);
          }
          return;
        }
      }
    } catch (e: any) {
      const msg = e?.message ?? e;
      console.error(`Failed constructing (context-scoped):`, msg);
      throw new ProviderConstructionError(tokenName(token), e instanceof Error ? e : msg, 'context-scoped');
    }
  }

  /**
   * Resolve a dependency from the available views (context → global).
   */
  private async resolveFromViews(
    token: Token,
    contextStore: Map<Token, unknown>,
    globalStore: ReadonlyMap<Token, unknown>,
    scopeKey: string,
  ): Promise<unknown> {
    if (token === ProviderRegistry) return this;
    // Check stores in order: context -> global -> instances
    if (contextStore.has(token)) return contextStore.get(token);
    if (globalStore.has(token)) return globalStore.get(token);
    if (this.instances.has(token)) return this.instances.get(token);

    // Try to build if it's a registered provider
    const rec = this.defs.get(token as any);
    if (rec) {
      const scope = this.getProviderScope(rec);
      if (scope === ProviderScope.GLOBAL) {
        throw new ProviderNotInstantiatedError(tokenName(token), 'GLOBAL');
      } else {
        // CONTEXT scope - build into context store
        await this.buildIntoStoreWithViews(token, rec, contextStore, scopeKey, contextStore, globalStore);
        return contextStore.get(token);
      }
    }

    // Check parent hierarchy
    const up = this.lookupDefInHierarchy(token);
    if (up) {
      const sc = up.registry.getProviderScope(up.rec);
      if (sc === ProviderScope.GLOBAL) {
        const v = up.registry.instances.get(token);
        if (v !== undefined) return v;
        throw new ProviderNotInstantiatedError(tokenName(token), 'GLOBAL', 'parent');
      }
      await up.registry.buildIntoStoreWithViews(
        token,
        up.rec,
        contextStore,
        scopeKey,
        contextStore,
        up.registry.getAllSingletons(),
      );
      return contextStore.get(token);
    }

    throw new ProviderDependencyError(`Cannot resolve dependency ${tokenName(token)} from views`);
  }

  /**
   * Get a provider from the given views, checking context → global.
   *
   * @param token - The provider token to look up
   * @param views - The provider views to search
   * @returns The provider instance
   * @throws Error if provider not found in any view
   */
  getScoped<T>(token: Token<T>, views: ProviderViews): T {
    // Check context first (unified session+request store)
    if (views.context.has(token)) return views.context.get(token) as T;
    if (views.global.has(token)) return views.global.get(token) as T;

    // Check instances as fallback for global providers
    if (this.instances.has(token)) return this.instances.get(token) as T;

    throw new ProviderNotAvailableError(tokenName(token), 'not found in views. Ensure it was built via buildViews()');
  }
}

/** Where a request context keeps the CONTEXT instances built for a caller that has no verified session. */
const REQUEST_PROVIDER_STORES = Symbol('frontmcp:request-provider-stores');

/**
 * The session id the server verified for this request, if any (the stateless placeholder is not one).
 *
 * Read from the verified auth info: session verification records only a session the request presented
 * (`extra.sessionId`, a legacy SSE session included), and an in-process transport names its own
 * (`sessionId`). It agrees with `FrontMcpContext.verifiedSessionId`.
 */
function verifiedSessionOf(requestContext: FrontMcpContext): string | undefined {
  const { authInfo } = requestContext;
  const verified = authInfo.sessionId ?? authInfo.extra?.['sessionId'];
  return typeof verified === 'string' && verified.length > 0 && verified !== STATELESS_SESSION_ID
    ? verified
    : undefined;
}

function requestScopedTokens(contextProviders: Map<Token, unknown> | undefined): Set<Token> {
  const requestContext = contextProviders?.get(FRONTMCP_CONTEXT);
  const carriedTokens = requestContext instanceof FrontMcpContext ? requestContext.getContextTokens().keys() : [];
  return new Set<Token>([FRONTMCP_CONTEXT, ...(carriedTokens as Iterable<Token>)]);
}

/** An empty store for the CONTEXT instances of one caller. */
function newProviderStore(): SessionProviderStore {
  return { providers: new Map<Token, unknown>(), bySource: new Map(), lastAccess: Date.now() };
}
