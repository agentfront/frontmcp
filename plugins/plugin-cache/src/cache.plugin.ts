import {
  CREDENTIAL_CHANGES,
  DynamicPlugin,
  FRONTMCP_CONTEXT,
  FrontMcpConfig,
  FrontMcpContextStorage,
  FrontMcpLogger,
  getGlobalStoreConfig,
  isOtherCaller,
  isUpstashProvider,
  Plugin,
  ProviderScope,
  ScopeEntry,
  storeProvider,
  ToolHook,
  type CredentialChanges,
  type FlowCtxOf,
  type FrontMcpConfigType,
  type FrontMcpContext,
  type PluginStoreInBrowser,
  type PluginStoreServer,
  type ProviderType,
  type RedisProviderOptions,
  type ToolContext,
} from '@frontmcp/sdk';
import { sha256Hex, type RedisClientInput } from '@frontmcp/utils';

import { CacheAccessor, generationKeysOfTargets, INVALIDATION_OFF_MESSAGE } from './cache.accessor';
import { CredentialChangeInvalidation } from './cache.credential-changes';
import { CachePluginConfigurationError } from './cache.errors';
import { keyByGrants } from './cache.key-helpers';
import {
  appOfTool,
  callerGenerationKey,
  generationKeysOfCall,
  identifyCaller,
  keyByArguments,
  keyByValue,
  tokenIdentityOf,
  type CallerSource,
  type ValidatedInputs,
} from './cache.keys';
import { SingleFlight } from './cache.single-flight';
import { PausedRetry, STORE_FAILED, StoreOutages } from './cache.store-outage';
import { CacheAccessorToken, CacheCredentialChangesToken, CacheStoreToken } from './cache.symbol';
import {
  type CacheInputFunction,
  type CacheKeyBy,
  type CachePluginOptions,
  type CachePluginToolOptions,
  type CacheStoreInterface,
  type GlobalStoreCachePluginOptions,
} from './cache.types';
import CacheMemoryProvider from './providers/cache-memory.provider';
import CacheRedisProvider from './providers/cache-redis.provider';
import CacheStorageProvider from './providers/cache-storage.provider';
import CacheUpstashProvider from './providers/cache-upstash.provider';

/**
 * Default bypass header for cache.
 * Uses x-frontmcp-* prefix to match the header extraction pattern in FrontMcpContextStorage.
 */
const DEFAULT_BYPASS_HEADER = 'x-frontmcp-disable-cache';

/** The only request headers the request context keeps, so the only ones a bypass header can be. */
const BYPASS_HEADER_PREFIX = 'x-frontmcp-';

/**
 * Refuse a `bypassHeader` the plugin can never see (#678).
 *
 * The header is read from the request context, which keeps a request's `x-frontmcp-*` headers and
 * no others. Any other name (`x-no-cache`, as the docs once showed) started a server whose bypass
 * header was silently ignored.
 */
function assertReadableBypassHeader(bypassHeader: string | undefined): void {
  if (bypassHeader === undefined) return;
  const name = bypassHeader.toLowerCase();
  if (name.startsWith(BYPASS_HEADER_PREFIX) && name.length > BYPASS_HEADER_PREFIX.length) return;
  throw new CachePluginConfigurationError(
    `CachePlugin bypassHeader "${bypassHeader}" is never seen by the plugin: only request headers that start ` +
      `with "${BYPASS_HEADER_PREFIX}" reach it. Rename it, e.g. "${BYPASS_HEADER_PREFIX}no-cache".`,
  );
}

const CACHE_TYPES: readonly string[] = ['memory', 'redis', 'redis-client', 'storage', 'global-store'];

/** Refuse a `type` the plugin has no store for: it started a server that cached in memory (#1178). */
function assertKnownCacheType(type: unknown): void {
  if (type === undefined || CACHE_TYPES.includes(type as string)) return;
  throw new CachePluginConfigurationError(
    `CachePlugin type ${JSON.stringify(type)} is not supported. Supported types: ${CACHE_TYPES.map((name) => `"${name}"`).join(', ')}.`,
  );
}

/** Refuse `type: 'storage'` without the store it names. */
function assertStorageNamed(options: CachePluginOptions): void {
  if (options.type !== 'storage' || (typeof options.storage === 'object' && options.storage !== null)) return;
  throw new CachePluginConfigurationError(
    "CachePlugin type: 'storage' needs storage, the store to cache in, such as { type: 'cloudflare-kv' }.",
  );
}

/** Refuse a memory limit that is not a whole number of 0 or more. */
function assertMemoryLimits(options: CachePluginOptions): void {
  if (options.type !== 'memory') return;
  for (const name of ['maxEntries', 'maxBytes'] as const) {
    const value = options[name];
    if (value === undefined || (Number.isInteger(value) && value >= 0)) continue;
    throw new CachePluginConfigurationError(
      `CachePlugin ${name} must be a whole number of 0 or more (0 keeps no limit), got ${String(value)}.`,
    );
  }
}

/** The longest delay a timer takes; a longer one ends at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Refuse a `commandTimeout` that would fail each command at once, or never. */
function assertCommandTimeout(options: CachePluginOptions): void {
  const commandTimeout =
    options.type === 'redis'
      ? options.config?.commandTimeout
      : options.type === 'global-store'
        ? options.commandTimeout
        : undefined;
  if (commandTimeout === undefined) return;
  if (Number.isInteger(commandTimeout) && commandTimeout > 0 && commandTimeout <= MAX_TIMER_MS) return;
  throw new CachePluginConfigurationError(
    `CachePlugin commandTimeout must be a whole number of milliseconds from 1 to ${MAX_TIMER_MS}, got ${String(commandTimeout)}.`,
  );
}

