import { isClass, ProviderKind, tokenName, type Token } from '@frontmcp/di';

import {
  HookKind,
  type EntryOwnerRef,
  type FlowName,
  type HookContextRun,
  type HookEntry,
  type HookMetadata,
  type HookRecord,
  type ProviderType,
} from '../common';
import {
  classesOf,
  hidesHooks,
  hooksOfClass,
  isForSameCalls,
  isSameHookPoint,
  placeOf,
  staticTargetOf,
} from '../common/decorators/class-hooks';
import { InvalidHookFlowError } from '../errors/mcp.error';
import { ProviderConstructionError } from '../errors/provider.errors';
import type ProviderRegistry from '../provider/provider.registry';
import { normalizeProvider } from '../provider/provider.utils';
import { isStoreNotOpened } from '../provider/store.provider';
import { notAFunctionMessage } from './entry-class-hooks';
import { hookClassOf } from './provider-class-hooks';

/** The hooks a class declares and inherits, with either kind of decorator. */
export function collectHook(cls: Token): HookMetadata[] {
  return typeof cls === 'function' ? hooksOfClass(cls) : [];
}

/** The member a hook of `holder` runs. */
function hookMemberOf(holder: object, { key, method }: HookMetadata): PropertyDescriptor | undefined {
  for (let owner: object | null = holder; owner; owner = Object.getPrototypeOf(owner)) {
    const member = Object.getOwnPropertyDescriptor(owner, key ?? method);
    if (member) return member;
  }
  return undefined;
}

const warnedOfHiddenHooks = new WeakSet<Function>();

/** Warns, once for each class, where another copy of the SDK can hide hooks that `cls` declares. */
function warnOfHiddenHooks(cls: Function): void {
  for (const declaring of classesOf(cls)) {
    if (warnedOfHiddenHooks.has(declaring) || !hidesHooks(declaring)) continue;
    warnedOfHiddenHooks.add(declaring);
    console.warn(
      `[hook] The class ${declaring.name} was decorated by another, older copy of @frontmcp/sdk, which does not share the ` +
        'hooks standard decorators declare: if the class has any, they do not run. Install one copy of @frontmcp/sdk for ' +
        'the server and its packages (`npm ls @frontmcp/sdk` lists them).',
    );
  }
}

/**
 * For each of a class's `hooks` that it declares more than once for the same point and place, an object those share
 * (`HookMetadata.declaredAgain`): a new one on each call, so that it never relates two registrations of the class.
 */
function declaredAgain(hooks: readonly HookMetadata[]): Map<HookMetadata, object> {
  const shared = new Map<HookMetadata, object>();
  hooks.forEach((hook, index) => {
    const first = hooks
      .slice(0, index)
      .find((earlier) => isSameHookPoint(earlier, hook) && placeOf(earlier) === placeOf(hook));
    if (!first) return;
    const group = shared.get(first) ?? {};
    shared.set(first, group).set(hook, group);
  });
  return shared;
}

/**
 * Hook records declared on a class, from either the class itself (an entry class such as a
 * `@Tool`, whose methods run on each call's instance) or an instance of it (a plugin or provider).
 */
export function normalizeHooksFromCls(source: any): HookRecord[] {
  const cls = isClass(source) ? source : source?.constructor;
  if (!isClass(cls)) {
    return [];
  }
  warnOfHiddenHooks(cls);
  const methodHolder = cls === source ? cls.prototype : source;

  const hooks = collectHook(cls);
  const again = declaredAgain(hooks);
  return hooks.map((hook) => {
    const target = hook.static ? staticTargetOf(cls, hook) : methodHolder;
    const member = hookMemberOf(target, hook);
    // Read without calling a getter
    const run: unknown = member?.value ?? member?.get;
    // The prototype of an entry class has no fields: one shows on the instance of a call only
    const isKnown = !!member || target !== cls.prototype;
    if (isKnown && typeof run !== 'function') throw new InvalidHookFlowError(notAFunctionMessage(cls.name, hook));
    return {
      kind: HookKind.METHOD_TOKEN,
      provide: run as HookRecord['provide'],
      metadata: { ...hook, priority: hook.priority ?? 0, target, declaredAgain: again.get(hook) },
    };
  });
}

