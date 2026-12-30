// file: libs/sdk/src/hooks/entry-class-hooks.ts

import { type FlowName, type FlowPhase, type HookMetadata, type HookRecord } from '../common';
import { hooksOfClass } from '../common/decorators/class-hooks';

/** A flow's plan: its stages by phase. */
type EntryFlowPlan = Partial<Record<FlowPhase, readonly string[]>>;

/**
 * Where the hooks an entry class (`@Tool`, `@Resource`, `@Prompt`, `@Agent`, `@Job`) declares join a
 * run of the flow that serves the entry. Instance methods run on the instance built for the call, so
 * they join while the stage that builds it runs; `static` methods need no instance and join when the
 * run starts (#701).
 */
export interface EntryClassHooksJoin {
  /** The flow that serves the entry (`tools:call-tool`, ...). */
  flow: FlowName;
  /** That flow's plan. */
  plan: EntryFlowPlan;
  /** The stage that builds the entry's instance. */
  contextStage: string;
}

const contextStageByFlow = new Map<string, string>();

/** Declare where an entry class's hooks join its flow, and remember the flow's context stage for the hook order log. */
export function entryClassHooksJoin(join: EntryClassHooksJoin): EntryClassHooksJoin {
  contextStageByFlow.set(join.flow, join.contextStage);
  return join;
}

/** The stage of `flow` that builds an entry's instance, when an entry class joins that flow. */
export function entryContextStageOf(flow: string): string | undefined {
  return contextStageByFlow.get(flow);
}

/** The stages of a plan, in the order a run reaches them. */
function stagesInOrder(plan: EntryFlowPlan): string[] {
  return [
    ...(plan.pre ?? []),
    ...(plan.execute ?? []),
    ...(plan.post ?? []),
    ...(plan.finalize ?? []),
    ...(plan.error ?? []),
  ];
}

/**
 * The hooks an entry class declares that can never run, each described for a startup error:
 * - on its own flow, an instance method on a stage the run passes before the entry's instance exists
 *   (and `Will` or `Around` on the stage that builds it); a `static` method runs without an instance,
 *   so it may hook any stage of the entry's own flow (#701);
 * - on a list flow, which lists entries without building any instance or resolving one entry.
 */
export function describeUnreachableEntryClassHooks(
  hooks: readonly HookRecord[],
  join: EntryClassHooksJoin,
  listFlows: readonly string[],
): string[] {
  const stages = stagesInOrder(join.plan);
  const contextIndex = stages.indexOf(join.contextStage);
  const problems: string[] = [];
  for (const { metadata } of hooks) {
    const label = hookLabel(metadata);
    if (listFlows.includes(metadata.flow)) {
      problems.push(`${label}: list flows build no entry instance and resolve no single entry to run it for`);
      continue;
    }
    if (metadata.flow !== join.flow || metadata.static) continue;
    const index = stages.indexOf(String(metadata.stage));
    const tooEarly =
      index !== -1 &&
      (index < contextIndex || (index === contextIndex && (metadata.type === 'will' || metadata.type === 'around')));
    if (tooEarly) {
      problems.push(
        `${label}: runs before '${join.contextStage}' builds the instance it runs on; ` +
          `declare it as a static method to run it without an instance`,
      );
    }
  }
  return problems;
}

/** `hooks` without those that would never run and that startup only warns about (`warnOnly`): it names them once. */
export function leaveOutUnreachable(
  hooks: HookRecord[],
  entry: { kind: string; provide: unknown; join: EntryClassHooksJoin; listFlows: readonly string[] },
  warn: (message: string) => void,
): HookRecord[] {
  const { kind, provide, join, listFlows } = entry;
  const problems: string[] = [];
  const reachable = hooks.filter((hook) => {
    const { flow, method, warnOnly } = hook.metadata;
    if (!warnOnly) return true;
    const found =
      flow === join.flow || listFlows.includes(flow)
        ? describeUnreachableEntryClassHooks([hook], join, listFlows)
        : [`${method}() on ${flow}: that flow serves no ${kind.toLowerCase()}`];
    problems.push(...found);
    return found.length === 0;
  });
  if (problems.length > 0) {
    const className = (provide as { name?: string } | undefined)?.name ?? 'Unknown';
    warn(
      `${unreachableHooksMessage(kind, className, problems)} ` +
        'The server starts without these hooks; FrontMCP 2.0 does not start with them.',
    );
  }
  return reachable;
}

/** A hook as the messages about hooks that never run name it. */
export function hookLabel({ static: isStatic, method, type, stage, flow }: HookMetadata): string {
  return `${isStatic ? 'static ' : ''}${method}() (${type} '${String(stage)}' of ${flow})`;
}

/** The startup error for an entry class whose hooks would never run. */
export function unreachableHooksMessage(kind: string, className: string, problems: readonly string[]): string {
  return (
    `${kind} "${className}" declares hooks that would never run: ${problems.join('; ')}. ` +
    `Hooks declared as instance methods on a ${kind.toLowerCase()} class run on the instance built for each call; ` +
    `static methods run without one, from the first stage of a call. ` +
    `Declare hooks for list flows on a provider or a plugin instead.`
  );
}

const warnedClasses = new WeakSet<Function>();

/** Warns, once, about the hooks of a class of a kind that runs none, such as an `@App`. */
export function warnOfClassHooks(kind: string, cls: Function): void {
  if (warnedClasses.has(cls)) return;
  const hooks = hooksOfClass(cls);
  if (hooks.length === 0) return;
  warnedClasses.add(cls);
  console.warn(
    `[hook] The @${kind} class "${cls.name}" declares hooks that never run: ${hooks.map(hookLabel).join(', ')}. ` +
      'Declare them on a provider or a plugin instead. FrontMCP 2.0 does not start with them.',
  );
}

/** The warning about a hook on a member that holds no function: a setter, or an inherited method a value overrides. */
export function warnNotAFunction(className: string, { type, stage, flow, method }: HookMetadata): void {
  console.warn(
    `[hook] The hook ${className}.${method} (${type} '${String(stage)}' of '${flow}') never runs: ${method} is not a ` +
      'method, nor a getter or a field that holds a function. FrontMCP 2.0 refuses this hook.',
  );
}
