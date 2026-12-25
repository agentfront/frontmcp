// file: libs/sdk/src/hooks/hook-order.ts

import type { HookMetadata } from '../common';
import { HookOrderCycleError } from '../errors';
import type HookRegistry from './hook.registry';

/** The class that declares a hook: a static hook's target is the class, an instance hook's an instance or prototype. */
function declaringClassOf(hook: HookMetadata): unknown {
  const target: unknown = hook.target;
  if (typeof target === 'function') return target;
  return target && typeof target === 'object' ? target.constructor : undefined;
}

function classNameOf(hook: HookMetadata): string {
  const cls = declaringClassOf(hook);
  return typeof cls === 'function' ? cls.name : '';
}

/** The name the dev trace and the order messages give a hook's owner: its plugin's `name`, else its class's name. */
export function hookOwnerName(hook: HookMetadata): string {
  return hook.pluginName || classNameOf(hook);
}

function hookIdOf(hook: HookMetadata): string {
  return `${hookOwnerName(hook)}.${hook.method}`;
}

/** Whether `target`, from another hook's `before` or `after`, names `hook`. */
function namesHook(target: string, hook: HookMetadata): boolean {
  return [hook.pluginName, classNameOf(hook)].some(
    (name) => !!name && (target === name || target === `${name}.${hook.method}`),
  );
}

/** The same hook, or another instance of it (one plugin installed twice): a constraint never relates the two. */
function isSameHook(a: HookMetadata, b: HookMetadata): boolean {
  const cls = declaringClassOf(a);
  return a === b || (cls !== undefined && cls === declaringClassOf(b) && a.method === b.method && a.key === b.key);
}

function hasConstraints(hook: HookMetadata): boolean {
  return (hook.before?.length ?? 0) > 0 || (hook.after?.length ?? 0) > 0;
}

/** What a `before` or `after` option asks for: `first` runs before `second`, both indexes of hooks of one stage. */
interface Constraint {
  first: number;
  second: number;
  /** The hook with the option: `first` has it as `before`, `second` as `after`. */
  by: number;
}

function constraintsOf(hooks: HookMetadata[], canBeNamed: (index: number) => boolean): Constraint[] {
  const constraints: Constraint[] = [];
  hooks.forEach((hook, by) => {
    hooks.forEach((other, index) => {
      if (isSameHook(hook, other) || !canBeNamed(index)) return;
      const names = (targets: readonly string[] = []) => targets.some((target) => namesHook(target, other));
      if (names(hook.before)) constraints.push({ first: by, second: index, by });
      if (names(hook.after)) constraints.push({ first: index, second: by, by });
    });
  });
  return constraints;
}

/** Every hook left waits for another hook left: follow them back to one that repeats. The cycle is in run order. */
function cycleOf(waitsFor: Set<number>[], placed: Set<number>): number[] {
  const path: number[] = [];
  let current = waitsFor.findIndex((_first, index) => !placed.has(index));
  while (!path.includes(current)) {
    path.push(current);
    current = [...waitsFor[current]].find((first) => !placed.has(first)) ?? current;
  }
  const cycle = path.slice(path.indexOf(current)).reverse();
  const start = cycle.indexOf(Math.min(...cycle));
  return [...cycle.slice(start), ...cycle.slice(0, start)];
}

function cycleError(hooks: HookMetadata[], cycle: number[]): HookOrderCycleError {
  const { flow, type, stage } = hooks[cycle[0]];
  return new HookOrderCycleError(
    flow,
    type,
    String(stage),
    cycle.map((index) => hookIdOf(hooks[index])),
  );
}

/**
 * Each hook's place in priority order, moved up to the place of the earliest hook its `before` names, so a hook that
 * declares `before` moves ahead and the hooks it names keep their place among the others.
 */
function placesOf(count: number, constraints: Constraint[]): number[] {
  const places = Array.from({ length: count }, (_place, index) => index);
  let moved = true;
  while (moved) {
    moved = false;
    for (const { first, second, by } of constraints) {
      if (by !== first || places[second] >= places[first]) continue;
      places[first] = places[second];
      moved = true;
    }
  }
  return places;
}

