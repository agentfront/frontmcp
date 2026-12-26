import { type HookMetadata } from '../common';
import { hooksOfClass, staticTargetOf } from '../common/decorators/class-hooks';
import { HookTargetNotDefinedError } from '../errors';
import { InvalidHookFlowError } from '../errors/mcp.error';
import { notAFunctionMessage } from '../hooks/entry-class-hooks';
import { hookClassName, hookOwnerName, orderByConstraints } from '../hooks/hook-order';
import { sourceMetadataOf } from '../hooks/hooks.utils';
import { runsOnOwnSlice } from '../hooks/own-app-slices';

export type StageEntry<C> = {
  /** `next` is passed only to an Around hook: it runs the rest of the stage. */
  method: (ctx: C, next?: () => Promise<void>) => Promise<void>;
  /** The flow step or hook this entry runs. */
  hook: HookMetadata;
  /** Set on the flow's own steps, which a hook's `before` or `after` cannot name. */
  flowStep?: boolean;
  _priority: number;
  _order: number;
};

export type StageMap<C> = Record<string, StageEntry<C>[]>;

/**
 * Runs one hook a plugin, app or entry injected into a flow, so the run's observers can wrap it: `run` when its
 * `filter` passes (`admitted`), else `skip`. A list flow checks `admitted` on the state the hook itself gets.
 */
export type HookRunner = (
  hook: { stage: string; target: unknown; metadata: HookMetadata },
  steps: { admitted: () => Promise<boolean>; run: () => Promise<void>; skip: () => Promise<void> },
) => Promise<void>;

const runAdmittedHook: HookRunner = async (_hook, { admitted, run, skip }) => ((await admitted()) ? run() : skip());

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

const CACHE: WeakMap<Function, StageMap<any>> = new WeakMap();

/** The `next` a stage body or a will/did hook gets: nothing wraps it. */
const NO_NEXT = async () => undefined;

/** Each list in priority order, then registration order, with the hooks its `before` / `after` options move. */
export function sortStageMap<C>(table: StageMap<C>) {
  for (const key of Object.keys(table)) {
    const list = table[key];
    list.sort((a, b) => a._priority - b._priority || a._order - b._order);
    const ordered = orderByConstraints(
      list,
      (entry) => entry.hook,
      (entry) => !entry.flowStep,
    );
    if (ordered !== list) list.splice(0, list.length, ...ordered);
  }
}

export function cloneStageMap<C>(table: StageMap<C>): StageMap<C> {
  const out: StageMap<C> = {};
  for (const [k, v] of Object.entries(table)) out[k] = v.slice();
  return out;
}

export function resolveStageKey(type: HookMetadata['type'], stage: string) {
  return type === 'stage' ? stage : `${type}${cap(stage)}`;
}

export function collectFlowHookMap<C>(FlowClass: any): StageMap<C> {
  const cached = CACHE.get(FlowClass as any);
  if (cached) {
    return cached;
  }

  const sorted = hooksOfClass(FlowClass)
    .map((m, i) => ({ m, i }))
    .sort((a, b) => (a.m.priority ?? 0) - (b.m.priority ?? 0) || a.i - b.i)
    .map((x) => x.m);

  const table: StageMap<C> = {};
  let order = 0;

  for (const m of sorted) {
    const resolved = resolveStageKey(m.type, m.stage);

    const entry: StageEntry<C> = {
      hook: m,
      flowStep: true,
      _priority: m.priority ?? 0,
      _order: order++,
      method: async (ctx: any, next = NO_NEXT) => {
        const skipHook = () => (m.type === 'around' ? next() : undefined);
        const target = m.static ? (staticTargetOf(FlowClass, m) as any) : ctx;
        const impl =
          typeof (m as any).method === 'function'
            ? (m as any).method
            : target?.[(m.key ?? m.method) as keyof typeof target];

        // What a field or a getter of the flow class holds shows on the flow's instance only
        if (typeof impl !== 'function') throw new InvalidHookFlowError(notAFunctionMessage(FlowClass.name, m));
        if (m.filter && !(await m.filter(ctx))) return skipHook();

        if (m.type === 'around') {
          return impl.call(target, ctx, next);
        } else {
          return impl.call(target, ctx);
        }
      },
    };

    (table[resolved] ??= []).push(entry);
  }

  sortStageMap(table);
  CACHE.set(FlowClass as any, table);
  return table;
}

/**
 * Whether `hook` is `earlier` declared again by the class, in one registration of it: where both let a call through, the
 * method runs once, as the earlier one. Another registration, such as the same class on another app, is never one, nor
 * is a hook of a list flow that gets items the earlier one did not.
 */