/** What a call's lookup records when it resolved no key: its write stores nothing. */
const NOT_CACHED = Symbol('not cached');

/** Stands for the arguments or `keyBy` values no key can hold: the call is neither served from the cache nor stored. */
const UNKEYABLE = Symbol('unkeyable');

/** How often a write's renewal of the generations it invalidates is tried, and the wait before the next try. */
const RENEWAL_ATTEMPTS = 3;
const RENEWAL_RETRY_MS = 50;
/** A store that takes longer than this to fail is down, not busy: a write then tries once, and doesn't wait again. */
const RENEWAL_RETRY_WITHIN_MS = 1_000;

/** Added to the longest entry TTL a generation is kept for, so it outlives every entry it hid. */
const GENERATION_TTL_MARGIN_SECONDS = 5 * 60;

/**
 * The least a generation is kept: instances that share a store may keep entries longer than this one does, so a
 * generation outlives their entries too unless one keeps an entry for more than 30 days.
 */
const GENERATION_TTL_FLOOR_SECONDS = 30 * 24 * 60 * 60;

const DEFAULT_TTL_SECONDS = 60 * 60 * 24;

/**
 * How long a renewed generation is kept: the longest an entry can live (the plugin's `defaultTTL`, or a tool's longer
 * `ttl`) and a margin, and never less than 30 days, so it expires only once every entry it hid has, on this instance
 * and on others that share the store with other TTLs. Undefined, no expiry, when entries never expire.
 */
function generationTtlOf(options: CachePluginOptions, scope: ScopeEntry): number | undefined {
  const defaultTtl = options.defaultTTL ?? DEFAULT_TTL_SECONDS;
  if (defaultTtl <= 0) return undefined;
  const toolTtls = scope.tools.getTools(true).map((tool) => {
    const cache = (tool.metadata as { cache?: CachePluginToolOptions | true }).cache;
    return typeof cache === 'object' && cache.ttl !== undefined ? cache.ttl : 0;
  });
  const longestEntryTtl = Math.max(defaultTtl, ...toolTtls);
  return Math.max(longestEntryTtl + GENERATION_TTL_MARGIN_SECONDS, GENERATION_TTL_FLOOR_SECONDS);
}

/** How long a call waits for an identical one to store its result, by default. */
const DEFAULT_SINGLE_FLIGHT_WAIT_MS = 10_000;

/** The single flight `singleFlight` asks for (on unless `false`); a wait that is not positive is refused. */
function singleFlightOf(options: CachePluginOptions): SingleFlight | undefined {
  const { singleFlight = true } = options;
  if (singleFlight === false) return undefined;
  const waitMs = singleFlight === true ? undefined : singleFlight.waitMs;
  if (waitMs !== undefined && !(Number.isInteger(waitMs) && waitMs > 0)) {
    throw new CachePluginConfigurationError(
      `CachePlugin singleFlight.waitMs must be a whole number of milliseconds above 0, got ${String(waitMs)}.`,
    );
  }
  return new SingleFlight(waitMs ?? DEFAULT_SINGLE_FLIGHT_WAIT_MS);
}

/** Whether the server keeps `authProviders` credentials: `authProvidersVault` enabled, or with providers listed. */
function hasCredentialVault(scope: ScopeEntry): boolean {
  const vault = scope.metadata.authProvidersVault;
  if (!vault || vault.enabled === false) return false;
  return vault.enabled === true || (vault.providers?.length ?? 0) > 0;
}

/**
 * The issuers a caller named by subject alone may have: the server's own, `webmcp` on a page, and for direct calls
 * `direct`, or the scope's sign-in on a server with several.
 */
function ownIssuersOf(scope: ScopeEntry): string[] {
  let issuer: unknown;
  try {
    issuer = (scope.auth as { issuer?: unknown } | undefined)?.issuer;
  } catch {
    issuer = undefined;
  }
  const named = [issuer, scope.signInIssuer].filter((name): name is string => typeof name === 'string' && name !== '');
  return [...new Set([...named, 'direct', 'webmcp'])];
}

/**
 * Invalidate a caller's entries when their `authProviders` credentials change, with `invalidation` on. Off, nothing
 * listens, and a server that keeps credentials says so once at startup.
 */
function listenToCredentialChanges(
  options: CachePluginOptions,
  store: CacheStoreInterface,
  contextStorage: FrontMcpContextStorage,
  scope: ScopeEntry,
  logger: FrontMcpLogger,
): CredentialChangeInvalidation | undefined {
  if (!hasCredentialVault(scope)) return undefined;
  if (options.invalidation) {
    const invalidation = new CredentialChangeInvalidation(
      store,
      () => contextStorage.getStore(),
      () => generationTtlOf(options, scope),
      logger,
      () => ownIssuersOf(scope),
    );
    scope.providers.get<CredentialChanges>(CREDENTIAL_CHANGES).on(invalidation.onChange);
    return invalidation;
  }
  logger.info(
    'CachePlugin keeps cached results when an authProviders credential is set, rotated or revoked, since its ' +
      "invalidation is off: set CachePlugin.init({ invalidation: true }) to drop the caller's entries then.",
  );
  return undefined;
}

/**
 * Check if a tool name matches any of the provided patterns.
 * Supports exact names and glob patterns with wildcards (*).
 */
function matchesToolPattern(toolName: string, patterns: string[]): boolean {
  if (!patterns || patterns.length === 0) return false;

  return patterns.some((pattern) => {
    if (pattern.includes('*')) {
      // Escape special regex characters except *
      const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
      // Convert * to regex .*
      const regex = new RegExp('^' + escaped.replace(/\*/g, '.*') + '$');
      return regex.test(toolName);
    }
    return pattern === toolName;
  });
}