/** The order `constraints` ask for, as indexes of the hooks, or the hooks of a cycle. */
function placeHooks(count: number, constraints: Constraint[]): { order: number[] } | { cycle: number[] } {
  const waitsFor = Array.from({ length: count }, () => new Set<number>());
  for (const { first, second } of constraints) waitsFor[second].add(first);
  const places = placesOf(count, constraints);
  const placed = new Set<number>();
  while (placed.size < count) {
    let next = -1;
    waitsFor.forEach((firsts, index) => {
      if (placed.has(index) || ![...firsts].every((first) => placed.has(first))) return;
      if (next === -1 || places[index] < places[next]) next = index;
    });
    if (next === -1) return { cycle: cycleOf(waitsFor, placed) };
    placed.add(next);
  }
  return { order: [...placed] };
}

/** The order in which a cycle gives up its constraints. One between two hooks that stop the server stays. */
function weightOf({ first, second, by }: Constraint, hooks: HookMetadata[]): number {
  if (hooks[by].warnOnly) return by === first ? 3 : 2;
  return hooks[by === first ? second : first].warnOnly ? 1 : Infinity;
}

/**
 * The constraints to leave out of a cycle: what other hooks ask of the `warnOnly` ones, else their own `after`, else
 * their `before`, so a check that is to run before another hook still does. None when no `warnOnly` hook closes it.
 */
function lightestOf(cycle: number[], constraints: Constraint[], hooks: HookMetadata[]): Constraint[] {
  const steps = cycle.map((first, index) => {
    const second = cycle[(index + 1) % cycle.length];
    const asked = constraints.filter((constraint) => constraint.first === first && constraint.second === second);
    return { asked, weight: Math.max(...asked.map((constraint) => weightOf(constraint, hooks))) };
  });
  const lightest = Math.min(...steps.map(({ weight }) => weight));
  return lightest === Infinity ? [] : steps.flatMap(({ asked, weight }) => (weight === lightest ? asked : []));
}

/** What the server does with a cycle it starts with: the constraints it leaves out, and where that puts the hooks. */
function outcomeOf(left: Constraint[], cycle: number[], order: number[], hooks: HookMetadata[]): string {
  const idOf = (index: number) => hookIdOf(hooks[index]);
  const without = [...new Set(left.map(({ first, second }) => `'${idOf(first)} before ${idOf(second)}'`))];
  const places = cycle
    .filter((index) => hooks[index].warnOnly)
    .map((index) => {
      const earlier = new Set(order.slice(0, order.indexOf(index)).map(idOf));
      return `${idOf(index)} runs ${earlier.size > 0 ? `after ${joinWithAnd([...earlier])}` : 'first'}`;
    });
  return `The server starts without ${joinWithAnd(without)}, so on this stage ${joinWithAnd(places)}.`;
}

/**
 * `items`, already in priority order, reordered so each hook runs after the hooks its `after` names and before those
 * its `before` names. The hook that declares a constraint is the one that moves: one with `before` takes the place of
 * the earliest hook it names, one with `after` waits for the hooks it names, and every other hook keeps its place. An
 * item `canBeNamed` rejects (a flow's own step) is never a target. Throws a {@link HookOrderCycleError} when the
 * constraints contradict each other. Where a `warnOnly` hook closes the cycle, constraints of that cycle are left out
 * instead, and `onCycle` gets the error with what was done.
 */
export function orderByConstraints<T>(
  items: T[],
  hookOf: (item: T) => HookMetadata,
  canBeNamed: (item: T) => boolean = () => true,
  onCycle?: (error: HookOrderCycleError, outcome: string) => void,
): T[] {
  const hooks = items.map(hookOf);
  if (!hooks.some(hasConstraints)) return items;

  let constraints = constraintsOf(hooks, (index) => canBeNamed(items[index]));
  const cycles: { cycle: number[]; left: Constraint[] }[] = [];
  let placed = placeHooks(hooks.length, constraints);
  while ('cycle' in placed) {
    const { cycle } = placed;
    const left = lightestOf(cycle, constraints, hooks);
    if (left.length === 0) throw cycleError(hooks, cycle);
    cycles.push({ cycle, left });
    constraints = constraints.filter((constraint) => !left.includes(constraint));
    placed = placeHooks(hooks.length, constraints);
  }
  const { order } = placed;
  for (const { cycle, left } of onCycle ? cycles : []) {
    onCycle?.(cycleError(hooks, cycle), outcomeOf(left, cycle, order, hooks));
  }
  return order.map((index) => items[index]);
}