/**
 * Hook records declared on the providers a registry defines: on its singletons, and on the class of
 * each CONTEXT-scoped provider, whose hooks run on the instance built for each flow run.
 *
 * @param only - When given, only the providers with these tokens.
 * @param registration - The same object for each call that registers a part of one list of providers.
 */
export function normalizeHooksFromProviders(
  providers: ProviderRegistry,
  only?: ReadonlySet<Token>,
  registration: object = {},
): HookRecord[] {
  const records: HookRecord[] = [];
  // One instance can be provided under several tokens
  const seen = new Set<unknown>();
  for (const [token, instance] of providers.getAllSingletons()) {
    if (only && !only.has(token)) continue;
    const cls = hookClassOf(providers.getProviderInfo(token).def, { instance });
    if (!cls || seen.has(instance)) continue;
    seen.add(instance);
    const provided = { registration, instance: instance as object };
    // A build runs no flow: the hooks of a store it does not open are only checked
    for (const record of normalizeHooksFromCls(isStoreNotOpened(instance) ? cls : instance)) {
      records.push({ ...record, metadata: { ...record.metadata, provided } });
    }
  }
  for (const { token, def } of providers.getContextProviders()) {
    if (only && !only.has(token)) continue;
    const cls = hookClassOf(def, def.kind === ProviderKind.VALUE ? { instance: def.useValue } : undefined);
    if (!cls) continue;
    // One for the provider's hooks, which then run on one instance (`bindContextHookTargets`)
    const contextTarget = contextInstanceOf(providers, token);
    for (const record of normalizeHooksFromCls(cls)) {
      records.push({ ...record, metadata: { ...record.metadata, contextTarget, provided: { registration } } });
    }
  }
  return records;
}

/**
 * Hook records of the providers a server or an agent declares (`@FrontMcp({ providers })`, `@Agent({ providers })`):
 * a server's are owned by its scope so they run for every app's entries. The framework's own scope providers are left
 * out.
 */
export function declaredProviderHooks(
  providers: ProviderRegistry,
  declared: readonly ProviderType[] | undefined,
  owner: EntryOwnerRef,
): HookRecord[] {
  if (!declared?.length) return [];
  const tokens = new Set(declared.map((provider) => normalizeProvider(provider).provide));
  return normalizeHooksFromProviders(providers, tokens, owner).map((hook) => ({
    ...hook,
    metadata: { ...hook.metadata, owner },
  }));
}

/** Builds (or reuses) a CONTEXT-scoped provider's instance for a flow run, as the run's entries resolve it. */
function contextInstanceOf(providers: ProviderRegistry, token: Token): NonNullable<HookMetadata['contextTarget']> {
  return async ({ sessionKey, contextProviders, contextSource }: HookContextRun) => {
    const views = await providers.buildViews(sessionKey, new Map(contextProviders), contextSource);
    const instance = views.context.get(token);
    if (typeof instance === 'object' && instance !== null) return instance;
    const given = instance === null ? 'null' : typeof instance;
    throw new ProviderConstructionError(
      tokenName(token),
      `the class declares hooks, which run on its instance, and the provider gave ${given}`,
      'context-scoped',
    );
  };
}

/** The registry metadata each bound copy was made from, so a run can find the hooks of a registry entry again. */
const boundFrom = new WeakMap<HookMetadata, HookMetadata>();

/** The registry metadata a stage entry's hook came from: itself, or the hook a context target was bound for. */
export function sourceMetadataOf(metadata: HookMetadata): HookMetadata {
  return boundFrom.get(metadata) ?? metadata;
}

/** How far the class `hook` is declared for is from the class of `instance`, which can be of another class. */
function distanceTo(instance: object, { target }: HookMetadata): number {
  const declaring: unknown = typeof target === 'function' ? target.prototype : target;
  let distance = 0;
  for (let holder: unknown = instance; holder; holder = Object.getPrototypeOf(holder)) {
    if (holder === declaring) return distance;
    distance++;
  }
  return Infinity;
}

