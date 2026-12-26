// src/hooks/hook.registry.ts

import {
  type FlowCtxOf,
  type FlowInputOf,
  type FlowName,
  type FlowStagesOf,
  type HookEntry,
  type HookMetadata,
  type HookRecord,
  type HookType,
  type ScopeEntry,
  type Token,
} from '../common';
import { isSameHookPoint, placeOf } from '../common/decorators/class-hooks';
import { UnsupportedHookOwnerKindError } from '../errors';
import type ProviderRegistry from '../provider/provider.registry';
import { RegistryAbstract, type RegistryBuildMapResult } from '../regsitry';
import { HookInstance } from './hook.instance';

/**
 * The owner id a flow about one entry resolves when the name or URI it was given matches no entry: only the hooks of
 * the server, its scope and its server-level plugins run, never those of a plugin installed on an app (2.0, BC2-042).
 */
export const UNKNOWN_ENTRY_OWNER = '\u0000frontmcp:unknown-entry';

/** Whether a hook belongs to a plugin installed on an app or an agent. */
function isAppHook(hook: HookEntry): boolean {
  const kind = hook.metadata.owner?.kind;
  return kind === 'app' || kind === 'agent';
}

type HookWithMetadata = Pick<HookEntry, 'metadata'>;

/** Whether a hook runs for an entry of `ownerId` by its owner alone. */
function appliesToOwner(hook: HookWithMetadata, ownerId: string): boolean {
  const hookOwner = hook.metadata.owner;
  // Include hooks with no owner (global hooks)
  if (!hookOwner) return true;

  // Handle known owner kinds explicitly
  switch (hookOwner.kind) {
    case 'scope':
    case 'plugin':
      // Scope/plugin-level hooks apply globally to all tools
      return true;
    case 'app':
    case 'agent':
      // App-level hooks only apply to matching owner, unless `appliesTo: 'all-apps'`; so do the hooks of a
      // plugin installed on an `@Agent`, which run in the agent's private scope for the agent's own tools
      return hookOwner.id === ownerId || hook.metadata.appliesTo === 'all-apps';
    default:
      // Fail fast on unknown owner kinds to catch misconfigurations
      throw new UnsupportedHookOwnerKindError(hookOwner.kind);
  }
}

/** What the checks of a scope's hooks read from its registry. */
export type HookRegistryView = Pick<HookRegistry, 'getHooks' | 'getFlowHooksForOwner' | 'getEntryHooks'>;

/** The class that declared a hook: instances of one plugin class installed in several places share it. */
export function hookClassOf(hook: HookWithMetadata): unknown {
  const { target } = hook.metadata;
  if (target === null || target === undefined) return undefined;
  if (hook.metadata.static || typeof target !== 'object') return target;
  return (target as object).constructor;
}

/**
 * Two registrations of one hook of the same class (e.g. one plugin installed on two apps). A class can have two hooks on
 * one member for one flow, type and stage: they are the same where they run for the same calls, in the same place.
 */
function isSameHook(a: HookWithMetadata, b: HookWithMetadata): boolean {
  const cls = hookClassOf(a);
  return (
    cls !== undefined &&
    cls === hookClassOf(b) &&
    isSameHookPoint(a.metadata, b.metadata) &&
    a.metadata.filter === b.metadata.filter &&
    placeOf(a.metadata) === placeOf(b.metadata)
  );
}

/**
 * Whether one of an owner's own hooks stands for `hook`, another app's `'uncovered-apps'` hook. The same hook declared
 * again for every app does not where it is of the same registration: that one runs for the owner anyway, once
 * (`mergeHookMetasIntoStageMap`), and the first of the two can have to run before others of the class.
 */
function isCoveredBy(ownHooks: readonly HookWithMetadata[], hook: HookWithMetadata): boolean {
  const { declaredAgain } = hook.metadata;
  const same = ownHooks.filter((ownHook) => isSameHook(ownHook, hook));
  const isDeclaredAgain = same.some(({ metadata }) => !!declaredAgain && metadata.declaredAgain === declaredAgain);
  return same.length > 0 && !isDeclaredAgain;
}