@Plugin({
  name: 'cache',
  description: 'Cache plugin for caching tool results',
  providers: [
    /* add providers that always loaded with the plugin or default providers */
    {
      // this is a default provider for cache, will be overridden if dynamicProviders based on config.
      // A factory, so each server gets its own store: a value built here is one store for every
      // server in the process, created when this module loads.
      name: 'cache:memory',
      provide: CacheStoreToken,
      inject: () => [] as const,
      useFactory: () => new CacheMemoryProvider(),
    },
  ],
  contextExtensions: [
    {
      property: 'cache',
      token: CacheAccessorToken,
      errorMessage: 'CachePlugin is not installed. Add CachePlugin.init() to your plugins array.',
    },
  ],
})
export default class CachePlugin extends DynamicPlugin<CachePluginOptions> {
  /** A cache on Redis, which a browser refuses at startup (#1033): Upstash, over HTTPS, is not one. */
  static override browserStores = (options: CachePluginOptions, server: PluginStoreServer): PluginStoreInBrowser[] => {
    const onRedis =
      options.type === 'redis' ||
      options.type === 'redis-client' ||
      (options.type === 'global-store' && server.redis !== undefined && !isUpstashProvider(server.redis));
    const inMemory = (options.type ?? 'memory') === 'memory';
    return [
      {
        plugin: 'CachePlugin',
        option: onRedis ? `type: '${options.type}'` : undefined,
        memory: "type: 'memory'",
        ...(inMemory && { inMemory: { store: 'CachePlugin entries', option: "CachePlugin type: 'redis'" } }),
      },
    ];
  };

  static override dynamicProviders = (options: CachePluginOptions) => {
    const providers: ProviderType[] = [];
    switch (options.type) {
      case 'global-store':
        // Use inject/useFactory to access FrontMcpConfig at runtime
        providers.push(
          storeProvider({
            name: 'cache:global-store',
            provide: CacheStoreToken,
            inject: () => [FrontMcpConfig, FrontMcpLogger] as const,
            useFactory: (config: FrontMcpConfigType, logger: FrontMcpLogger) => {
              const storeConfig = getGlobalStoreConfig('CachePlugin', config);
              const globalOptions = options as GlobalStoreCachePluginOptions;

              if (isUpstashProvider(storeConfig)) {
                return new CacheUpstashProvider({
                  url: storeConfig.url,
                  token: storeConfig.token,
                  keyPrefix: storeConfig.keyPrefix,
                  defaultTTL: globalOptions.defaultTTL,
                });
              }

              // The server's own client (`redis: { client }`): used, never closed, with the server's keyPrefix
              const { client, keyPrefix } = storeConfig as { client?: RedisClientInput; keyPrefix?: string };
              if (client !== undefined) {
                return new CacheRedisProvider({
                  type: 'redis-client',
                  client,
                  keyPrefix,
                  defaultTTL: globalOptions.defaultTTL,
                });
              }

              // Redis provider (including legacy format without provider field), on a single node or a cluster
              const redis = storeConfig as RedisProviderOptions;
              return new CacheRedisProvider(
                {
                  type: 'redis',
                  config: {
                    host: redis.host ?? 'localhost',
                    port: redis.port ?? 6379,
                    password: redis.password,
                    db: redis.db,
                    // Left out unless set: an undefined tls must not clear the TLS a rediss:// seed asks for
                    ...(redis.tls ? { tls: {} } : {}),
                    keyPrefix: redis.keyPrefix,
                    commandTimeout: globalOptions.commandTimeout,
                    ...(redis.cluster !== undefined ? { cluster: redis.cluster } : {}),
                  },
                  defaultTTL: globalOptions.defaultTTL,
                },
                logger,
              );
            },
          }),
        );
        break;
      case 'redis':
      case 'redis-client': {
        let store: CacheRedisProvider | undefined;
        providers.push(
          storeProvider({
            name: 'cache:redis',
            provide: CacheStoreToken,
            // Built when the first server starts, after a browser's startup check; the servers of one `init()` share it,
            // and the first one's log has its connection.
            inject: () => [FrontMcpLogger] as const,
            useFactory: (logger: FrontMcpLogger) => (store ??= new CacheRedisProvider(options, logger)),
          }),
        );
        break;
      }
      case 'storage': {
        let store: CacheStorageProvider | undefined;
        providers.push(
          storeProvider({
            name: 'cache:storage',
            provide: CacheStoreToken,
            // The servers of one `init()` share the store, connected on its first call.
            inject: () => [] as const,
            useFactory: () =>
              (store ??= new CacheStorageProvider({
                storage: options.storage,
                keyPrefix: options.keyPrefix,
                defaultTTL: options.defaultTTL,
              })),
          }),
        );
        break;
      }
      case 'memory':
      default:
        providers.push({
          name: 'cache:memory',
          provide: CacheStoreToken,
          // Built per server: `init()` runs once, so a value here would be shared by every server using it.
          inject: () => [] as const,
          useFactory: () => new CacheMemoryProvider({ maxEntries: options.maxEntries, maxBytes: options.maxBytes }),
        });
        break;
    }
    providers.push({
      name: 'cache:credential-changes',
      provide: CacheCredentialChangesToken,
      inject: () => [CacheStoreToken, FrontMcpContextStorage, ScopeEntry, FrontMcpLogger] as const,
      useFactory: (
        store: CacheStoreInterface,
        contextStorage: FrontMcpContextStorage,
        scope: ScopeEntry,
        logger: FrontMcpLogger,
      ) => listenToCredentialChanges(options, store, contextStorage, scope, logger),
    });
    providers.push({
      name: 'cache:accessor',
      provide: CacheAccessorToken,
      scope: ProviderScope.CONTEXT,
      inject: () => [CacheStoreToken, FRONTMCP_CONTEXT, ScopeEntry] as const,
      useFactory: (store: CacheStoreInterface, context: FrontMcpContext, scope: ScopeEntry) =>
        new CacheAccessor(
          store,
          context,
          options.invalidation
            ? { generationTtl: () => generationTtlOf(options, scope), validatedInputs: validatedInputsOf(scope) }
            : undefined,
        ),
    });
    return providers;
  };

