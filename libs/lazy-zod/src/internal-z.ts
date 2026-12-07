import { z as realZ, type ZodTypeAny } from 'zod';

import { HEAVY_FACTORIES, LEAF_FACTORIES } from './factories';
import { LAZY_TARGET, LazyZodSchema, wrapLazy } from './lazy-schema';
import { createLazyZ, type SchemaFactory, type StandInFactory, type z } from './lazy-z';
import { withoutRecursionWalk } from './memoizer';
import { isLazy } from './utils';

const BUILT_WITH_PARENT: unique symbol = Symbol('builtWithParent');

const NO_ARGS: readonly unknown[] = Object.freeze([]);
const JITLESS = Object.freeze({ jitless: true });

/**
 * A stand-in keeps what it is built from in fields: a closure per stand-in would cost more than the stand-in. A process
 * defines thousands, so each keeps only its arguments and what it chains from, and whether it is built with its
 * parent is its class's (#948).
 */
abstract class InternalLazySchema extends LazyZodSchema {
  declare readonly [BUILT_WITH_PARENT]: boolean;
  private args: readonly unknown[];

  protected constructor(args: readonly unknown[]) {
    super();
    // Most calls pass nothing (`z.string()`, `.optional()`): they share one empty list
    this.args = args.length === 0 ? NO_ARGS : args;
  }

  override materialize(): ZodTypeAny {
    if (this._resolved === undefined) this._resolved = this.build(InternalLazySchema.buildOnce);
    return this._resolved;
  }

  private static buildOnce(this: InternalLazySchema): ZodTypeAny {
    const built = this.buildWith(this.args);
    this.args = NO_ARGS;
    return built;
  }

  protected abstract buildWith(args: readonly unknown[]): ZodTypeAny;

  protected override build(factory: () => ZodTypeAny): ZodTypeAny {
    return withoutRecursionWalk(() => factory.call(this));
  }

  /**
   * FrontMCP's own schemas parse without zod's JIT: it compiles a function per object schema on its first parse, whose
   * source and garbage cost a server more than the parses it speeds up (#948). A caller's `jitless` wins.
   */
  override hotPathMethod(real: ZodTypeAny, key: string): (...args: unknown[]) => unknown {
    const method = (real as unknown as Record<string, (data: unknown, params?: object) => unknown>)[key];
    return (...args: unknown[]) => {
      const [data, params] = args as [unknown, object | undefined];
      return method.call(real, data, params === undefined ? JITLESS : { jitless: true, ...params });
    };
  }

  override chain(method: string, args: unknown[]): unknown {
    const Chained = this[BUILT_WITH_PARENT] && args.every(holdsOnlyLeaves) ? LeafChainedStandIn : ChainedStandIn;
    return wrapLazy(new Chained(this, method, args));
  }
}

/** A factory of zod's own namespace, which every internalZ factory is, called with zod as `this`. */
class FactoryStandIn extends InternalLazySchema {
  constructor(
    private readonly factory: SchemaFactory,
    args: readonly unknown[],
  ) {
    super(args);
  }

  protected buildWith(args: readonly unknown[]): ZodTypeAny {
    return this.factory.apply(realZ, args.map(withBuiltChildren));
  }
}

class ChainedStandIn extends InternalLazySchema {
  private parent: InternalLazySchema | undefined;

  constructor(
    parent: InternalLazySchema,
    private readonly method: string,
    args: readonly unknown[],
  ) {
    super(args);
    this.parent = parent;
  }

  protected buildWith(args: readonly unknown[]): ZodTypeAny {
    const real = (this.parent as InternalLazySchema).materialize() as unknown as Record<string, SchemaFactory>;
    const built = real[this.method](...args.map(withBuiltChildren));
    this.parent = undefined;
    return built;
  }
}

/** The stand-ins built with their parent: their arguments hold leaves only, which the parent's build builds too. */
class LeafFactoryStandIn extends FactoryStandIn {}
class LeafChainedStandIn extends ChainedStandIn {}
for (const [StandIn, builtWithParent] of [
  [InternalLazySchema, false],
  [LeafFactoryStandIn, true],
  [LeafChainedStandIn, true],
] as const) {
  Object.defineProperty(StandIn.prototype, BUILT_WITH_PARENT, { value: builtWithParent });
}

function targetOf(value: unknown): LazyZodSchema | undefined {
  return isLazy(value) ? (value as Record<symbol, LazyZodSchema>)[LAZY_TARGET] : undefined;
}

function isLeaf(value: unknown): boolean {
  const target = targetOf(value);
  return target === undefined || (target instanceof InternalLazySchema && target[BUILT_WITH_PARENT]);
}

function builtChild(value: unknown): unknown {
  const target = targetOf(value);
  return target && (target.isMaterialized || isLeaf(value)) ? target.materialize() : value;
}

