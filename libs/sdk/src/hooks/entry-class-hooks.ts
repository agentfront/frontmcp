// file: libs/sdk/src/hooks/entry-class-hooks.ts

import { tokenName } from '@frontmcp/di';

import {
  type FlowName,
  type FlowPhase,
  type HookMetadata,
  type HookRecord,
  type ProviderRecord,
  type Token,
} from '../common';
import { hooksOfClass, isSameHookPoint } from '../common/decorators/class-hooks';
import { InvalidHookFlowError } from '../errors/mcp.error';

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

function hookLabel({ static: isStatic, method, type, stage, flow }: HookMetadata): string {
  return `${isStatic ? 'static ' : ''}${method}() (${type} '${String(stage)}' of ${flow})`;
}

/** Refuses the hooks of a class of a kind that runs none, such as an `@App`: they would be ignored without a word. */
export function refuseClassHooks(kind: string, cls: Function): void {
  const hooks = hooksOfClass(cls);
  if (hooks.length === 0) return;
  throw new InvalidHookFlowError(
    `The @${kind} class "${cls.name}" declares hooks that would never run: ${hooks.map(hookLabel).join(', ')}. ` +
      `Declare them on a provider or a plugin instead.`,
  );
}

/** The classes whose instances {@link refuseUnknownHooks} found to have no hook it does not know. */
const knownInstanceClasses = new WeakMap<ProviderRecord, WeakSet<Function>>();

/**
 * Refuses an instance the factory of a CONTEXT-scoped provider built when its class has hooks: the class is known only
 * now, and the hooks a flow runs are registered at startup, from the class in `provide` when there is one.
 */
export function refuseUnknownHooks(provider: ProviderRecord, instance: unknown): void {
  const cls: unknown = typeof instance === 'object' && instance !== null ? instance.constructor : undefined;
  if (typeof cls !== 'function' || cls === provider.provide) return;
  const known = knownInstanceClasses.get(provider) ?? new WeakSet<Function>();
  if (known.has(cls)) return;
  const registered = typeof provider.provide === 'function' ? hooksOfClass(provider.provide) : [];
  const unknown = hooksOfClass(cls).filter((hook) => !registered.includes(hook));
  if (unknown.length > 0) {
    throw new InvalidHookFlowError(
      `The class "${cls.name}" declares hooks that would never run: ${unknown.map(hookLabel).join(', ')}. The factory ` +
        `of a CONTEXT-scoped provider builds it, so its hooks are not known when the server starts. ` +
        `Give the provider the class: { provide: ${cls.name}, useFactory }.`,
    );
  }
  knownInstanceClasses.set(provider, known.add(cls));
}

/**
 * Refuses what a provider's factory or value gave when it lacks hooks that the class in `provide` declares: a flow runs
 * the hooks of the instance, so those would be ignored without a word. A host that wants none names another class
 * (`useClass`).
 */
export function refuseMissingHooks(token: Token, instance: unknown): void {
  const declared = typeof token === 'function' ? hooksOfClass(token) : [];
  if (declared.length === 0) return;
  const cls: unknown = typeof instance === 'object' && instance !== null ? instance.constructor : undefined;
  const found = typeof cls === 'function' ? hooksOfClass(cls) : [];
  const missing = declared.filter((hook) => !found.some((other) => isSameHookPoint(other, hook)));
  if (missing.length === 0) return;
  throw new InvalidHookFlowError(
    `The provider "${tokenName(token)}" declares hooks that would never run: ${missing.map(hookLabel).join(', ')}. ` +
      `Its factory or value gave no instance of the class.`,
  );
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

/** The error for a hook on a member that holds no function: a setter, or an inherited method a plain value overrides. */
export function notAFunctionMessage(className: string, { type, stage, flow, method }: HookMetadata): string {
  return (
    `The hook ${className}.${method} (${type} '${String(stage)}' of '${flow}') would never run: ${method} is not a ` +
    'method, nor a getter or a field that holds a function.'
  );
}