function joinWithAnd(parts: string[]): string {
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts.join('');
}

/** What `hook` names that no other hook of its stage matches, as a warning, or `undefined` when everything matches. */
function unmatchedTargetsWarning(hook: HookMetadata, stageHooks: HookMetadata[]): string | undefined {
  const unmatched = (direction: 'before' | 'after') =>
    (hook[direction] ?? [])
      .filter((target) => !stageHooks.some((other) => !isSameHook(hook, other) && namesHook(target, other)))
      .map((target) => `'${target}' in ${direction}`);
  const listed = [...unmatched('before'), ...unmatched('after')];
  if (listed.length === 0) return undefined;
  const effect = listed.length === 1 ? 'it, so it changes' : 'them, so they change';
  return (
    `Hook ${hookIdOf(hook)} (${hook.type} '${String(hook.stage)}' of '${hook.flow}') names ${joinWithAnd(listed)}, ` +
    `but no hook on that stage matches ${effect} nothing. A target is a plugin name or the class that declares ` +
    'the hook, optionally followed by .method.'
  );
}

function byStage(hooks: Iterable<HookMetadata>): HookMetadata[][] {
  const groups = new Map<string, HookMetadata[]>();
  for (const hook of hooks) {
    const key = `${hook.flow} ${hook.type} ${String(hook.stage)}`;
    const stageHooks = groups.get(key) ?? [];
    stageHooks.push(hook);
    groups.set(key, stageHooks);
  }
  return [...groups.values()];
}

/**
 * The sets of a registry's hooks one run can sort together: per flow, the hooks every run of it can get (an
 * inherited registry's included), alone and with the hooks of each entry class, which join only the runs for it.
 */
export function hookRunsOf(registry: Pick<HookRegistry, 'getHooks' | 'getFlowHooksForOwner'>): HookMetadata[][] {
  const hooks = registry.getHooks();
  const runs: HookMetadata[][] = [];
  for (const flow of new Set(hooks.map((hook) => hook.metadata.flow))) {
    const flowHooks = registry.getFlowHooksForOwner(flow);
    const servedByFlow = new Set<unknown>(flowHooks);
    const entryHooks = new Map<unknown, HookMetadata[]>();
    for (const hook of hooks) {
      if (hook.metadata.flow !== flow || servedByFlow.has(hook)) continue;
      const cls = declaringClassOf(hook.metadata);
      entryHooks.set(cls, [...(entryHooks.get(cls) ?? []), hook.metadata]);
    }
    const shared = flowHooks.map((hook) => hook.metadata);
    runs.push(shared, ...[...entryHooks.values()].map((own) => [...shared, ...own]));
  }
  return runs;
}

/**
 * The startup check of a scope's hooks, given as {@link hookRunsOf} the sets one run can sort together: throws a
 * {@link HookOrderCycleError} when the `before` / `after` options of the hooks of one flow, stage and type in a set
 * form a cycle, and warns once per hook about the targets no hook of its stage, in any set, matches.
 */
export function checkHookOrder(runs: readonly (readonly HookMetadata[])[], warn: (message: string) => void): void {
  const warned = new Set<string>();
  const warnOnce = (message: string, more = '') => {
    if (!warned.has(message)) warn(message + more);
    warned.add(message);
  };
  for (const run of runs) {
    for (const stageHooks of byStage(run)) {
      if (!stageHooks.some(hasConstraints)) continue;
      const byPriority = [...stageHooks].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
      orderByConstraints(
        byPriority,
        (hook) => hook,
        () => true,
        (error, outcome) => warnOnce(error.message, ` ${outcome} FrontMCP 2.0 does not start with this cycle.`),
      );
    }
  }

  for (const stageHooks of byStage(new Set(runs.flat()))) {
    for (const hook of stageHooks) {
      const warning = hasConstraints(hook) ? unmatchedTargetsWarning(hook, stageHooks) : undefined;
      if (warning) warnOnce(warning);
    }
  }
}