/**
 * Whether `hook` is left to another provider's: one registered beside it, under a base class of the instance say, that
 * gave this run the same instance, and has the hook for the same calls. The method runs once then, where the class
 * closest to that of the instance has it: one that is no base class of it can only have it in the same place.
 */
async function isLeftToAnother(
  hook: HookMetadata,
  hooks: readonly Pick<HookEntry, 'metadata'>[],
  instanceOf: (hook: HookMetadata) => Promise<object | undefined>,
): Promise<boolean> {
  const { provided, contextTarget } = hook;
  if (!provided) return false;
  let isEarlier = true;
  for (const { metadata: other } of hooks) {
    if (other === hook) isEarlier = false;
    if (other.provided?.registration !== provided.registration || other.contextTarget === contextTarget) continue;
    if (!isForSameCalls(other, hook)) continue;
    const instance = await instanceOf(hook);
    if (!instance || (await instanceOf(other)) !== instance) continue;
    const [distance, distanceOfOther] = [distanceTo(instance, hook), distanceTo(instance, other)];
    // The static method of a class the instance does not extend is another one, whatever its name
    if (hook.static && distance === Infinity) return false;
    if (distanceOfOther < distance && distance < Infinity) return true;
    const isFirst = distanceOfOther < distance || (distanceOfOther === distance && isEarlier);
    if (isFirst && placeOf(other) === placeOf(hook)) return true;
  }
  return false;
}

/** The instance each provider of a flow run gave for its hooks: one that depends on the request builds one per ask. */
export type HookInstances = Map<HookMetadata['contextTarget'], object>;

/**
 * Give each hook declared on a CONTEXT-scoped provider the instance of that provider for this flow run, kept in
 * `instances` for the hooks that join it later; other hooks are returned as they are. A hook on an instance that several
 * providers gave is returned once.
 */
export async function bindContextHookTargets<T extends Pick<HookEntry, 'metadata'>>(
  hooks: readonly T[],
  run: HookContextRun,
  instances: HookInstances = new Map(),
): Promise<Array<T | Pick<HookEntry, 'metadata'>>> {
  if (!hooks.some((hook) => hook.metadata.contextTarget)) return [...hooks];
  const bound: Array<T | Pick<HookEntry, 'metadata'>> = [];
  const instanceOf = async ({ contextTarget, provided }: HookMetadata) => {
    if (!contextTarget) return provided?.instance;
    const instance = instances.get(contextTarget) ?? (await contextTarget(run));
    instances.set(contextTarget, instance);
    return instance;
  };
  for (const hook of hooks) {
    if (hook.metadata.contextTarget && (await isLeftToAnother(hook.metadata, hooks, instanceOf))) continue;
    // A static hook needs no instance
    if (!hook.metadata.contextTarget || hook.metadata.static) {
      bound.push(hook);
      continue;
    }
    const instance = await instanceOf(hook.metadata);
    // `target` holds the object a hook method runs on (an instance, here), as `hooksBoundTo` stores it.
    const metadata = { ...hook.metadata, target: instance as HookMetadata['target'], contextTarget: undefined };
    boundFrom.set(metadata, hook.metadata);
    bound.push({ metadata });
  }
  return bound;
}

/**
 * An entry class's instance hooks aimed at one call's instance, so each call runs them on its own
 * instance. Its `static` hooks are left out: they joined the run when it started (see
 * {@link staticHooksFor}).
 */
export function hooksBoundTo(entries: readonly HookEntry[], instance: object): Array<Pick<HookEntry, 'metadata'>> {
  const target = instance as HookMetadata['target'];
  return entries
    .filter((entry) => !entry.metadata.static)
    .map((entry) => ({ metadata: { ...entry.metadata, target } }));
}

/**
 * The hooks an entry class declares as `static` methods for `flow`. They need no instance, so they
 * join a run of that flow for the entry when it starts, and can hook the stages before the entry's
 * instance exists (#701).
 */
export function staticHooksFor(entries: readonly HookEntry[], flow: FlowName): HookEntry[] {
  return entries.filter((entry) => entry.metadata.static === true && entry.metadata.flow === flow);
}
