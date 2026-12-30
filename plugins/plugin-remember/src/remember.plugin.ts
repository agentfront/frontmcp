import {
  DynamicPlugin,
  FRONTMCP_CONTEXT,
  FrontMcpConfig,
  FrontMcpLogger,
  getGlobalStoreConfig,
  isVercelKvProvider,
  Plugin,
  ProviderScope,
  ScopeEntry,
  storeProvider,
  type FrontMcpConfigType,
  type PluginStoreInBrowser,
  type PluginStoreServer,
  type ProviderType,
  type RedisProviderOptions,
  type ToolType,
} from '@frontmcp/sdk';
import type { RedisClientInput } from '@frontmcp/utils';

import { createRememberAccessor } from './providers/remember-accessor.provider';
import RememberMemoryProvider from './providers/remember-memory.provider';
import RememberRedisProvider from './providers/remember-redis.provider';
import RememberVercelKvProvider from './providers/remember-vercel-kv.provider';
import { RememberConfigurationError } from './remember.errors';
import { RememberSessionEnd } from './remember.session-end';
import {
  RememberAccessorToken,
  RememberConfigToken,
  RememberNoticesToken,
  RememberSessionEndToken,
  RememberStoreToken,
} from './remember.symbols';
import type { RememberPluginOptions, RememberPluginOptionsInput } from './remember.types';
import { writesGlobalByDefault } from './tools/remember-scope.description';
import { createRememberTools } from './tools/remember-tools.factory';

/**
 * The options with `defaultTTL` checked (a whole number of seconds, where 0 means no default expiry) and
 * an empty `encryption.customKey` refused rather than silently replaced by the server secret.
 */
function withCheckedOptions(options: RememberPluginOptionsInput): RememberPluginOptionsInput {
  const customKey = options.encryption?.customKey;
  if (customKey !== undefined && customKey.trim() === '') {
    throw new RememberConfigurationError(
      'RememberPlugin encryption.customKey must not be empty; omit it to derive keys from the server secret',
    );
  }
  const globalWrite = options.tools?.global?.write;
  if (globalWrite !== undefined && !['none', 'authenticated', 'any'].includes(globalWrite)) {
    throw new RememberConfigurationError(
      `RememberPlugin tools.global.write must be 'none', 'authenticated' or 'any', got ${String(globalWrite)}`,
    );
  }
  const { defaultTTL } = options;
  if (defaultTTL === undefined) return options;
  if (defaultTTL === 0) return { ...options, defaultTTL: undefined };
  if (!Number.isInteger(defaultTTL) || defaultTTL < 0) {
    throw new RememberConfigurationError(
      `RememberPlugin defaultTTL must be a whole number of seconds (0 for no default expiry), got ${defaultTTL}`,
    );
  }
  return options;
}

/**
 * RememberPlugin - Stateful session memory for FrontMCP.
 *
 * Provides encrypted, session-scoped storage with human-friendly API.
 * Enables LLMs and tools to "remember" things across sessions.
 *
 * @example
 * ```typescript
 * // Basic in-memory setup
 * @FrontMcp({
 *   plugins: [
 *     RememberPlugin.init({ type: 'memory' }),
 *   ],
 * })
 * class MyServer {}
 *
 * // With Redis and LLM tools
 * @FrontMcp({
 *   redis: { host: 'localhost', port: 6379 },
 *   plugins: [
 *     RememberPlugin.init({
 *       type: 'global-store',
 *       tools: { enabled: true },
 *     }),
 *   ],
 * })
 * class ProductionServer {}
 * ```
 */
@Plugin({
  name: 'remember',
  description: 'Help your LLM remember things across sessions',
  providers: [
    // Default in-memory provider (overridden by dynamicProviders if configured). A factory, so each
    // server gets its own store: a value built here is one store for every server in the process.
    {
      name: 'remember:store:memory',
      provide: RememberStoreToken,
      inject: () => [] as const,
      useFactory: () => new RememberMemoryProvider(),
    },
  ],
  // Context extensions - SDK handles runtime installation
  // TypeScript types are declared in remember.context-extension.ts
  contextExtensions: [
    {
      property: 'remember',
      token: RememberAccessorToken,
      errorMessage: 'RememberPlugin is not installed. Add RememberPlugin.init() to your plugins array.',
    },
  ],
})
export default class RememberPlugin extends DynamicPlugin<RememberPluginOptions, RememberPluginOptionsInput> {
  static defaultOptions: RememberPluginOptions = {
    type: 'memory',
    keyPrefix: 'remember:',
    encryption: { enabled: true },
  };

  options: RememberPluginOptions;

  constructor(options: RememberPluginOptionsInput = {}) {
    super();
    this.options = {
      ...RememberPlugin.defaultOptions,
      ...withCheckedOptions(options),
    } as RememberPluginOptions;
  }

  /**
   * The memory tools, when `tools.enabled` is set: `remember_this`, `recall`, `forget` and
   * `list_memories`, under `tools.prefix`.
   */
  static override dynamicTools = (options: RememberPluginOptionsInput): readonly ToolType[] =>
    options.tools?.enabled ? createRememberTools(options.tools.prefix) : [];

  /** A store on Redis, which a browser refuses at startup (#1033): Vercel KV, over HTTPS, is not one. */
  static override browserStores = (
    options: RememberPluginOptionsInput,
    server: PluginStoreServer,
  ): PluginStoreInBrowser[] => {
    const type = options.type ?? RememberPlugin.defaultOptions.type;
    const onRedis =
      type === 'redis' ||
      type === 'redis-client' ||
      (type === 'global-store' && server.redis !== undefined && !isVercelKvProvider(server.redis));
    return [{ plugin: 'RememberPlugin', option: onRedis ? `type: '${type}'` : undefined, memory: "type: 'memory'" }];
  };

