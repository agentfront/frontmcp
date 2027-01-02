/**
 * Flow Hook Decorators
 *
 * This module provides decorators for defining flow stages and lifecycle hooks.
 * Supports both legacy TypeScript decorators and TC39 Stage 3 decorators.
 */

import { InvalidDecoratorMetadataError } from '../../errors/decorator.errors';
import { currentFlowName } from '../flow/flow-name.utils';
import { hookOptionsSchema, type FlowName, type HookMetadata, type HookOptions, type HookStageType } from '../metadata';
import { FrontMcpFlowHookTokens } from '../tokens';
import {
  declareHookOnMethod,
  declareLegacyHook,
  declareStandardHook,
  hooksOnMethod,
  ownStandardHooksOf,
} from './class-hooks';
import { isTC39MemberContext } from './decorator-utils';

/** The hooks standard (TC39) decorators declare on a class itself. */
export function resolvePendingTC39HooksForClass(ctor: Function): HookMetadata[] {
  return ownStandardHooksOf(ctor);
}

/** The same as {@link resolvePendingTC39HooksForClass}. */
export function peekPendingTC39HooksForClass(ctor: Function): HookMetadata[] {
  return ownStandardHooksOf(ctor);
}

/**
 * Declare a hook on a method without a decorator
 * @internal
 */
export function registerPendingTC39Hook(method: Function, meta: HookMetadata): void {
  declareHookOnMethod(method, meta);
}

/**
 * The hooks standard decorators declare on a method
 * @internal
 */
export function consumePendingTC39Hooks(method: Function): HookMetadata[] {
  return hooksOnMethod(method);
}

/** The method a Stage, Will, Did or Finally hook decorates: the runner calls it with the flow (`FlowCtxOf<Name>`). */
export type FlowHookMethod<Ctx> = (ctx: Ctx) => unknown;

/** The method an Around hook decorates: `next()` runs the rest of the stage, and rejects when it fails. */
export type AroundFlowHookMethod<Ctx> = (ctx: Ctx, next: () => Promise<void>) => unknown;

/** A hook decorator: the method's parameter must be the flow's ctx or a structural subset of it, or be omitted. */
export type FlowHookDecorator<Method> = <T extends Method>(
  target: object,
  propertyKey: string | symbol,
  descriptor: TypedPropertyDescriptor<T>,
) => void;

/** Throws where the hook is declared when its `appliesTo`, `before` or `after` is not one the SDK can apply. */
function assertHookOptions(type: HookStageType, stage: string, opts: unknown): void {
  const parsed = hookOptionsSchema.safeParse(opts);
  if (parsed.success) return;
  const [issue] = parsed.error.issues;
  const decoratorName = `${type[0].toUpperCase()}${type.slice(1)}('${stage}')`;
  throw new InvalidDecoratorMetadataError(decoratorName, String(issue?.path[0] ?? 'options'), issue?.message ?? '');
}

/**
 * Base factory for creating hook decorators
 * Works with both legacy TypeScript and TC39 Stage 3 decorators
 */
function make(flow: FlowName, type: HookStageType) {
  return function <Ctx, T extends string, Method>(stage: T, opts: HookOptions<Ctx> = {}): FlowHookDecorator<Method> {
    assertHookOptions(type, stage, opts);
    return (target: any, keyOrContext: any, _desc?: PropertyDescriptor): any => {
      const { filter, ...rest } = opts;
      const standard = isTC39MemberContext(keyOrContext) ? keyOrContext : undefined;
      const name: string | symbol = standard ? standard.name : keyOrContext;

      const meta: HookMetadata = {
        ...rest,
        [FrontMcpFlowHookTokens.type]: true,
        flow: currentFlowName(flow),
        type,
        stage,
        method: String(name),
        ...(typeof name === 'symbol' ? { key: name } : {}),
        filter,
        // A standard decorator has no class yet: the registration sets the target
        target: standard ? null : target,
        static: standard ? standard.static : typeof target === 'function',
      };

      if (!standard) {
        declareLegacyHook(meta.static ? target : target.constructor, meta);
        return undefined;
      }
      if (standard.kind === 'setter') {
        throw new InvalidDecoratorMetadataError(
          `${type}('${stage}')`,
          meta.method,
          'a setter returns no function to run: declare the hook on a method, or on the getter',
        );
      }
      if (standard.private) {
        console.warn(
          `[hook] ${type}('${stage}') on ${meta.method} never runs: a flow cannot call a #private method. ` +
            `Declare the method without '#'.`,
        );
        return undefined;
      }
      declareStandardHook(target, standard, meta);
      return undefined;
    };
  };
}