/** Whether `hook` runs for an entry of `ownerId`, whose own hooks are `ownHooks`. */
function runsForOwner(hook: HookWithMetadata, ownerId: string, ownHooks: readonly HookWithMetadata[]): boolean {
  if (appliesToOwner(hook, ownerId)) return true;
  return hook.metadata.appliesTo === 'uncovered-apps' && !isCoveredBy(ownHooks, hook);
}

export default class HookRegistry extends RegistryAbstract<HookEntry, HookRecord, HookType[]> {
  scope: ScopeEntry;

  /** Historical records by class (kept if you still want access to raw records) */
  recordsByCls: Map<Token, HookRecord[]> = new Map();

  /** Every hook, in registration order. Hooks on one method share its token, and `instances` keeps the last of them */
  private readonly registered = new Set<HookEntry>();

  /** Fast O(1) indexes of *instances*, in the order a stage runs them: lowest priority first, then registration order */
  private hooksByFlow: Map<FlowName, HookEntry[]> = new Map();
  private hooksByFlowStage: Map<FlowName, Map<string, HookEntry[]>> = new Map();

  /** The hooks of each entry class, a list per registration: a tool class of two apps is registered twice */
  private registrationsByCls: Map<Token, HookEntry[][]> = new Map();

  /** The apps that are loading (see {@link holdHooksOf}), an object per load. */
  private readonly loads = new Set<{ readonly appId: string }>();

  /** How often flow hooks that runs get were registered or removed (see {@link revision}). */
  private changes = 0;

  /** The registry whose flow hooks this one serves too (see {@link inheritFrom}). */
  private inherited?: { registry: HookRegistry; ownerId: string };

  constructor(providers: ProviderRegistry, list: HookType[]) {
    super('HookRegistry', providers, list);
    this.scope = this.providers.getActiveScope();
  }

  protected override buildMap(): RegistryBuildMapResult<HookRecord> {
    const tokens = new Set<Token>();
    const defs = new Map<Token, HookRecord>();
    const graph = new Map<Token, Set<Token>>();
    /**
     * No need to build graph for hooks,
     * hooks are injected by other tokens
     */
    return { tokens, defs, graph };
  }

  protected buildGraph() {
    /**
     * Currently, hooks cannot be depended on other tokens,
     * in the future we can add this feature, so hooks can depends on:
     * - other hooks completions
     * - specific injected providers
     */
  }

  async initialize() {
    /**
     * No need to initialize hooks,
     * hooks are injected by other tokens
     */
  }

  /** Priority helper (default 0) */
  private getPriority(entry: Pick<HookEntry, 'metadata'> | Pick<HookRecord, 'metadata'>): number {
    return entry.metadata?.priority ?? 0;
  }

  /** Binary insert, lowest priority first, after the items of an equal priority. */
  private insertSorted(arr: HookEntry[], item: HookEntry) {
    const p = this.getPriority(item);
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const mp = this.getPriority(arr[mid]);
      if (mp > p) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    arr.splice(lo, 0, item);
  }

  private upsert<K, V>(map: Map<K, V>, key: K, init: () => V): V {
    let v = map.get(key);
    if (!v) {
      v = init();
      map.set(key, v);
    }
    return v;
  }

  private indexByClass(cls: Token, entry: HookEntry, registration: HookEntry[]) {
    const registrations = this.upsert(this.registrationsByCls, cls, () => []);
    if (!registrations.includes(registration)) registrations.push(registration);
    this.insertSorted(registration, entry);
  }

  private indexByFlow(flow: FlowName, entry: HookEntry) {
    const list = this.upsert(this.hooksByFlow, flow, () => []);
    this.insertSorted(list, entry);
  }