  static defaultOptions: CachePluginOptions = {
    type: 'memory',
  };
  options: CachePluginOptions;
  /** The generations each call of a tool that declares `invalidates` renews once it succeeds. */
  private readonly plannedInvalidations = new WeakMap<object, string[]>();
  /** Generations a write invalidated that the store did not take; this instance skips their entries meanwhile. */
  private readonly unrenewedGenerations = new Map<string, number>();
  /** Counts the renewals the store did not take, so a renewal clears only the markers set before it started. */
  private renewalFailures = 0;
  /** Tools with calls no key could be built for, warned about once. */
  private readonly unkeyableTools = new Set<string>();
  /** The key each call read under, which its write uses. */
  private readonly readKeys = new WeakMap<object, CallKey | typeof NOT_CACHED>();
  /** The calls whose read a pending credential change refused. */
  private readonly refusedReads = new WeakSet<object>();
  /** The generation of each call's caller before the call read its credentials. */
  private readonly callerGenerations = new WeakMap<object, (string | null)[]>();
  private readonly singleFlight: SingleFlight | undefined;
  /** Runs the store calls of a tool call, which a store that fails must not turn into an error. */
  private readonly storeOutages = new StoreOutages((message, details) =>
    this.get(FrontMcpLogger).warn(message, details),
  );
  /** Lookups that renew what a write could not. */
  private readonly renewalRetry = new PausedRetry();

  constructor(options: CachePluginOptions = CachePlugin.defaultOptions) {
    super();
    assertKnownCacheType(options.type);
    assertReadableBypassHeader(options.bypassHeader);
    assertMemoryLimits(options);
    assertStorageNamed(options);
    assertCommandTimeout(options);
    this.singleFlight = singleFlightOf(options);
    this.options = {
      defaultTTL: DEFAULT_TTL_SECONDS,
      ...options,
    };
  }

  /**
   * Check if a tool should be cached based on metadata or tools list.
   */
  private shouldCacheTool(toolName: string, cacheMetadata?: CachePluginToolOptions | true): boolean {
    // A tool that makes entries stale changes something, so its own result is never served from the cache
    if (typeof cacheMetadata === 'object' && cacheMetadata.invalidates !== undefined) return false;

    // `ttl: 0` (or less) turns caching off, over the tool patterns too. It used to count as
    // "cache this", and a TTL of 0 is an entry that never expires (#647).
    if (typeof cacheMetadata === 'object' && cacheMetadata.ttl !== undefined && cacheMetadata.ttl <= 0) {
      return false;
    }

    // If metadata explicitly enables cache, use it
    if (cacheMetadata) return true;

    // Check if tool matches the configured patterns
    const patterns = this.options.toolPatterns ?? [];
    return matchesToolPattern(toolName, patterns);
  }

  /**
   * Check if cache should be bypassed based on request headers.
   * Accesses headers from FrontMcpContextStorage which extracts x-frontmcp-* custom headers.
   */
  private shouldBypassCache(_flowCtx: FlowCtxOf<'tools:call-tool'>): boolean {
    const bypassHeader = this.options.bypassHeader ?? DEFAULT_BYPASS_HEADER;

    try {
      // Get custom headers from the context storage
      // Headers with x-frontmcp-* prefix are stored in metadata.customHeaders
      const contextStorage = this.get(FrontMcpContextStorage);
      const context = contextStorage?.getStore();
      const customHeaders = context?.metadata?.customHeaders;

      if (!customHeaders) return false;

      // Headers are stored lowercase in customHeaders
      const headerKey = bypassHeader.toLowerCase();
      const headerValue = customHeaders[headerKey];
      return headerValue === 'true' || headerValue === '1';
    } catch {
      // Context storage not available - bypass header cannot be checked
      return false;
    }
  }

  /**
   * Get TTL for a tool, with metadata taking precedence over defaults.
   */
  private getTtl(cacheMetadata?: CachePluginToolOptions | true): number {
    if (typeof cacheMetadata === 'object' && cacheMetadata.ttl !== undefined) {
      return cacheMetadata.ttl;
    }
    return this.options.defaultTTL ?? 60 * 60 * 24;
  }