/**
 * Creates a typed Stage hook decorator for a specific flow
 * @example
 * ```typescript
 * const { Stage } = FlowHooksOf('http:request');
 *
 * class HttpRequestFlow {
 *   @Stage('checkAuthorization')
 *   async checkAuthorization() { ... }
 * }
 * ```
 */
export function StageHookOf<Name extends FlowName>(flow: Name) {
  type T = ExtendFlows[Name]['stage'];
  type Ctx = ExtendFlows[Name]['ctx'];
  const base = make(flow, 'stage');
  return function (stage: T, opts: HookOptions<Ctx> = {}) {
    return base<Ctx, T, FlowHookMethod<Ctx>>(stage, opts);
  };
}

/**
 * Creates a typed Will hook decorator (runs before stage)
 */
export function WillHookOf<Name extends FlowName>(flow: Name) {
  type T = ExtendFlows[Name]['stage'];
  type Ctx = ExtendFlows[Name]['ctx'];
  const base = make(flow, 'will');
  return function (stage: T, opts: HookOptions<Ctx> = {}) {
    return base<Ctx, T, FlowHookMethod<Ctx>>(stage, opts);
  };
}

/**
 * Creates a typed Did hook decorator (runs after the stage succeeds, and not when it fails)
 */
export function DidHookOf<Name extends FlowName>(flow: Name) {
  type T = ExtendFlows[Name]['stage'];
  type Ctx = ExtendFlows[Name]['ctx'];
  const base = make(flow, 'did');
  return function (stage: T, opts: HookOptions<Ctx> = {}) {
    return base<Ctx, T, FlowHookMethod<Ctx>>(stage, opts);
  };
}

/**
 * Creates a typed Around hook decorator (wraps stage execution)
 */
export function AroundHookOf<Name extends FlowName>(name: Name) {
  type T = ExtendFlows[Name]['stage'];
  type Ctx = ExtendFlows[Name]['ctx'];
  const base = make(name, 'around');
  return function (stage: T, opts: HookOptions<Ctx> = {}) {
    return base<Ctx, T, AroundFlowHookMethod<Ctx>>(stage, opts);
  };
}

/**
 * Creates a typed Finally hook decorator (runs after the stage whatever its outcome; cannot change it)
 */
export function FinallyHookOf<Name extends FlowName>(name: Name) {
  type T = ExtendFlows[Name]['stage'];
  type Ctx = ExtendFlows[Name]['ctx'];
  const base = make(name, 'finally');
  return function (stage: T, opts: HookOptions<Ctx> = {}) {
    return base<Ctx, T, FlowHookMethod<Ctx>>(stage, opts);
  };
}

/**
 * Creates all hook decorators for a specific flow
 * @example
 * ```typescript
 * const { Stage, Will, Did, Around, Finally } = FlowHooksOf('http:request');
 *
 * class HttpRequestFlow {
 *   @Stage('checkAuthorization')
 *   async checkAuthorization() { ... }
 *
 *   @Will('execute', { priority: 10 })
 *   async beforeExecute() { ... }
 * }
 * ```
 */
export function FlowHooksOf<Name extends FlowName>(name: Name) {
  return {
    Stage: StageHookOf(name),
    Will: WillHookOf(name),
    Did: DidHookOf(name),
    Around: AroundHookOf(name),
    Finally: FinallyHookOf(name),
  };
}
