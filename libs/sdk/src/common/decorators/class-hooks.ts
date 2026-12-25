import { InvalidDecoratorMetadataError } from '../../errors/decorator.errors';
import type { HookMetadata } from '../metadata';
import { FrontMcpFlowHookTokens } from '../tokens';
import { MemberMetadataStore, type TC39MemberContext } from './decorator-utils';

/** The hooks standard (TC39) decorators declare. Legacy TypeScript decorators keep theirs as `Reflect` metadata. */
const standardHooks = new MemberMetadataStore<HookMetadata>(FrontMcpFlowHookTokens.hooks);

/** Keep a hook a legacy TypeScript decorator declares on `ctor`, apart from the hooks of its base class. */
export function declareLegacyHook(ctor: Function, hook: HookMetadata): void {
  const own: HookMetadata[] = Reflect.getOwnMetadata(FrontMcpFlowHookTokens.hooks, ctor) ?? [];
  Reflect.defineMetadata(FrontMcpFlowHookTokens.hooks, [...own, hook], ctor);
}

/** Keep a hook a standard decorator declares on `member`: a method, a getter or an accessor, or no value for a field. */
export function declareStandardHook(member: unknown, context: TC39MemberContext, hook: HookMetadata): void {
  if (standardHooks.store(member, context, hook)) return;
  throw new InvalidDecoratorMetadataError(
    `${hook.type}('${hook.stage}')`,
    hook.method,
    `the compiler gives a ${context.kind} decorator no class metadata: declare the hook on a method`,
  );
}

/** Keep a hook by its method alone, for a caller that has no decorator context. */
export function declareHookOnMethod(method: Function, hook: HookMetadata): void {
  standardHooks.storeByMember(method, hook);
}

/** The hooks standard decorators declare on the members of `ctor` itself, not of its base classes. */
export function ownStandardHooksOf(ctor: Function): HookMetadata[] {
  const hooks = standardHooks.ownOf(ctor);
  // Standard decorators run on static members first, legacy ones last; hooks of one priority run in this order
  return [...hooks.filter((hook) => !hook.static), ...hooks.filter((hook) => hook.static)];
}

export function hooksOnMethod(method: Function): HookMetadata[] {
  return standardHooks.ofMember(method);
}

/** Whether two hooks are on one member of a class, for the same flow, type and stage. */
export function isSameHookPoint(a: HookMetadata, b: HookMetadata): boolean {
  return (
    a.method === b.method &&
    a.key === b.key &&
    !!a.static === !!b.static &&
    a.flow === b.flow &&
    a.type === b.type &&
    a.stage === b.stage
  );
}

/**
 * Whether `own` takes the place of the same hook of the base class. The class has both where `own` has another `filter`
 * or `appliesTo`, which runs it for other calls, or leaves out a `priority`, `before` or `after` of the base class, which
 * gives it another place: one hook in one place could not keep the order both have among the other hooks.
 */
function replaces(own: HookMetadata, inherited: HookMetadata): boolean {
  const leavesOut = (option: 'before' | 'after') => own[option] === undefined && !!inherited[option]?.length;
  return (
    isSameHookPoint(own, inherited) &&
    own.filter === inherited.filter &&
    (own.appliesTo ?? 'own-app') === (inherited.appliesTo ?? 'own-app') &&
    !(own.priority === undefined && inherited.priority) &&
    !leavesOut('before') &&
    !leavesOut('after')
  );
}

/** The class the prototype of `cls` inherits from. */
function classOfPrototype({ prototype }: Function): unknown {
  return prototype && Object.getPrototypeOf(prototype)?.constructor;
}

/**
 * A class and the classes it is made of, base classes first. Another decorator can put a Proxy or a function in the
 * place of a class: `prototype.constructor` is then the class itself, or the class is the base of a prototype the
 * function has of its own (`Object.create(cls.prototype)`, `util.inherits`).
 */
export function classesOf(ctor: Function): Function[] {
  const seen = new Set<unknown>([Function.prototype, Object]);
  const classes: Function[] = [];
  const visit = (cls: unknown) => {
    if (typeof cls !== 'function' || seen.has(cls)) return;
    seen.add(cls);
    visit(Object.getPrototypeOf(cls));
    visit(classOfPrototype(cls));
    visit(cls.prototype?.constructor);
    classes.push(cls);
  };
  visit(ctor);
  return classes;
}

/** The class a static hook runs on: a function another decorator put in the place of `cls` can lack its static methods. */
export function staticTargetOf(cls: Function, { key, method }: HookMetadata): Function {
  const mostDerivedFirst = classesOf(cls).reverse();
  return mostDerivedFirst.find((holder) => (key ?? method) in holder) ?? cls;
}

/**
 * The hooks a class declares and those it inherits, the base class's first, whichever kind of decorator each class was
 * compiled with. A method that is overridden without a decorator stays the hook its base class made of it. One the
 * class declares as the same hook again takes the place of the inherited one in the list, so it runs once, where the
 * base class has it among its hooks. The class has both when the new one has another `filter` or `appliesTo`, or leaves
 * out a `priority`, `before` or `after` of the base class.
 */
export function hooksOfClass(ctor: Function): HookMetadata[] {
  let hooks: HookMetadata[] = [];
  for (const declaring of classesOf(ctor)) {
    const legacy: HookMetadata[] = Reflect.getOwnMetadata(FrontMcpFlowHookTokens.hooks, declaring) ?? [];
    const own = [...legacy, ...ownStandardHooksOf(declaring)];
    if (own.length === 0) continue;
    const inPlace = hooks.map((inherited) => own.find((hook) => replaces(hook, inherited)) ?? inherited);
    hooks = [...new Set([...inPlace, ...own])];
  }
  return hooks;
}
