/**
 * Decorator Utilities for Dual-Mode Support
 *
 * This module provides utilities for creating decorators that work with both:
 * - Legacy TypeScript decorators (experimentalDecorators: true)
 * - TC39 Stage 3 decorators (native JS, used by esbuild/tsx)
 *
 * The key difference between the two modes:
 *
 * LEGACY TypeScript Method Decorator:
 *   (target: prototype, propertyKey: string, descriptor: PropertyDescriptor) => void
 *   - target is the class prototype (for instance methods) or class (for static)
 *   - propertyKey is the method name
 *   - descriptor is the property descriptor
 *
 * TC39 Stage 3 Method Decorator:
 *   (target: method, context: ClassMethodDecoratorContext) => method
 *   - target is the actual method function being decorated
 *   - context is an object with { kind, name, static, private, addInitializer }
 *   - The class isn't available during decoration (only via addInitializer at instance creation)
 *
 * @example
 * ```typescript
 * // Using the factory to create a dual-mode decorator
 * const MyDecorator = createMethodDecorator<{ stage: string }>({
 *   createMetadata: (args, options) => ({
 *     methodName: args.methodName,
 *     stage: options.stage,
 *   }),
 *   onLegacyDecoration: (ctor, metadata) => {
 *     // Immediately register on class (legacy mode)
 *     registerOnClass(ctor, metadata);
 *   },
 * });
 *
 * // Usage (works in both modes):
 * class MyFlow {
 *   @MyDecorator({ stage: 'execute' })
 *   async execute() {}
 * }
 * ```
 */

/**
 * TC39 Stage 3 Method Decorator Context
 * @see https://github.com/tc39/proposal-decorators
 */
export interface TC39MethodContext {
  readonly kind: 'method';
  readonly name: string | symbol;
  readonly static: boolean;
  readonly private: boolean;
  addInitializer(initializer: () => void): void;
}

/** The context a standard decorator gets for any class member, a method or not. */
export interface TC39MemberContext {
  readonly kind: 'method' | 'getter' | 'setter' | 'field' | 'accessor';
  readonly name: string | symbol;
  readonly static: boolean;
  readonly private: boolean;
  /** The class's metadata object; undefined from a compiler that predates it. */
  readonly metadata?: Record<PropertyKey, unknown>;
}

/**
 * TC39 Stage 3 Class Decorator Context
 */
export interface TC39ClassContext {
  readonly kind: 'class';
  readonly name: string | undefined;
  addInitializer(initializer: () => void): void;
}

/**
 * Normalized arguments passed to method decorator handlers
 */
export interface MethodDecoratorArgs {
  /** The method function being decorated */
  method: Function;
  /** Method name as string */
  methodName: string;
  /** Whether this is a static method */
  isStatic: boolean;
  /** Decorator mode */
  mode: 'legacy' | 'tc39';
}

/**
 * Configuration for creating a dual-mode method decorator
 */
export interface MethodDecoratorConfig<TOptions, TMetadata> {
  /**
   * Create metadata from decorator arguments and options
   */
  createMetadata: (args: MethodDecoratorArgs, options: TOptions) => TMetadata;

  /**
   * Called immediately during legacy decoration with access to the class
   * Use this to register metadata directly on the class
   */
  onLegacyDecoration?: (ctor: Function, metadata: TMetadata) => void;

  /**
   * Store pending metadata for TC39 mode (required)
   * The metadata will be resolved later when the class is processed
   */
  storePendingMetadata: (method: Function, metadata: TMetadata) => void;
}

/**
 * Check if decorator context is TC39 Stage 3 style
 */
export function isTC39MethodContext(arg: unknown): arg is TC39MethodContext {
  return typeof arg === 'object' && arg !== null && 'kind' in arg && (arg as TC39MethodContext).kind === 'method';
}

/** Whether a decorator was called as a standard one, on a class member of any kind. */
export function isTC39MemberContext(arg: unknown): arg is TC39MemberContext {
  const kind = typeof arg === 'object' && arg !== null ? (arg as { kind?: unknown }).kind : undefined;
  return typeof kind === 'string' && ['method', 'getter', 'setter', 'field', 'accessor'].includes(kind);
}

/**
 * Check if decorator context is TC39 Stage 3 class context
 */
export function isTC39ClassContext(arg: unknown): arg is TC39ClassContext {
  return typeof arg === 'object' && arg !== null && 'kind' in arg && (arg as TC39ClassContext).kind === 'class';
}

/**
 * Creates a method decorator that works with both legacy TypeScript and TC39 Stage 3 decorators.
 *
 * For legacy decorators: onLegacyDecoration is called immediately with class constructor
 * For TC39 decorators: storePendingMetadata is called, metadata read later from the class
 */