  private indexByFlowStage(flow: FlowName, stage: string, entry: HookEntry) {
    const stages = this.upsert(this.hooksByFlowStage, flow, () => new Map<string, HookEntry[]>());
    const list = this.upsert(stages, String(stage), () => []);
    this.insertSorted(list, entry);
  }

  private initializeOne(embedded: boolean | Token, token: Token, registration: HookEntry[]) {
    const rec = this.defs.get(token)!;
    const providers = this.providers; // nearest token provider registry
    const instance = new HookInstance(this.scope, providers, rec, token);
    this.instances.set(token, instance);
    this.registered.add(instance);

    // Keep raw records grouped by class (if needed elsewhere)
    const cls = rec.metadata.target;
    if (cls) {
      const recs = this.recordsByCls.get(cls) ?? [];
      recs.push(rec);
      this.recordsByCls.set(cls, recs);
    }

    // Build fast indexes of *instances*, in run order
    const entry = this.instances.get(token)!;
    const { flow, stage, target } = rec.metadata;

    if (embedded && target) {
      const declaring = rec.metadata.static ? target : target.constructor;
      this.indexByClass(embedded === true ? declaring : embedded, entry, registration);
    } else if (!embedded) {
      this.indexByFlowStage(flow, String(stage), entry);
      this.indexByFlow(flow, entry);
    }

    return instance.ready;
  }

  /**
   * Register `records`: the hooks of an entry class, or with `false` those of a plugin or a provider. `embedded` is the
   * class {@link getClsHooks} gets them by, or `true` for the class that declares each.
   */
  registerHooks(embedded: boolean | Token, ...records: HookRecord[]) {
    const readyArr: Promise<void>[] = [];
    const registration: HookEntry[] = [];
    for (const record of records) {
      this.defs.set(record.provide, record);
      this.tokens.add(record.provide);
      this.graph.set(record.provide, new Set());
      readyArr.push(this.initializeOne(embedded, record.provide, registration));
    }
    if (!embedded) this.countChange(records);
    return Promise.all(readyArr);
  }

  /**
   * Hold the flow hooks app `appId` owns while it loads after startup, until the returned function is called: no request
   * runs them, and no other app counts on them, before the app passed its checks.
   */
  holdHooksOf(appId: string): () => void {
    const load = { appId };
    this.loads.add(load);
    return () => {
      this.loads.delete(load);
    };
  }

  /** This registry with the held hooks of app `appId` too, or of every app: what the checks of a loading app read. */
  withHeldHooks(appId?: string): HookRegistryView {
    const isShown = (owner: string) => appId === undefined || owner === appId;
    return {
      getHooks: () => this.getHooks(),
      getEntryHooks: (flow) => this.getEntryHooks(flow),
      getFlowHooksForOwner: (flow, ownerId) => this.flowHooksForOwner(flow, ownerId, isShown),
    };
  }

  private countChange(hooks: readonly Pick<HookEntry, 'metadata'>[]): void {
    if (this.withoutHeld(hooks).length > 0) this.changes++;
  }

  /**
   * Another number once flow hooks that runs get were registered or removed, as by the update of an ESM package. Not
   * for the hooks of entry classes, nor for those of an app that loads (see {@link holdHooksOf}).
   */
  get revision(): number {
    return this.changes;
  }

  /** `hooks` without those held, except of the apps `isShown` names. */
  private withoutHeld<Hook extends Pick<HookEntry, 'metadata'>>(
    hooks: readonly Hook[],
    isShown?: (appId: string) => boolean,
  ): readonly Hook[] {
    if (this.loads.size === 0) return hooks;
    const held = new Set([...this.loads].map(({ appId }) => appId).filter((appId) => !isShown?.(appId)));
    return hooks.filter(({ metadata: { owner } }) => owner?.kind !== 'app' || !held.has(owner.id));
  }