/** A plain object of data properties: a getter can be a recursive reference, so it is never read. */
function isShape(value: unknown): value is object {
  if (value === null || typeof value !== 'object' || isLazy(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Object.values(Object.getOwnPropertyDescriptors(value)).every((descriptor) => 'value' in descriptor);
}

function childrenOf(arg: unknown): unknown[] {
  if (Array.isArray(arg)) return arg;
  if (isShape(arg)) return Reflect.ownKeys(arg).map((key) => (arg as Record<PropertyKey, unknown>)[key]);
  return [arg];
}

function holdsOnlyLeaves(arg: unknown): boolean {
  return childrenOf(arg).every(isLeaf);
}

function withBuiltChildren(arg: unknown): unknown {
  if (Array.isArray(arg)) {
    const built = arg.map(builtChild);
    return built.some((child, index) => child !== arg[index]) ? built : arg;
  }
  if (!isShape(arg)) return builtChild(arg);
  const descriptors = Object.getOwnPropertyDescriptors(arg) as Record<PropertyKey, PropertyDescriptor>;
  let changed = false;
  for (const key of Reflect.ownKeys(descriptors)) {
    const built = builtChild(descriptors[key].value);
    if (built !== descriptors[key].value) {
      descriptors[key] = { ...descriptors[key], value: built };
      changed = true;
    }
  }
  return changed ? Object.create(Object.getPrototypeOf(arg), descriptors) : arg;
}

/**
 * `z.instanceof(cls)`, where `z.instanceof(Object)` passes a stand-in without building it: whatever a stand-in builds is
 * an object, and building it to walk its prototypes would build every schema a metadata object holds (#948).
 */
function instanceOfPassingStandIns(this: object, ...args: unknown[]): ZodTypeAny {
  const schema = (realZ.instanceof as SchemaFactory).apply(this, args);
  if (args[0] !== Object) return schema;
  const internals = schema._zod as { check?: (payload: { value: unknown }) => void };
  const check = internals.check;
  if (check) internals.check = (payload) => (isLazy(payload.value) ? undefined : check(payload));
  return schema;
}

const deferEveryFactory: StandInFactory = (name, args, factory) => {
  const StandIn = LEAF_FACTORIES.has(name) && args.every(holdsOnlyLeaves) ? LeafFactoryStandIn : FactoryStandIn;
  return wrapLazy(new StandIn(name === 'instanceof' ? instanceOfPassingStandIns : factory, args));
};

/** FrontMCP's own `z`: every factory returns a stand-in that builds its leaf children with it. Not public API. */
export const internalZ: typeof realZ = createLazyZ(
  realZ,
  new Set([...HEAVY_FACTORIES, ...LEAF_FACTORIES]),
  deferEveryFactory,
);

/* eslint-disable @typescript-eslint/no-namespace -- the same aliases as z's */
export namespace internalZ {
  export type infer<T> = z.infer<T>;
  export type output<T> = z.output<T>;
  export type input<T> = z.input<T>;
  export type ZodType<Output = unknown, Input = unknown> = z.ZodType<Output, Input>;
  export type ZodTypeAny = z.ZodTypeAny;
  export type ZodRawShape = z.ZodRawShape;
  export type ZodObject<T extends realZ.ZodRawShape = realZ.ZodRawShape> = z.ZodObject<T>;
  export type ZodArray<T extends realZ.ZodTypeAny = realZ.ZodTypeAny> = z.ZodArray<T>;
  export type ZodUnion<T extends readonly realZ.ZodTypeAny[] = readonly realZ.ZodTypeAny[]> = z.ZodUnion<T>;
  export type ZodDiscriminatedUnion<O = any, D = any> = z.ZodDiscriminatedUnion<O, D>;
  export type ZodIntersection<
    L extends realZ.ZodTypeAny = realZ.ZodTypeAny,
    R extends realZ.ZodTypeAny = realZ.ZodTypeAny,
  > = z.ZodIntersection<L, R>;
  export type ZodTuple<T extends readonly realZ.ZodTypeAny[] = readonly realZ.ZodTypeAny[]> = z.ZodTuple<T>;
  export type ZodRecord<K = any, V = any> = z.ZodRecord<K, V>;
  export type ZodString = z.ZodString;
  export type ZodNumber = z.ZodNumber;
  export type ZodBoolean = z.ZodBoolean;
  export type ZodBigInt = z.ZodBigInt;
  export type ZodDate = z.ZodDate;
  export type ZodSymbol = z.ZodSymbol;
  export type ZodEnum<T = any> = z.ZodEnum<T>;
  export type ZodLiteral<T = any> = z.ZodLiteral<T>;
  export type ZodNull = z.ZodNull;
  export type ZodUndefined = z.ZodUndefined;
  export type ZodVoid = z.ZodVoid;
  export type ZodAny = z.ZodAny;
  export type ZodUnknown = z.ZodUnknown;
  export type ZodNever = z.ZodNever;
  export type ZodOptional<T extends realZ.ZodTypeAny = realZ.ZodTypeAny> = z.ZodOptional<T>;
  export type ZodNullable<T extends realZ.ZodTypeAny = realZ.ZodTypeAny> = z.ZodNullable<T>;
  export type ZodDefault<T extends realZ.ZodTypeAny = realZ.ZodTypeAny> = z.ZodDefault<T>;
  export type ZodError = z.ZodError;
}
/* eslint-enable @typescript-eslint/no-namespace */