  @ToolHook.Will('execute', { priority: 1000 })
  async willReadCache(flowCtx: FlowCtxOf<'tools:call-tool'>) {
    const { tool, toolContext } = flowCtx.state;
    if (!tool || !toolContext) return;
    assertInvalidationFor(toolContext.metadata.cache, this.options);
    await this.planInvalidation(flowCtx);

    // Check bypass header
    if (this.shouldBypassCache(flowCtx)) {
      return;
    }

    const { cache } = toolContext.metadata;

    // Check if tool should be cached (via metadata or tools list)
    // Check both fullName (includes app owner) and name (just namespace.tool) for pattern matching
    if (!this.cachesTool(tool, cache) || typeof toolContext.input === 'undefined') {
      return;
    }

    if (!(await this.credentialChangesAllow(toolContext, 'read'))) return;
    const cacheStore = this.get(CacheStoreToken);
    const callKey = await this.resolveKey(cacheStore, tool, toolContext, callSurfaceOf(flowCtx), cache);
    // A lookup that resolved no key stores nothing either: its write must not resolve a newer one
    this.readKeys.set(toolContext, callKey ?? NOT_CACHED);
    if (callKey === undefined) return;
    const hash = callKey.key;

    const cached = await this.storeOutages.attempt('read', () => cacheStore.getValue(hash));
    if (cached === STORE_FAILED) {
      // The tool runs, and its result is not stored: a store that is down is not waited for again
      this.readKeys.set(toolContext, NOT_CACHED);
      return;
    }

    if (cached !== undefined && cached !== null) {
      /**
       * Double check the entry is still a result to serve: one that no longer matches the tool's
       * output schema, or an error result an earlier version cached, is dropped and the tool runs.
       */
      if (!(await isServable(tool, cached))) {
        await this.storeOutages.attempt('write', () => cacheStore.delete(hash));
        return;
      }

      // Only `slideWindow: true` refreshes the TTL on a read, over the tool's `ttl` or the plugin's
      // `defaultTTL`. `cache: true` is the plugin defaults, and `slideWindow` defaults to false: it
      // used to slide on every hit, so an entry read often enough never expired (#678).
      if (typeof cache === 'object' && cache.slideWindow) {
        await this.storeOutages.attempt('write', () => cacheStore.setValue(hash, cached, this.getTtl(cache)));
      }

      // A credential change that came while the entry was read or refreshed: the tool runs instead
      if (!(await this.credentialChangesAllow(toolContext, 'read'))) return;
      serveFromCache(flowCtx, toolContext, cached);
      return;
    }

    const { singleFlight } = this;
    if (!singleFlight) return;
    const shared = await this.storeOutages.attempt('share', () => singleFlight.join(cacheStore, hash, toolContext));
    if (shared === STORE_FAILED) return;
    if (shared !== undefined && shared !== null && (await isServable(tool, shared))) {
      if (!(await this.credentialChangesAllow(toolContext, 'read'))) return;
      serveFromCache(flowCtx, toolContext, shared);
    }
  }

  @ToolHook.Did('execute', { priority: 1000 })
  async willWriteCache(flowCtx: FlowCtxOf<'tools:call-tool'>) {
    const { tool, toolContext } = flowCtx.state;
    if (!tool || !toolContext) return;

    // Check bypass header
    if (this.shouldBypassCache(flowCtx)) {
      return;
    }

    const { cache } = toolContext.metadata;

    // Check if tool should be cached (via metadata or tools list)
    // Check both fullName (includes app owner) and name (just namespace.tool) for pattern matching
    const shouldCache = this.shouldCacheTool(tool.fullName, cache) || this.shouldCacheTool(tool.name, cache);
    if (!shouldCache || typeof toolContext.input === 'undefined' || toolContext.output === undefined) {
      return;
    }

    // A result the tool returned with `isError: true` reports a failure (a timeout upstream, a
    // missing record); caching it answered every later call with that failure until the TTL ran
    // out, without running the tool again (#678).
    if (isErrorResult(toolContext.output)) {
      return;
    }

    // The key the call read under, so an invalidation that came while the tool ran leaves what it computed unread
    const cacheStore = this.get(CacheStoreToken);
    const readKey = this.readKeys.get(toolContext);
    this.readKeys.delete(toolContext);
    if (readKey === NOT_CACHED) return;
    if (!(await this.credentialChangesAllow(toolContext, 'write'))) return;
    const callKey = readKey ?? (await this.resolveKey(cacheStore, tool, toolContext, callSurfaceOf(flowCtx), cache));
    if (callKey === undefined) return;

    // The tool has run: a store that does not take the result leaves it uncached, and the call keeps its answer
    const { output } = toolContext;
    const stored = await this.storeOutages.attempt('write', () =>
      storeUnlessInvalidated(cacheStore, callKey, output, this.getTtl(cache)),
    );
    this.singleFlight?.finish(cacheStore, toolContext, stored === true ? output : undefined);
  }

  /** A call that ran the tool for identical waiting calls and stored nothing lets them run it themselves. */
  @ToolHook.Finally('execute', { priority: 1000 })
  async endSingleFlight(flowCtx: FlowCtxOf<'tools:call-tool'>) {
    const { toolContext } = flowCtx.state;
    if (toolContext) this.singleFlight?.finish(this.get(CacheStoreToken), toolContext, undefined);
  }

  /**
   * The generations a tool that declares `invalidates` renews after it succeeds, worked out from its validated input
   * before it runs, so a target it cannot name fails the call before the tool changes anything.
   */
  private async planInvalidation(flowCtx: FlowCtxOf<'tools:call-tool'>): Promise<void> {
    const { tool, toolContext } = flowCtx.state;
    const cache = toolContext?.metadata.cache;
    if (!tool || !toolContext || typeof cache !== 'object' || cache.invalidates === undefined) return;
    const source = {
      // As `this.cache.invalidate()` in the tool does, when the call names another caller than its request
      callerIdentity: identifyCaller(
        namesOtherCaller(toolContext) ? requestOf(toolContext) : callerSourceOf(toolContext),
      )?.invalidatedWith[0],
      callingApp: appOfTool(tool.fullName, tool.name),
      validatedInputs: validatedInputsOf(this.get(ScopeEntry)),
    };
    const targets = resolveFromInput(cache.invalidates, toolContext.input);
    this.plannedInvalidations.set(toolContext, await generationKeysOfTargets(targets, source));
  }

  /**
   * After a successful call of a tool that declares `invalidates`, invalidate the entries it names. The call has already
   * changed something, so a store that does not answer never turns it into an error: the renewal is tried again, and
   * failing that, this instance neither serves nor stores those generations' entries, and renews them on a later lookup.
   */
  @ToolHook.Did('execute', { priority: 1000 })
  async invalidateAfterWrite(flowCtx: FlowCtxOf<'tools:call-tool'>) {
    const { toolContext } = flowCtx.state;
    const generationKeys = toolContext ? this.plannedInvalidations.get(toolContext) : undefined;
    if (!toolContext || !generationKeys) return;
    this.plannedInvalidations.delete(toolContext);
    if (isErrorResult(toolContext.output) || generationKeys.length === 0) return;
    await this.renewGenerations(generationKeys);
  }