  /** Unregister `hooks`, so no flow runs them again: what an app that failed to load had registered. */
  removeHooks(hooks: Iterable<HookEntry>): void {
    const removed = new Set(hooks);
    if (removed.size === 0) return;
    // As in `registerHooks()`, not those of entry classes: else a failed load would have its call load the app again
    this.countChange([...removed].filter((hook) => this.hooksByFlow.get(hook.metadata.flow)?.includes(hook)));
    for (const hook of removed) this.registered.delete(hook);
    for (const [token, entry] of this.instances) {
      if (!removed.has(entry)) continue;
      this.instances.delete(token);
      this.defs.delete(token);
      this.tokens.delete(token);
      this.graph.delete(token);
    }
    const prune = <Key>(index: Map<Key, HookEntry[]>) => {
      for (const [key, entries] of index) {
        index.set(
          key,
          entries.filter((entry) => !removed.has(entry)),
        );
      }
    };
    for (const [cls, registrations] of this.registrationsByCls) {
      const left = registrations.map((hooks) => hooks.filter((hook) => !removed.has(hook)));
      this.registrationsByCls.set(
        cls,
        left.filter((hooks) => hooks.length > 0),
      );
    }
    prune(this.hooksByFlow);
    for (const stages of this.hooksByFlowStage.values()) prune(stages);
    const removedMetadata = new Set<unknown>([...removed].map((hook) => hook.metadata));
    for (const [cls, records] of this.recordsByCls) {
      this.recordsByCls.set(
        cls,
        records.filter((record) => !removedMetadata.has(record.metadata)),
      );
    }
  }

  /**
   * Also serve the flow hooks `parent` runs for entries of `ownerId`, after this registry's own hooks
   * of the same priority. An `@Agent` with `execution.inheritPlugins` uses it: its tools run in the
   * agent's private scope, and then get the hooks of the plugins installed on the agent's app and on
   * the server too. A hook of a plugin class installed both here and there runs once, as installed here.
   */
  inheritFrom(parent: HookRegistry, ownerId: string): void {
    this.inherited = { registry: parent, ownerId };
  }

  /** Hooks for a given *flow*, filtered by owner if provided, in run order. */
  getFlowHooksForOwner<Name extends FlowName>(
    flow: Name,
    ownerId?: string,
  ): HookEntry<FlowInputOf<Name>, Name, FlowStagesOf<Name>, FlowCtxOf<Name>>[] {
    return this.flowHooksForOwner(flow, ownerId);
  }

  private flowHooksForOwner<Name extends FlowName>(
    flow: Name,
    ownerId?: string,
    isShown?: (appId: string) => boolean,
  ): HookEntry<FlowInputOf<Name>, Name, FlowStagesOf<Name>, FlowCtxOf<Name>>[] {
    const own = this.getOwnFlowHooksForOwner(flow, ownerId, isShown);
    if (!this.inherited) return own;

    // A call for a name no entry has runs no app's hooks, here or in the parent
    const inheritedOwner = ownerId === UNKNOWN_ENTRY_OWNER ? UNKNOWN_ENTRY_OWNER : this.inherited.ownerId;
    const inherited = this.inherited.registry
      .getFlowHooksForOwner(flow, inheritedOwner)
      .filter((hook) => !own.some((ownHook) => isSameHook(ownHook, hook)));
    if (inherited.length === 0) return own;

    const merged = [...own];
    for (const hook of inherited) this.insertSorted(merged as HookEntry[], hook as HookEntry);
    return merged;
  }