function isRepeatOf(earlier: HookMetadata, hook: HookMetadata, isListFlow: boolean): boolean {
  return (
    earlier.declaredAgain === hook.declaredAgain &&
    (!isListFlow || !runsOnOwnSlice(earlier) || earlier.appliesTo === hook.appliesTo)
  );
}

/** Adds the hooks `metas` to `table`. `ran` holds the hooks of the run that ran when their stage last did. */
export function mergeHookMetasIntoStageMap<C>(
  FlowClass: any,
  table: StageMap<C>,
  metas: HookMetadata[],
  orderStart = 100_000,
  runHook: HookRunner = runAdmittedHook,
  ran: Set<HookMetadata> = new Set(),
) {
  let order = orderStart;

  const sorted = metas
    .map((m, i) => ({ m, i }))
    .sort((a, b) => (a.m.priority ?? 0) - (b.m.priority ?? 0) || a.i - b.i)
    .map((x) => x.m);
  const isListFlow = !!FlowClass?.listHookSlices;

  for (const m of sorted) {
    const resolved = resolveStageKey(m.type, m.stage);
    const steps = (table[resolved] ??= []);
    // Of this call, or added when the run started: a hook can join it when another one switches the entry
    const repeated = m.declaredAgain
      ? steps.map(({ hook }) => hook).filter((earlier) => isRepeatOf(earlier, m, isListFlow))
      : [];

    const entry: StageEntry<C> = {
      hook: m,
      _priority: m.priority ?? 0,
      _order: order++,
      method: async (ctx: any, next = NO_NEXT) => {
        const skipHook = () => (m.type === 'around' ? next() : undefined);
        const target = m.target;
        if (!target) throw new HookTargetNotDefinedError(m.method);
        const impl: unknown =
          typeof (m as any).method === 'function'
            ? (m as any).method
            : target[(m.key ?? m.method) as keyof typeof target];

        // The startup check sees no field of an entry class, and does not call a getter
        if (typeof impl !== 'function') {
          const source = sourceMetadataOf(m);
          // What a factory gave can be of another class than the provider's
          const declaring = source === m ? hookOwnerName(m) : hookClassName(source);
          throw new InvalidHookFlowError(notAFunctionMessage(declaring, m));
        }

        return runHook(
          { stage: resolved, target, metadata: m },
          {
            admitted: async () => {
              ran.delete(m);
              if (repeated.some((earlier) => ran.has(earlier)) || (m.filter && !(await m.filter(ctx)))) return false;
              ran.add(m);
              return true;
            },
            run: async () => (m.type === 'around' ? impl.call(target, ctx, next) : impl.call(target, ctx)),
            skip: async () => skipHook(),
          },
        );
      },
    };

    steps.push(entry);
  }

  sortStageMap(table);
}

const HOOK_TYPES_IN_RUN_ORDER = ['will', 'around', 'stage', 'did', 'finally'] as const;

/** `will SomePlugin.method (0, before cache)`: a step's type, the class that declares it, its method, its priority and constraints. */
function describeStep(hook: HookMetadata, flowClassName: string): string {
  // A plugin or provider hook's `target` is the instance its method runs on.
  const target: unknown = hook.target;
  const owner =
    typeof target === 'function' ? target.name : target && typeof target === 'object' ? target.constructor.name : '';
  const placement = [
    hook.priority ?? 0,
    ...(hook.before ?? []).map((name) => `before ${name}`),
    ...(hook.after ?? []).map((name) => `after ${name}`),
  ];
  return `${hook.type} ${owner || flowClassName}.${hook.method} (${placement.join(', ')})`;
}

/** One line per stage of `stages` that `resolved` adds a hook to over `base`, listing its steps in the order they run. */
export function describeHookOrder<C>(
  stages: readonly string[],
  base: StageMap<C>,
  resolved: StageMap<C>,
  flowClassName: string,
): string[] {
  const lines: string[] = [];
  for (const stage of stages) {
    const keys = HOOK_TYPES_IN_RUN_ORDER.map((type) => resolveStageKey(type, stage));
    if (!keys.some((key) => (resolved[key]?.length ?? 0) > (base[key]?.length ?? 0))) continue;

    const [will, around, body, did, after] = keys.map((key) =>
      (resolved[key] ?? []).map((entry) => describeStep(entry.hook, flowClassName)),
    );
    const wrapped = around.reduceRight((inner, outer) => `${outer} [ ${inner} ]`, body.join(' → '));
    lines.push(`  ${stage}: ${[...will, wrapped, ...did, ...after].filter(Boolean).join(' → ')}`);
  }
  return lines;
}