  /**
   * Renew generations, and keep the ones the store doesn't take to renew on a later lookup. A failure that comes fast is
   * tried again, `attempts` times in all.
   *
   * @returns Whether the store took them
   */
  private async renewGenerations(generationKeys: readonly string[], attempts = RENEWAL_ATTEMPTS): Promise<boolean> {
    const cacheStore = this.get(CacheStoreToken);
    const ttl = generationTtlOf(this.options, this.get(ScopeEntry));
    const failuresBefore = this.renewalFailures;
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt += 1) {
      try {
        await cacheStore.renewGenerations?.(generationKeys, ttl);
        for (const generationKey of generationKeys) {
          const markedAt = this.unrenewedGenerations.get(generationKey);
          if (markedAt !== undefined && markedAt <= failuresBefore) this.unrenewedGenerations.delete(generationKey);
        }
        this.storeOutages.worked('renewal');
        return true;
      } catch (error) {
        if (attempt < attempts && Date.now() - startedAt < RENEWAL_RETRY_WITHIN_MS) {
          await delay(RENEWAL_RETRY_MS * attempt);
          continue;
        }
        this.renewalFailures += 1;
        for (const generationKey of generationKeys) this.unrenewedGenerations.set(generationKey, this.renewalFailures);
        this.storeOutages.failed('renewal', error);
        return false;
      }
    }
  }

  /**
   * Whether the caller's entries may be read and stored: no credential change of theirs waits for an invalidation. A
   * call refused at its read stores nothing either, even when the invalidation succeeds while it runs.
   */
  private async credentialChangesAllow(toolContext: object, at: 'read' | 'write'): Promise<boolean> {
    if (this.refusedReads.has(toolContext)) return false;
    const invalidation = this.get(CacheCredentialChangesToken);
    if (!(invalidation instanceof CredentialChangeInvalidation)) return true;
    const identities = identifyCaller(callerSourceOf(toolContext))?.invalidatedWith ?? [];
    const allowed = (await invalidation.allows(...identities)) && (await this.callerUnchanged(toolContext, identities));
    if (!allowed && at === 'read') this.refusedReads.add(toolContext);
    return allowed;
  }

  /**
   * Note the caller's generation before the call reads its credentials (the `authProviders` check), so a credential
   * change between that read and the cache read keeps the call's result out of the cache.
   */
  @ToolHook.Will('checkToolCredentials', { priority: 1000 })
  async noteCallerGeneration(flowCtx: FlowCtxOf<'tools:call-tool'>) {
    const { tool, toolContext } = flowCtx.state;
    const invalidation = this.get(CacheCredentialChangesToken);
    if (!tool || !toolContext || !(invalidation instanceof CredentialChangeInvalidation)) return;
    if (this.shouldBypassCache(flowCtx) || !this.cachesTool(tool, toolContext.metadata.cache)) return;
    const identities = identifyCaller(callerSourceOf(toolContext))?.invalidatedWith;
    const store = this.get(CacheStoreToken);
    if (identities === undefined || !store.readGenerations) return;
    // A renewal still pending for the caller is tried first, so the generation noted is the one it gives
    const noted = (await invalidation.allows(...identities))
      ? await this.storeOutages.attempt('generations', async () =>
          store.readGenerations?.(identities.map(callerGenerationKey)),
        )
      : STORE_FAILED;
    // Without the generation, the call can't tell a credential change from none: it neither reads nor stores
    if (noted === STORE_FAILED || noted === undefined) this.refusedReads.add(toolContext);
    else this.callerGenerations.set(toolContext, noted);
  }

  /** Whether the caller's generation is the one noted before the call read its credentials. */
  private async callerUnchanged(toolContext: object, identities: readonly string[]): Promise<boolean> {
    const noted = this.callerGenerations.get(toolContext);
    if (noted === undefined) return true;
    const store = this.get(CacheStoreToken);
    try {
      return sameGenerations(noted, await store.readGenerations?.(identities.map(callerGenerationKey)));
    } catch {
      return false;
    }
  }

  /** Whether the tool's calls are cached, by its `cache` metadata or the plugin's tool list. */
  private cachesTool(tool: { fullName: string; name: string }, cache: unknown): boolean {
    return this.shouldCacheTool(tool.fullName, cache as never) || this.shouldCacheTool(tool.name, cache as never);
  }

  /**
   * The storage key of a tool call, or undefined when the caller has no identity to key by, or is not the one of the
   * request (with `partition: 'token'`, not with the request's token): such a call is neither served from the cache nor
   * stored in it.
   *
   * Read and write both go through here. They used to build the key at two separate call
   * sites, and a key that differs between them silently disables the cache rather than
   * failing visibly. The call's surface is part of it: what a tool acting for the caller
   * (CodeCall's search and describe) returns depends on it. So are the generations of its
   * tool, call, caller and tags once one was invalidated: renewing one gives the call a new key. A store that does not
   * answer with those generations leaves the call uncached.
   */
  private async resolveKey(
    cacheStore: CacheStoreInterface,
    tool: { name: string; fullName: string },
    toolContext: { input?: unknown },
    surface: string | undefined,
    cache: CachePluginToolOptions | true | undefined,
  ): Promise<CallKey | undefined> {
    const caller = callerSourceOf(toolContext);
    const partition = (typeof cache === 'object' ? cache.partition : undefined) ?? this.options.partition ?? 'grants';
    const shared = this.options.keyByIdentity === false && partition !== 'token';
    if (!shared && namesOtherCaller(toolContext)) return undefined;
    const identified = shared ? undefined : identifyCaller(caller);
    const identity = partition === 'token' ? tokenIdentityOf(caller) : shared ? 'shared' : identified?.identity;
    if (identity === undefined) return undefined;
    // One caller can have several tokens: the tool finds that of its request, whichever the call names
    if (partition === 'token' && (tokenIdentityOf(requestOf(toolContext)) ?? identity) !== identity) return undefined;
    const grantedTo = (toolContext as Partial<ToolContext>).auth;
    const grants = !shared && partition === 'grants' && grantedTo ? keyByGrants(toolContext as ToolContext) : undefined;
    const keyBy = await this.keyByValues(tool.name, toolContext, cache);
    if (keyBy === UNKEYABLE) return undefined;

    const { input } = toolContext;
    const keyedInput = this.keyedArguments(tool.name, input);
    if (keyedInput === UNKEYABLE) return undefined;
    // Off, a lookup reads nothing more than in 1.15.0
    const generationKeys = this.options.invalidation
      ? generationKeysOfEntry(tool, input, identified?.invalidatedWith ?? [], cache)
      : undefined;
    if (generationKeys && this.unrenewedGenerations.size > 0) {
      const renewed = await this.renewalRetry.attempt(() =>
        this.renewGenerations([...this.unrenewedGenerations.keys()], 1),
      );
      // A store that just failed the renewal is not waited for again
      if (renewed === false) return undefined;
      if (generationKeys.some((generationKey) => this.unrenewedGenerations.has(generationKey))) return undefined;
    }
    const generations =
      generationKeys &&
      (await this.storeOutages.attempt('generations', async () => cacheStore.readGenerations?.(generationKeys)));
    // Without the generations, an entry can't be told from an invalidated one
    if (generations === STORE_FAILED) return undefined;
    // Left out until one is renewed, so the key of a call nothing invalidated is the same with the option on and off
    const invalidated = generations?.some((generation) => generation !== null) ? generations : undefined;

    // Digest rather than concatenate: `hashObject` joined keys and values with `:` and `;`,
    // so distinct inputs could produce the same string, and the key grew with the payload.
    const key = sha256Hex(
      JSON.stringify({
        server: this.get(ScopeEntry).metadata.info.name,
        identity,
        tool: tool.fullName,
        input: keyedInput,
        surface,
        ...(grants !== undefined && { grants }),
        ...(invalidated && { generations: invalidated }),
        ...(keyBy !== undefined && { keyBy }),
      }),
    );
    return { key, generationKeys, generations };
  }

  /**
   * What the plugin's and the tool's `keyBy` return for a call, or undefined when neither is set. A `keyBy` that throws
   * or returns a value it cannot key by leaves the call uncached ({@link UNKEYABLE}), with a warning once per tool.
   */
  private async keyByValues(
    toolName: string,
    toolContext: object,
    cache: CachePluginToolOptions | true | undefined,
  ): Promise<unknown> {
    const keyBys = [this.options.keyBy, typeof cache === 'object' ? cache.keyBy : undefined].filter(
      (keyBy): keyBy is CacheKeyBy => keyBy !== undefined,
    );
    if (keyBys.length === 0) return undefined;
    try {
      // An async mapper turns a keyBy that throws into a rejection, so no other keyBy's rejection goes unobserved
      return keyByValue(await Promise.all(keyBys.map(async (keyBy) => keyBy(toolContext as ToolContext))));
    } catch (error) {
      return this.unkeyable(toolName, `CachePlugin does not cache "${toolName}": its keyBy failed`, error);
    }
  }

  /** The call's arguments as its key holds them; {@link UNKEYABLE}, with a warning once per tool, when none can. */
  private keyedArguments(toolName: string, input: unknown): unknown {
    try {
      return keyByArguments(input);
    } catch (error) {
      return this.unkeyable(toolName, `CachePlugin does not cache a call of "${toolName}"`, error);
    }
  }

  private unkeyable(toolName: string, message: string, error: unknown): typeof UNKEYABLE {
    if (!this.unkeyableTools.has(toolName)) {
      this.unkeyableTools.add(toolName);
      this.get(FrontMcpLogger).warn(message, { error: error instanceof Error ? error.message : String(error) });
    }
    return UNKEYABLE;
  }

  /**
   * Check if a tool is cacheable based on metadata or tools list.
   * This can be used by other plugins or flows to determine cacheability.
   */
  isCacheable(toolName: string): boolean {
    return matchesToolPattern(toolName, this.options.toolPatterns ?? []);
  }
}