  /**
   * Dynamic providers based on plugin options.
   */
  static override dynamicProviders = (options: RememberPluginOptionsInput): ProviderType[] => {
    const providers: ProviderType[] = [];
    const config: RememberPluginOptions = {
      ...RememberPlugin.defaultOptions,
      ...withCheckedOptions(options),
    } as RememberPluginOptions;

    // ─────────────────────────────────────────────────────────────────────────
    // Storage Provider
    // ─────────────────────────────────────────────────────────────────────────

    switch (config.type) {
      case 'global-store':
        providers.push(
          storeProvider({
            name: 'remember:store:global',
            provide: RememberStoreToken,
            inject: () => [FrontMcpConfig] as const,
            useFactory: (frontmcpConfig: FrontMcpConfigType) => {
              const storeConfig = getGlobalStoreConfig('RememberPlugin', frontmcpConfig);

              if (isVercelKvProvider(storeConfig)) {
                return new RememberVercelKvProvider({
                  url: storeConfig.url,
                  token: storeConfig.token,
                  keyPrefix: config.keyPrefix,
                  defaultTTL: config.defaultTTL,
                });
              }

              // The server's own client (`redis: { client }`): used, never closed
              const { client } = storeConfig as { client?: RedisClientInput };
              if (client !== undefined) {
                return new RememberRedisProvider({
                  type: 'redis-client',
                  client,
                  keyPrefix: config.keyPrefix,
                  defaultTTL: config.defaultTTL,
                });
              }

              // Redis provider, on a single node or a cluster
              const redis = storeConfig as RedisProviderOptions;
              return new RememberRedisProvider({
                type: 'redis',
                config: {
                  host: redis.host ?? 'localhost',
                  port: redis.port ?? 6379,
                  password: redis.password,
                  db: redis.db,
                  // Left out unless set: an undefined tls must not clear the TLS a rediss:// seed asks for
                  ...(redis.tls ? { tls: {} } : {}),
                  ...(redis.cluster !== undefined ? { cluster: redis.cluster } : {}),
                },
                keyPrefix: config.keyPrefix,
                defaultTTL: config.defaultTTL,
              });
            },
          }),
        );
        break;

      case 'redis':
        if ('config' in config && config.config) {
          const redisConfig = config.config;
          let store: RememberRedisProvider | undefined;
          providers.push(
            storeProvider({
              name: 'remember:store:redis',
              provide: RememberStoreToken,
              // Built when the first server starts, after a browser's startup check; the servers of one `init()` share it.
              inject: () => [] as const,
              useFactory: () =>
                (store ??= new RememberRedisProvider({
                  type: 'redis',
                  config: redisConfig,
                  keyPrefix: config.keyPrefix,
                  defaultTTL: config.defaultTTL,
                })),
            }),
          );
        }
        break;

      case 'redis-client':
        if ('client' in config && config.client) {
          providers.push({
            name: 'remember:store:redis-client',
            provide: RememberStoreToken,
            useValue: new RememberRedisProvider({
              type: 'redis-client',
              client: config.client,
              keyPrefix: config.keyPrefix,
              defaultTTL: config.defaultTTL,
            }),
          });
        }
        break;

      case 'vercel-kv':
        providers.push({
          name: 'remember:store:vercel-kv',
          provide: RememberStoreToken,
          useValue: new RememberVercelKvProvider({
            url: 'url' in config ? config.url : undefined,
            token: 'token' in config ? config.token : undefined,
            keyPrefix: config.keyPrefix,
            defaultTTL: config.defaultTTL,
          }),
        });
        break;

      case 'memory':
      default:
        providers.push({
          name: 'remember:store:memory',
          provide: RememberStoreToken,
          // Built per server: `init()` runs once, so a value here would be shared by every server using it.
          inject: () => [] as const,
          useFactory: () => new RememberMemoryProvider(undefined, config.defaultTTL),
        });
        break;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Config Provider
    // ─────────────────────────────────────────────────────────────────────────

    providers.push({
      name: 'remember:config',
      provide: RememberConfigToken,
      useValue: config,
    });

    providers.push({
      name: 'remember:notices',
      provide: RememberNoticesToken,
      inject: () => [FrontMcpLogger] as const,
      useFactory: (logger) => {
        if (!writesGlobalByDefault(config.tools)) return;
        logger.warn(
          'RememberPlugin: every caller, an anonymous one included, can store and forget global memory through the ' +
            "memory tools, and every caller reads it. Set tools: { global: { write: 'none' } }, or 'authenticated' " +
            "for signed-in callers; 'any' keeps it without this warning. 2.0 lets nobody write it by default.",
        );
      },
    });

    // ─────────────────────────────────────────────────────────────────────────
    // Session end: a session's session- and tool-scoped memory ends with it
    // ─────────────────────────────────────────────────────────────────────────

    providers.push({
      name: 'remember:session-end',
      provide: RememberSessionEndToken,
      inject: () => [RememberStoreToken, ScopeEntry, FrontMcpLogger] as const,
      useFactory: (store, scope, logger) =>
        new RememberSessionEnd(store, config.keyPrefix ?? 'remember:', scope, logger.child('RememberPlugin')),
    });

    // ─────────────────────────────────────────────────────────────────────────
    // RememberAccessor (Context-scoped)
    // ─────────────────────────────────────────────────────────────────────────

    providers.push({
      name: 'remember:accessor',
      provide: RememberAccessorToken,
      scope: ProviderScope.CONTEXT,
      inject: () => [RememberStoreToken, FRONTMCP_CONTEXT, RememberConfigToken, FrontMcpLogger] as const,
      useFactory: (store, ctx, cfg, logger) => createRememberAccessor(store, ctx, cfg, logger),
    });

    return providers;
  };
}