export function createDualModeMethodDecorator<TOptions, TMetadata>(
  config: MethodDecoratorConfig<TOptions, TMetadata>,
): (options: TOptions) => MethodDecorator {
  return (options: TOptions): MethodDecorator => {
    return (target: any, keyOrContext: any, descriptor?: PropertyDescriptor): any => {
      if (isTC39MethodContext(keyOrContext)) {
        // TC39 Stage 3 decorator style
        const context = keyOrContext;
        const methodName = String(context.name);
        const isStatic = context.static;
        const method = target; // In TC39, target is the method function itself

        const args: MethodDecoratorArgs = {
          method,
          methodName,
          isStatic,
          mode: 'tc39',
        };

        const metadata = config.createMetadata(args, options);
        config.storePendingMetadata(method, metadata);

        // Return the original method unchanged
        return target;
      } else {
        // Legacy TypeScript decorator style
        const key = keyOrContext;
        const methodName = String(key);
        const isStatic = typeof target === 'function';
        const method = descriptor?.value ?? target[key];
        const ctor = isStatic ? target : target.constructor;

        const args: MethodDecoratorArgs = {
          method,
          methodName,
          isStatic,
          mode: 'legacy',
        };

        const metadata = config.createMetadata(args, options);

        // In legacy mode, we have immediate access to the class
        if (config.onLegacyDecoration) {
          config.onLegacyDecoration(ctor, metadata);
        }

        // Return nothing to keep the original descriptor
        return undefined;
      }
    };
  };
}

/**
 * The symbol a class's metadata object is under. No engine defines it yet: TypeScript passes that object to a decorator
 * only where it exists, and esbuild and SWC use this registered symbol where it does not.
 */
if (!(Symbol as { metadata?: symbol }).metadata) {
  // Writable, for a library that assigns a symbol of its own later
  const value = Symbol.for('Symbol.metadata');
  Reflect.defineProperty(Symbol, 'metadata', { value, writable: true, configurable: true });
}

/** Both symbols: a class compiled before another library defined `Symbol.metadata` has the registered one. */
export function metadataObjectsOf(ctor: Function): object[] {
  const symbols = new Set([(Symbol as { metadata?: symbol }).metadata, Symbol.for('Symbol.metadata')]);
  return [...symbols]
    .map((symbol): unknown => symbol && Object.getOwnPropertyDescriptor(ctor, symbol)?.value)
    .filter((metadata): metadata is object => typeof metadata === 'object' && metadata !== null);
}

/** By key, the records kept by function, on `globalThis` so two copies of the SDK in one process read each other's. */
const RECORDS_BY_MEMBER = Symbol.for('frontmcp:member-records');

function recordsByMember<T>(key: PropertyKey): WeakMap<Function, T[]> {
  const holder = globalThis as { [RECORDS_BY_MEMBER]?: Map<PropertyKey, WeakMap<Function, unknown[]>> };
  const stores = (holder[RECORDS_BY_MEMBER] ??= new Map());
  const store = stores.get(key) ?? new WeakMap<Function, unknown[]>();
  stores.set(key, store);
  return store as WeakMap<Function, T[]>;
}

/**
 * What standard (TC39) member decorators declare. The class does not exist yet when they run, so a record is kept on
 * the class's metadata object (`context.metadata`), which finds it whatever another decorator puts in the member's
 * place, and by the decorated function, for a compiler that passes no metadata object. The records live as long as the
 * class does.
 */
export class MemberMetadataStore<T> {
  private readonly byMember: WeakMap<Function, T[]>;

  constructor(private readonly key: PropertyKey) {
    this.byMember = recordsByMember(key);
  }

  /** Keep `record`, or return false when there is nothing to keep it by: a field, without a metadata object. */
  store(member: unknown, { metadata }: TC39MemberContext, record: T): boolean {
    if (metadata) {
      // The metadata object of a subclass inherits from its base class's
      if (!Object.hasOwn(metadata, this.key)) Object.defineProperty(metadata, this.key, { value: [] });
      (metadata[this.key] as T[]).push(record);
    }
    // An `accessor` is given as `{ get, set }`
    const fn = typeof member === 'function' ? member : (member as { get?: Function } | undefined)?.get;
    if (fn) this.storeByMember(fn, record);
    return !!metadata || !!fn;
  }

  storeByMember(member: Function, record: T): void {
    this.byMember.set(member, [...this.ofMember(member), record]);
  }

  ofMember(member: Function): T[] {
    return this.byMember.get(member) ?? [];
  }

  /** The records of the members `ctor` itself declares, each once. */
  ownOf(ctor: Function): T[] {
    const records = metadataObjectsOf(ctor).flatMap(
      (metadata) => (Object.getOwnPropertyDescriptor(metadata, this.key)?.value as T[] | undefined) ?? [],
    );
    for (const holder of [ctor.prototype as object | undefined, ctor]) {
      for (const name of holder ? Reflect.ownKeys(holder) : []) {
        const member = Object.getOwnPropertyDescriptor(holder, name);
        for (const fn of [member?.value as unknown, member?.get]) {
          if (typeof fn === 'function') records.push(...this.ofMember(fn));
        }
      }
    }
    return [...new Set(records)];
  }
}

/**
 * Creates a class decorator that works with both legacy TypeScript and TC39 Stage 3 decorators.
 */
export function createDualModeClassDecorator<TOptions>(
  handler: (ctor: Function, options: TOptions, context?: TC39ClassContext) => Function | void,
): (options: TOptions) => ClassDecorator {
  return (options: TOptions): ClassDecorator => {
    return (target: any, context?: any): any => {
      if (isTC39ClassContext(context)) {
        // TC39 Stage 3 class decorator
        return handler(target, options, context) ?? target;
      } else {
        // Legacy TypeScript class decorator
        return handler(target, options) ?? target;
      }
    };
  };
}