/** The surface (`'mcp'`, `'agent'`, ...) a call arrived on, from the context its flow was started with. */
function callSurfaceOf(flowCtx: FlowCtxOf<'tools:call-tool'>): string | undefined {
  const rawInput = flowCtx.rawInput as { ctx?: { surface?: unknown } } | null | undefined;
  const surface = rawInput?.ctx?.surface;
  return typeof surface === 'string' ? surface : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((settle) => setTimeout(settle, ms));
}

/** A call's storage key, with the generations it holds and their keys when invalidation is on. */
interface CallKey {
  key: string;
  generationKeys: string[] | undefined;
  generations: (string | null)[] | undefined;
}

/** The generation keys of a call's tool, call, caller and tags. */
function generationKeysOfEntry(
  tool: { name: string; fullName: string },
  input: unknown,
  callers: readonly string[],
  cache: CachePluginToolOptions | true | undefined,
): string[] {
  const tags = typeof cache === 'object' ? resolveFromInput(cache.tags, input) : [];
  return generationKeysOfCall({ toolName: tool.name, toolFullName: tool.fullName, input, callers, tags });
}

/**
 * Store a call's result under the key it read, and delete it again when an invalidation came while the tool ran, so it
 * is not found once that invalidation's generation expires.
 *
 * @returns Whether the result stays stored
 */
