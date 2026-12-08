// dynamic-plugin.ts
import { type Reference } from '@frontmcp/di';
import { brandClass, isBrandedInstance } from '@frontmcp/utils';

import { MethodNotImplementedError } from '../../errors/transport.errors';
import { type PluginType, type ProviderType, type ToolType } from '../interfaces';
import { type RedisOptionsInput } from '../types/options/redis';
import {
  collectDynamicProviders,
  collectDynamicTools,
  dedupePluginProviders,
  pluginMetadataFromOptions,
} from './dynamic.utils';

/**
 * `init({ providers })` adds providers to the plugin, unless the plugin has an option of its own
 * named `providers`: then the key is that option (#678).
 */
type ExtraProvidersOption<TInput> = 'providers' extends keyof TInput
  ? unknown
  : { providers?: readonly ProviderType[] };

// InitOptions accepts input type (what users provide to init())
type InitOptions<TInput> =
  | (TInput & { useFactory?: never; inject?: never } & ExtraProvidersOption<TInput>)
  | {
      inject?: () => readonly Reference<any>[];
      useFactory: (...args: any[]) => TInput | Promise<TInput>;
      providers?: readonly ProviderType[];
    };

/** A plugin's store: the option that would open Redis or SQLite (none when it opens neither) and the one for memory. */
export interface PluginStoreInBrowser {
  plugin: string;
  option: string | undefined;
  memory: string;
  /** The store is kept in memory: a production server lists it at startup, with `option`'s alternative to set. */
  inMemory?: { store: string; option: string };
}

/** The server's top-level stores, which a plugin's `global-store` takes: what a browser needs to know of them. */
export interface PluginStoreServer {
  redis?: RedisOptionsInput;
  sqlite?: unknown;
}

type PluginClassWithOptions<TInput, TOptions> = {
  new (...args: any[]): any;
  prototype: { __options_brand?: TOptions; __options_input_brand?: TInput };
  // optional hook contributed by plugin authors
  dynamicProviders?: (options: TInput) => readonly ProviderType[];
  dynamicTools?: (options: TInput) => readonly ToolType[];
};

type ValueMcpPlugin<T> = { provide: any; useValue: T; providers?: ProviderType[] };
type FactoryMcpPlugin<T> = {
  provide: any;
  inject?: () => readonly Reference<any>[];
  useFactory: (...args: any[]) => T | Promise<T>;
};

type PluginReturn<T> = (ValueMcpPlugin<T> | FactoryMcpPlugin<T>) &
  PluginType & {
    providers?: readonly ProviderType[];
  };

export function isDynamicPluginClass(value: unknown): value is new (options: unknown) => object {
  return typeof value === 'function' && value.prototype instanceof DynamicPlugin;
}

/** The options each `init(options)` instance was built with (#647). */
const initOptionsByInstance = new WeakMap<object, unknown>();

/**
 * The options `SomePlugin.init(options)` built `instance` with, or `undefined` for an instance
 * `init` did not build. A registry that is not the first to install the record uses them to build
 * an instance of its own.
 */
export function initOptionsOf(instance: object): { options: unknown } | undefined {
  return initOptionsByInstance.has(instance) ? { options: initOptionsByInstance.get(instance) } : undefined;
}

/**
 * Base class for plugins that support dynamic configuration.
 *
 * @template TOptions - The resolved options type (after parsing with defaults applied). Defaults to `object`, for a
 *   plugin that takes no options: `class AuditPlugin extends DynamicPlugin {}`.
 * @template TInput - The input options type (what users provide to init()). Defaults to TOptions for backwards compatibility.
 */
export abstract class DynamicPlugin<TOptions extends object = object, TInput extends object = TOptions> {
  /**
   * `instanceof DynamicPlugin` also recognises a plugin built on another copy of the SDK in the
   * process, such as the CommonJS copy `@frontmcp/observability` loads in an ES-module project (#802).
   */
  static [Symbol.hasInstance](value: unknown): boolean {
    return isBrandedInstance(this, value);
  }

  /**
   * Brand for resolved options type (used internally).
   */
  declare __options_brand: TOptions;

  /**
   * Brand for input options type (used by init()).
   */
  declare __options_input_brand: TInput;

  /**
   * Optional hook to contribute providers to the plugin.
   * @param options
   */
  static dynamicProviders?(options: any): readonly ProviderType[];

  /**
   * Optional hook to contribute tools to the plugin, for the options it was configured with.
   * @param options
   */
  static dynamicTools?(options: any): readonly ToolType[];

  /**
   * Optional hook naming the stores these options open on Redis or SQLite. In a browser, startup refuses them all in
   * one `BrowserStoreUnavailableError`, with the SDK's own, before any store opens.
   */
  static browserStores?(options: unknown, server: PluginStoreServer): readonly PluginStoreInBrowser[];

  get<T>(token: Reference<T>): T {
    throw new MethodNotImplementedError('DynamicPlugin', 'get');
  }

  /**
   * Static init() method to create a plugin provider.
   * @param options - Input options (with optional fields for defaults). Omitted, the plugin is
   *   built with `{}`, as `ApprovalPlugin.init()` is documented.
   */
  static init<TThis extends PluginClassWithOptions<any, any>>(
    this: TThis,
    options: InitOptions<
      TThis['prototype'] extends { __options_input_brand?: infer I } ? I : never
    > = {} as InitOptions<TThis['prototype'] extends { __options_input_brand?: infer I } ? I : never>,
  ): PluginReturn<TThis['prototype'] extends { __options_brand?: infer O } ? O : never> {
    // `providers` is a list of extra providers only when it is one; any other value under that name is
    // the plugin's own option (`{ providers: { a: 1 } }`) and reaches the instance, not the registry (#678).
    const providersOption: unknown = (options as { providers?: unknown }).providers;
    const extraProviders = Array.isArray(providersOption) ? (providersOption as readonly ProviderType[]) : [];
    const typedOptions = options as any;

    if ('useFactory' in options) {
      return {
        ...(pluginMetadataFromOptions(typedOptions, []) as typeof typedOptions),
        provide: this,
        inject: options.inject,
        useFactory: options.useFactory as any,
        providers: dedupePluginProviders(extraProviders),
      };
    }

    const dyn = collectDynamicProviders(this, typedOptions);
    const mergedProviders = dedupePluginProviders([...(dyn ?? []), ...extraProviders]);
    const dynamicTools = collectDynamicTools(this, typedOptions);
    const instance = new this(options);
    initOptionsByInstance.set(instance, options);
    return {
      ...(pluginMetadataFromOptions(typedOptions, dynamicTools) as typeof typedOptions),
      provide: this,
      useValue: instance,
      providers: mergedProviders,
    };
  }
}

brandClass(DynamicPlugin, '@frontmcp/sdk:DynamicPlugin');