  /** This registry's own hooks for a given *flow*, filtered by owner if provided, in run order. */
  private getOwnFlowHooksForOwner<Name extends FlowName>(
    flow: Name,
    ownerId?: string,
    isShown?: (appId: string) => boolean,
  ): HookEntry<FlowInputOf<Name>, Name, FlowStagesOf<Name>, FlowCtxOf<Name>>[] {
    const allHooks = this.withoutHeld(this.hooksByFlow.get(flow) ?? [], isShown) as HookEntry<
      FlowInputOf<Name>,
      Name,
      FlowStagesOf<Name>,
      FlowCtxOf<Name>
    >[];
    if (!ownerId) {
      return allHooks;
    }
    if (ownerId === UNKNOWN_ENTRY_OWNER) return allHooks.filter((hook) => !isAppHook(hook));
    // Filter hooks to include:
    // 1. Global hooks (no owner)
    // 2. Scope/plugin-level hooks (apply globally to all tools)
    // 3. App-level (or agent-level) hooks that match the tool's owner, or are `appliesTo: 'all-apps'`
    // 4. Another app's hooks marked `appliesTo: 'uncovered-apps'`, when no instance of the same
    //    hook applies to this owner by 1-3 (so a gate an entry asks for is never skipped just
    //    because the plugin sits on a different app)
    const ownHooks = allHooks.filter((hook) => appliesToOwner(hook, ownerId));
    return allHooks.filter((hook) => runsForOwner(hook, ownerId, ownHooks));
  }

  /**
   * Whether `hook`, which an update of its package took from the registry while a run has it, would run for the entries
   * of `ownerId` beside the hooks registered now.
   */
  wouldRunFor(hook: Pick<HookEntry, 'metadata'>, flow: FlowName, ownerId: string | undefined): boolean {
    if (!ownerId) return true;
    const ownHooks = this.withoutHeld(this.hooksByFlow.get(flow) ?? []).filter((own) => appliesToOwner(own, ownerId));
    if (runsForOwner(hook, ownerId, ownHooks)) return true;
    return this.inherited?.registry.wouldRunFor(hook, flow, this.inherited.ownerId) ?? false;
  }

  /**
   * The hooks an entry's *class* declares, for `flow` or for every flow, in run order: each once, also when several apps
   * have an entry of the class.
   */
  getClsHooks(token: Token, flow?: FlowName): HookEntry[] {
    // The registrations of a class have the same hooks for a flow, except one that `removeHooks()` took some of
    const registrations = (this.registrationsByCls.get(token) ?? []).map((hooks) =>
      hooks.filter((hook) => flow === undefined || hook.metadata.flow === flow),
    );
    return registrations.reduce((most, hooks) => (hooks.length > most.length ? hooks : most), []);
  }

  /** The hooks a call gets from each entry class for `flow`: one registration of the class, as {@link getClsHooks}. */
  getEntryHooks(flow: FlowName): HookEntry[][] {
    return [...this.registrationsByCls.keys()]
      .map((cls) => this.getClsHooks(cls, flow))
      .filter((hooks) => hooks.length > 0);
  }

  /** All hooks, in registration order: each registration, also when several are on one method, and held hooks. */
  getHooks(): HookEntry[] {
    return [...this.registered];
  }

  /** Hooks for a given *flow*, in run order, without those of an app that is loading. */
  getFlowHooks<Name extends FlowName>(
    flow: Name,
  ): HookEntry<FlowInputOf<Name>, Name, FlowStagesOf<Name>, FlowCtxOf<Name>>[] {
    return this.withoutHeld(this.hooksByFlow.get(flow) ?? []) as HookEntry<
      FlowInputOf<Name>,
      Name,
      FlowStagesOf<Name>,
      FlowCtxOf<Name>
    >[];
  }

  /** Hooks for a specific *flow + stage*, in run order. */
  getFlowStageHooks<Name extends FlowName>(
    flow: Name,
    stage: FlowStagesOf<Name> | string,
  ): HookEntry<FlowInputOf<Name>, Name, FlowStagesOf<Name>, FlowCtxOf<Name>>[] {
    const byStage = this.hooksByFlowStage.get(flow);
    return this.withoutHeld(byStage?.get(String(stage)) ?? []) as HookEntry<
      FlowInputOf<Name>,
      Name,
      FlowStagesOf<Name>,
      FlowCtxOf<Name>
    >[];
  }
}