async function storeUnlessInvalidated(
  cacheStore: CacheStoreInterface,
  callKey: CallKey,
  value: unknown,
  ttl: number,
): Promise<boolean> {
  await cacheStore.setValue(callKey.key, value, ttl);
  if (!callKey.generationKeys || !callKey.generations) return true;
  try {
    if (sameGenerations(callKey.generations, await cacheStore.readGenerations?.(callKey.generationKeys))) return true;
  } catch (error) {
    // Whether an invalidation came is not known, so the entry goes too; the failure is the one to report
    await cacheStore.delete(callKey.key).catch(() => undefined);
    throw error;
  }
  await cacheStore.delete(callKey.key);
  return false;
}

/** Whether the generations read now are the ones the call read before running; none read counts as unchanged. */
function sameGenerations(read: (string | null)[], current: (string | null)[] | undefined): boolean {
  return current === undefined || read.every((generation, index) => generation === current[index]);
}

/**
 * The calls a target's `input` names: for each of the server's tools it names, the tool's full name and the input once
 * the tool validated it (as a call's input is before it is cached).
 *
 * @throws CachePluginConfigurationError when the server has no tool it names, which could tell what the input becomes,
 *   or when no tool it names takes the input
 */
function validatedInputsOf(scope: ScopeEntry): ValidatedInputs {
  return async (toolName, app, input) => {
    const tools = scope.tools
      .getTools(true)
      .filter((tool) => tool.name === toolName && (app === undefined || appOfTool(tool.fullName, tool.name) === app));
    if (tools.length === 0) {
      throw new CachePluginConfigurationError(
        `CachePlugin invalidation names tool "${toolName}" with an input, and this server has no such tool to ` +
          'validate it: name the tool without an input, or invalidate from a server that has it.',
      );
    }
    const parsed = await Promise.all(
      tools.map(async (tool) => {
        try {
          return [{ toolFullName: tool.fullName, input: await tool.parseInput({ name: tool.name, arguments: input }) }];
        } catch {
          return [];
        }
      }),
    );
    const calls = parsed.flat();
    if (calls.length === 0) {
      throw new CachePluginConfigurationError(
        `CachePlugin invalidation input is not an input tool "${toolName}" takes.`,
      );
    }
    return calls;
  };
}

/** Refuse `cache.tags` or `cache.invalidates` on a tool while `invalidation` is off, before the tool runs. */
function assertInvalidationFor(cache: CachePluginToolOptions | true | undefined, options: CachePluginOptions): void {
  if (options.invalidation || typeof cache !== 'object') return;
  if (cache.tags !== undefined || cache.invalidates !== undefined) {
    throw new CachePluginConfigurationError(INVALIDATION_OFF_MESSAGE);
  }
}

/** The auth info and verified session of a tool call, from its own auth info or its request context. */
function callerSourceOf(toolContext: unknown): CallerSource {
  const { authInfo, verifiedSessionId } = requestOf(toolContext);
  return { authInfo: (toolContext as CallerSource).authInfo ?? authInfo, verifiedSessionId };
}

/** The caller of the request a tool call runs in, which is the one `this.auth` names in the tool. */
function requestOf(toolContext: unknown): CallerSource {
  return (toolContext as { tryGetContext?: () => CallerSource | undefined }).tryGetContext?.() ?? {};
}

/**
 * Whether a tool call names another caller than the request it runs in. Two callers a host tells apart by a token, a
 * tenant or a client id alone name nobody `isOtherCaller` could compare, so an entry of such a caller needs a request of
 * exactly theirs.
 */
function namesOtherCaller(toolContext: unknown): boolean {
  const { authInfo } = toolContext as CallerSource;
  const request = requestOf(toolContext);
  if (authInfo === undefined || request.authInfo === undefined) return false;
  if (isOtherCaller(authInfo, request.authInfo)) return true;
  const [called, requesting] = [callerSourceOf(toolContext), request].map(identifyCaller);
  return Boolean(called?.isGivenByHost || requesting?.isGivenByHost) && called?.identity !== requesting?.identity;
}

/** A metadata list given as is, or as a function of the call's input. */
function resolveFromInput<Item>(
  value: readonly Item[] | CacheInputFunction<readonly Item[]> | undefined,
  input: unknown,
): readonly Item[] {
  if (value === undefined) return [];
  return typeof value === 'function' ? value(input as Record<string, unknown>) : value;
}

/** Whether a stored value is a result to answer with: no error result, and one that matches the tool's output schema. */
async function isServable(
  tool: { safeParseOutputAsync(value: unknown): Promise<{ success: boolean }> },
  value: unknown,
): Promise<boolean> {
  return !isErrorResult(value) && (await tool.safeParseOutputAsync(value)).success;
}

/**
 * Answer with a stored result in place of the tool: the call finalizes it as a returned value. The hit is marked on
 * the result's own _meta: merged into the value, it became part of the tool's data, and without an outputSchema it
 * reached structuredContent and the text.
 */
function serveFromCache(
  flowCtx: FlowCtxOf<'tools:call-tool'>,
  toolContext: { respond(value: unknown): void },
  value: unknown,
): void {
  flowCtx.state.set('resultMeta', { ...flowCtx.state.resultMeta, cache: 'hit' });
  toolContext.respond(value);
}

/**
 * Whether a tool's output is an MCP result the tool returned as a failure: a `CallToolResult`
 * (a `content` array, the shape the SDK passes through as-is) with `isError: true`.
 */
function isErrorResult(output: unknown): boolean {
  if (typeof output !== 'object' || output === null) return false;
  const result = output as { content?: unknown; isError?: unknown };
  return result.isError === true && Array.isArray(result.content);
}
