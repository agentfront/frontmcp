import 'reflect-metadata';

import { FrontMcpConfig, FrontMcpLogger, ScopeEntry } from '@frontmcp/sdk';

import CachePlugin from '../cache.plugin';
import { CacheStoreToken } from '../cache.symbol';
import CacheMemoryProvider from '../providers/cache-memory.provider';
import CacheRedisProvider from '../providers/cache-redis.provider';
import CacheUpstashProvider from '../providers/cache-upstash.provider';

// Helper type for the memory store's factory provider, which needs no injected dependencies
type MemoryFactoryProvider = { name: string; provide: symbol; useFactory: () => unknown };
// Helper type for factory providers returned by dynamicProviders
type FactoryProvider = {
  name: string;
  provide: symbol;
  inject: () => unknown[];
  useFactory: (...args: unknown[]) => unknown;
};

// Mock ioredis to prevent actual Redis connections
jest.mock('ioredis', () => {
  return jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    exists: jest.fn(),
    quit: jest.fn(),
  }));
});

// Mock @upstash/redis
jest.mock('@upstash/redis', () => ({
  Redis: jest.fn().mockReturnValue({
    set: jest.fn(),
    get: jest.fn(),
    del: jest.fn(),
    exists: jest.fn(),
  }),
}));

describe('CachePlugin', () => {
  describe('dynamicProviders', () => {
    describe('type: memory', () => {
      it('should create memory provider with default TTL', () => {
        const providers = CachePlugin.dynamicProviders({ type: 'memory' });
        const provider = providers[0] as MemoryFactoryProvider;

        expect(providers).toHaveLength(3);
        expect(provider.name).toBe('cache:memory');
        expect(provider.provide).toBe(CacheStoreToken);
        expect(provider.useFactory()).toBeInstanceOf(CacheMemoryProvider);
      });

      it('should create memory provider with custom TTL', () => {
        const providers = CachePlugin.dynamicProviders({
          type: 'memory',
          defaultTTL: 7200,
        });
        const provider = providers[0] as MemoryFactoryProvider;

        expect(providers).toHaveLength(3);
        expect(provider.useFactory()).toBeInstanceOf(CacheMemoryProvider);
      });

      it('should build a new memory store for every server that installs it', () => {
        const provider = CachePlugin.dynamicProviders({ type: 'memory' })[0] as MemoryFactoryProvider;

        expect(provider.useFactory()).not.toBe(provider.useFactory());
      });
    });

    describe('type: redis', () => {
      it('should create redis provider with config', () => {
        const providers = CachePlugin.dynamicProviders({
          type: 'redis',
          config: {
            host: 'localhost',
            port: 6379,
            password: 'secret',
            db: 1,
          },
        });
        const provider = providers[0] as FactoryProvider;

        expect(providers).toHaveLength(3);
        expect(provider.name).toBe('cache:redis');
        expect(provider.provide).toBe(CacheStoreToken);
        expect(provider.useFactory()).toBeInstanceOf(CacheRedisProvider);
      });

      it('should create redis provider with defaultTTL', () => {
        const providers = CachePlugin.dynamicProviders({
          type: 'redis',
          config: { host: 'localhost', port: 6379 },
          defaultTTL: 3600,
        });
        const provider = providers[0] as FactoryProvider;

        expect(providers).toHaveLength(3);
        expect(provider.useFactory()).toBeInstanceOf(CacheRedisProvider);
      });
    });

    describe('type: redis-client', () => {
      it('should create redis provider with existing client', () => {
        const mockClient = {
          get: jest.fn(),
          set: jest.fn(),
          del: jest.fn(),
          exists: jest.fn(),
          quit: jest.fn(),
          on: jest.fn(),
        } as any;

        const providers = CachePlugin.dynamicProviders({
          type: 'redis-client',
          client: mockClient,
        });
        const provider = providers[0] as FactoryProvider;

        expect(providers).toHaveLength(3);
        expect(provider.name).toBe('cache:redis');
        expect(provider.useFactory()).toBeInstanceOf(CacheRedisProvider);
      });
    });

    describe('type: global-store', () => {
      it('should create provider with inject and useFactory', () => {
        const providers = CachePlugin.dynamicProviders({ type: 'global-store' });
        const provider = providers[0] as FactoryProvider;

        expect(providers).toHaveLength(3);
        expect(provider.name).toBe('cache:global-store');
        expect(provider.provide).toBe(CacheStoreToken);
        expect(provider.inject).toBeDefined();
        expect(provider.useFactory).toBeDefined();
        expect(typeof provider.inject).toBe('function');
        expect(typeof provider.useFactory).toBe('function');
      });

      it("should inject the server's config and logger", () => {
        const providers = CachePlugin.dynamicProviders({ type: 'global-store' });
        const provider = providers[0] as FactoryProvider;

        expect(provider.inject()).toEqual([FrontMcpConfig, FrontMcpLogger]);
      });

      it('should create Upstash provider when global config is upstash', () => {
        const providers = CachePlugin.dynamicProviders({
          type: 'global-store',
          defaultTTL: 1800,
        });
        const provider = providers[0] as FactoryProvider;

        const mockConfig = {
          redis: {
            provider: 'upstash',
            url: 'https://kv.upstash.io',
            token: 'secret-token',
            keyPrefix: 'app:',
          },
        };

        const result = provider.useFactory(mockConfig);
        expect(result).toBeInstanceOf(CacheUpstashProvider);
      });

      it('should create Redis provider when global config is redis', () => {
        const providers = CachePlugin.dynamicProviders({
          type: 'global-store',
          defaultTTL: 3600,
        });
        const provider = providers[0] as FactoryProvider;

        const mockConfig = {
          redis: {
            provider: 'redis',
            host: 'redis.example.com',
            port: 6380,
            password: 'secret',
            db: 2,
          },
        };

        const result = provider.useFactory(mockConfig);
        expect(result).toBeInstanceOf(CacheRedisProvider);
      });

      it("should connect a Redis global store with the server's TLS setting and key prefix", () => {
        const Redis = require('ioredis');
        const provider = CachePlugin.dynamicProviders({ type: 'global-store' })[0] as FactoryProvider;
        Redis.mockClear();

        provider.useFactory({
          redis: {
            provider: 'redis',
            host: 'redis.example.com',
            port: 6380,
            password: 'secret',
            tls: true,
            keyPrefix: 'billing:',
          },
        });
        provider.useFactory({ redis: { provider: 'redis', host: 'redis.example.com', tls: false, keyPrefix: 'mcp:' } });

        expect(Redis).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ host: 'redis.example.com', password: 'secret', tls: {}, keyPrefix: 'billing:' }),
        );
        expect(Redis).toHaveBeenNthCalledWith(2, expect.objectContaining({ tls: undefined, keyPrefix: 'mcp:' }));
      });

      it("puts the server's key prefix on every key when the server's redis is a client", async () => {
        const stored = new Map<string, string>();
        const client = {
          status: 'ready',
          get: jest.fn(async (key: string) => stored.get(key) ?? null),
          set: jest.fn(async (key: string, value: string) => void stored.set(key, value)),
          del: jest.fn(async (key: string) => Number(stored.delete(key))),
          exists: jest.fn(async (key: string) => Number(stored.has(key))),
          quit: jest.fn(),
          on: jest.fn(),
          duplicate: jest.fn(),
        };
        const provider = CachePlugin.dynamicProviders({ type: 'global-store' })[0] as FactoryProvider;
        const billing = provider.useFactory({
          redis: { provider: 'redis', client, keyPrefix: 'billing:' },
        }) as CacheRedisProvider;
        const support = provider.useFactory({
          redis: { provider: 'redis', client, keyPrefix: 'support:' },
        }) as CacheRedisProvider;

        await billing.setValue('entry', { total: 1 });

        expect([...stored.keys()]).toEqual(['billing:entry']);
        await expect(billing.getValue('entry')).resolves.toEqual({ total: 1 });
        await expect(support.getValue('entry')).resolves.toBeUndefined();
        await expect(support.exists('entry')).resolves.toBe(false);
        await billing.delete('entry');
        expect(stored.size).toBe(0);
      });

      it('should create Redis provider for legacy config without provider field', () => {
        const providers = CachePlugin.dynamicProviders({ type: 'global-store' });
        const provider = providers[0] as FactoryProvider;

        const mockConfig = {
          redis: {
            host: 'legacy-host',
            port: 6379,
          },
        };

        const result = provider.useFactory(mockConfig);
        expect(result).toBeInstanceOf(CacheRedisProvider);
      });

      it('should throw GlobalConfigNotFoundError when redis is not configured', () => {
        const providers = CachePlugin.dynamicProviders({ type: 'global-store' });
        const provider = providers[0] as FactoryProvider;

        expect(() => provider.useFactory({ redis: undefined })).toThrow(
          'Plugin "CachePlugin" requires global "redis" configuration',
        );
      });

      it('should throw GlobalConfigNotFoundError when config has no redis', () => {
        const providers = CachePlugin.dynamicProviders({ type: 'global-store' });
        const provider = providers[0] as FactoryProvider;

        expect(() => provider.useFactory({})).toThrow('Plugin "CachePlugin" requires global "redis" configuration');
      });

      it('should pass defaultTTL to Upstash provider', () => {
        const providers = CachePlugin.dynamicProviders({
          type: 'global-store',
          defaultTTL: 7200,
        });
        const provider = providers[0] as FactoryProvider;

        const mockConfig = {
          redis: {
            provider: 'upstash',
          },
        };

        const result = provider.useFactory(mockConfig) as CacheUpstashProvider;
        expect(result).toBeInstanceOf(CacheUpstashProvider);
      });
    });
  });

  describe('defaultOptions', () => {
    it('should have memory as default type', () => {
      expect(CachePlugin.defaultOptions).toEqual({ type: 'memory' });
    });
  });

  describe('constructor', () => {
    it('should set default TTL to 1 day', () => {
      const plugin = new CachePlugin();
      expect(plugin.options.defaultTTL).toBe(60 * 60 * 24);
    });

    it('should merge provided options with defaults', () => {
      const plugin = new CachePlugin({ type: 'memory', defaultTTL: 3600 });
      expect(plugin.options.type).toBe('memory');
      expect(plugin.options.defaultTTL).toBe(3600);
    });

    it('should accept toolPatterns array option', () => {
      const plugin = new CachePlugin({
        type: 'memory',
        toolPatterns: ['mintlify:*', 'local:ping'],
      });
      expect(plugin.options.toolPatterns).toEqual(['mintlify:*', 'local:ping']);
    });

    it('should accept bypassHeader option', () => {
      const plugin = new CachePlugin({
        type: 'memory',
        bypassHeader: 'x-frontmcp-no-cache',
      });
      expect(plugin.options.bypassHeader).toBe('x-frontmcp-no-cache');
    });
  });

  describe('shouldCacheTool', () => {
    it('should return true when cache metadata is true', () => {
      const plugin = new CachePlugin({ type: 'memory' });
      const result = (plugin as any).shouldCacheTool('any:tool', true);
      expect(result).toBe(true);
    });

    it('should return true when cache metadata is an object', () => {
      const plugin = new CachePlugin({ type: 'memory' });
      const result = (plugin as any).shouldCacheTool('any:tool', { ttl: 3600 });
      expect(result).toBe(true);
    });

    it('should check toolPatterns when metadata is false/undefined', () => {
      const plugin = new CachePlugin({ type: 'memory', toolPatterns: ['test:*'] });
      expect((plugin as any).shouldCacheTool('test:tool', false)).toBe(true);
      expect((plugin as any).shouldCacheTool('test:tool', undefined)).toBe(true);
      expect((plugin as any).shouldCacheTool('other:tool', undefined)).toBe(false);
    });

    it('should return false when no patterns and no metadata', () => {
      const plugin = new CachePlugin({ type: 'memory' });
      const result = (plugin as any).shouldCacheTool('any:tool', undefined);
      expect(result).toBe(false);
    });
  });

  describe('getTtl', () => {
    it('should return TTL from cache metadata object', () => {
      const plugin = new CachePlugin({ type: 'memory', defaultTTL: 1000 });
      const result = (plugin as any).getTtl({ ttl: 5000 });
      expect(result).toBe(5000);
    });

    it('should return default TTL when metadata is true', () => {
      const plugin = new CachePlugin({ type: 'memory', defaultTTL: 2000 });
      const result = (plugin as any).getTtl(true);
      expect(result).toBe(2000);
    });

    it('should return default TTL when metadata is undefined', () => {
      const plugin = new CachePlugin({ type: 'memory', defaultTTL: 3000 });
      const result = (plugin as any).getTtl(undefined);
      expect(result).toBe(3000);
    });

    it('should return default TTL when metadata object has no ttl', () => {
      const plugin = new CachePlugin({ type: 'memory', defaultTTL: 4000 });
      const result = (plugin as any).getTtl({ slideWindow: true });
      expect(result).toBe(4000);
    });

    it('should return 24h default when no defaultTTL configured', () => {
      const plugin = new CachePlugin({ type: 'memory' });
      // defaultTTL is set in constructor, but test the fallback path
      (plugin.options as any).defaultTTL = undefined;
      const result = (plugin as any).getTtl(undefined);
      expect(result).toBe(60 * 60 * 24);
    });
  });

  describe('shouldBypassCache', () => {
    it('should return false when context storage is not available', () => {
      const plugin = new CachePlugin({ type: 'memory' });
      // Mock get to throw
      (plugin as any).get = () => {
        throw new Error('Not available');
      };
      const mockFlowCtx = {} as any;
      const result = (plugin as any).shouldBypassCache(mockFlowCtx);
      expect(result).toBe(false);
    });

    it('should return false when no custom headers', () => {
      const plugin = new CachePlugin({ type: 'memory' });
      (plugin as any).get = () => ({
        getStore: () => ({ metadata: {} }),
      });
      const mockFlowCtx = {} as any;
      const result = (plugin as any).shouldBypassCache(mockFlowCtx);
      expect(result).toBe(false);
    });

    it('should return true when bypass header is "true"', () => {
      const plugin = new CachePlugin({ type: 'memory' });
      (plugin as any).get = () => ({
        getStore: () => ({
          metadata: {
            customHeaders: { 'x-frontmcp-disable-cache': 'true' },
          },
        }),
      });
      const mockFlowCtx = {} as any;
      const result = (plugin as any).shouldBypassCache(mockFlowCtx);
      expect(result).toBe(true);
    });

    it('should return true when bypass header is "1"', () => {
      const plugin = new CachePlugin({ type: 'memory' });
      (plugin as any).get = () => ({
        getStore: () => ({
          metadata: {
            customHeaders: { 'x-frontmcp-disable-cache': '1' },
          },
        }),
      });
      const mockFlowCtx = {} as any;
      const result = (plugin as any).shouldBypassCache(mockFlowCtx);
      expect(result).toBe(true);
    });

    it('should return false when bypass header has other value', () => {
      const plugin = new CachePlugin({ type: 'memory' });
      (plugin as any).get = () => ({
        getStore: () => ({
          metadata: {
            customHeaders: { 'x-frontmcp-disable-cache': 'false' },
          },
        }),
      });
      const mockFlowCtx = {} as any;
      const result = (plugin as any).shouldBypassCache(mockFlowCtx);
      expect(result).toBe(false);
    });

    it('should use custom bypass header', () => {
      const plugin = new CachePlugin({ type: 'memory', bypassHeader: 'x-frontmcp-custom-bypass' });
      (plugin as any).get = () => ({
        getStore: () => ({
          metadata: {
            customHeaders: { 'x-frontmcp-custom-bypass': 'true' },
          },
        }),
      });
      const mockFlowCtx = {} as any;
      const result = (plugin as any).shouldBypassCache(mockFlowCtx);
      expect(result).toBe(true);
    });
  });

  describe('willReadCache hook', () => {
    let plugin: CachePlugin;
    let mockCacheStore: any;

    /** A flow state for the hit path, which keeps what the hook sets the way FlowState does. */
    function hitState(initial: Record<string, unknown>): Record<string, unknown> {
      const state: Record<string, unknown> = { ...initial };
      state['set'] = (key: string, value: unknown) => {
        state[key] = value;
        return state;
      };
      return state;
    }

    beforeEach(() => {
      // These contexts carry no caller, so key without one; the identity specs cover keying by caller.
      plugin = new CachePlugin({ type: 'memory', toolPatterns: ['test:*'], keyByIdentity: false });
      mockCacheStore = {
        getValue: jest.fn(),
        setValue: jest.fn(),
        delete: jest.fn(),
      };
      (plugin as any).get = (token: any) => {
        if (token === CacheStoreToken) return mockCacheStore;
        if (token === ScopeEntry) return { metadata: { info: { name: 'desk' } } };
        return {
          getStore: () => ({ metadata: {} }),
        };
      };
    });

    it('should return early when tool is undefined', async () => {
      const flowCtx = { state: { tool: undefined, toolContext: undefined } } as any;
      await plugin.willReadCache(flowCtx);
      expect(mockCacheStore.getValue).not.toHaveBeenCalled();
    });

    it('should return early when toolContext is undefined', async () => {
      const flowCtx = { state: { tool: {}, toolContext: undefined } } as any;
      await plugin.willReadCache(flowCtx);
      expect(mockCacheStore.getValue).not.toHaveBeenCalled();
    });

    it('should return early when cache is bypassed', async () => {
      (plugin as any).get = () => ({
        getStore: () => ({
          metadata: { customHeaders: { 'x-frontmcp-disable-cache': 'true' } },
        }),
      });
      const flowCtx = {
        state: {
          tool: { fullName: 'test:tool', name: 'test:tool' },
          toolContext: { metadata: { cache: true }, input: {} },
        },
      } as any;
      await plugin.willReadCache(flowCtx);
      expect(mockCacheStore.getValue).not.toHaveBeenCalled();
    });

    it('should return early when tool should not be cached', async () => {
      plugin = new CachePlugin({ type: 'memory' }); // no toolPatterns
      (plugin as any).get = () => mockCacheStore;
      const flowCtx = {
        state: {
          tool: { fullName: 'other:tool', name: 'other:tool' },
          toolContext: { metadata: {}, input: {} },
        },
      } as any;
      await plugin.willReadCache(flowCtx);
      expect(mockCacheStore.getValue).not.toHaveBeenCalled();
    });

    it('should return early when input is undefined', async () => {
      const flowCtx = {
        state: {
          tool: { fullName: 'test:tool', name: 'test:tool' },
          toolContext: { metadata: { cache: true }, input: undefined },
        },
      } as any;
      await plugin.willReadCache(flowCtx);
      expect(mockCacheStore.getValue).not.toHaveBeenCalled();
    });

    it('should check cache for matching tool', async () => {
      mockCacheStore.getValue.mockResolvedValue(undefined);
      const flowCtx = {
        state: {
          tool: { fullName: 'test:tool', name: 'test:tool' },
          toolContext: { metadata: {}, input: { key: 'value' } },
        },
      } as any;
      await plugin.willReadCache(flowCtx);
      expect(mockCacheStore.getValue).toHaveBeenCalled();
    });

    it('should answer with the cached output when cache hit with plain object', async () => {
      const cachedData = { data: 'cached' };
      mockCacheStore.getValue.mockResolvedValue(cachedData);
      const respondMock = jest.fn();
      const mockTool = {
        fullName: 'test:tool',
        name: 'test:tool',
        safeParseOutputAsync: jest.fn().mockResolvedValue({ success: true }),
      };
      const flowCtx = {
        state: hitState({
          tool: mockTool,
          toolContext: {
            metadata: { cache: true },
            input: { key: 'value' },
            respond: respondMock,
          },
          rawOutput: undefined,
        }),
      } as any;

      await plugin.willReadCache(flowCtx);

      expect(respondMock).toHaveBeenCalledWith({ data: 'cached' });
    });

    it('should mark a hit on the result metadata, not in the cached data', async () => {
      mockCacheStore.getValue.mockResolvedValue({ data: 'cached' });
      const mockTool = {
        fullName: 'test:tool',
        name: 'test:tool',
        safeParseOutputAsync: jest.fn().mockResolvedValue({ success: true }),
      };
      const flowCtx = {
        state: hitState({
          tool: mockTool,
          toolContext: { metadata: { cache: true }, input: { key: 'value' }, respond: jest.fn() },
        }),
      } as any;

      await plugin.willReadCache(flowCtx);

      expect(flowCtx.state.resultMeta).toEqual({ cache: 'hit' });
    });

    it('should keep result metadata another hook recorded', async () => {
      mockCacheStore.getValue.mockResolvedValue({ data: 'cached' });
      const mockTool = {
        fullName: 'test:tool',
        name: 'test:tool',
        safeParseOutputAsync: jest.fn().mockResolvedValue({ success: true }),
      };
      const flowCtx = {
        state: hitState({
          tool: mockTool,
          toolContext: { metadata: { cache: true }, input: { key: 'value' }, respond: jest.fn() },
          resultMeta: { traced: 'yes' },
        }),
      } as any;

      await plugin.willReadCache(flowCtx);

      expect(flowCtx.state.resultMeta).toEqual({ traced: 'yes', cache: 'hit' });
    });

    it('should return cached data as-is for primitives', async () => {
      const cachedData = 'simple string';
      mockCacheStore.getValue.mockResolvedValue(cachedData);
      const respondMock = jest.fn();
      const mockTool = {
        fullName: 'test:tool',
        name: 'test:tool',
        safeParseOutputAsync: jest.fn().mockResolvedValue({ success: true }),
      };
      const flowCtx = {
        state: hitState({
          tool: mockTool,
          toolContext: {
            metadata: { cache: true },
            input: { key: 'value' },
            respond: respondMock,
          },
          rawOutput: undefined,
        }),
      } as any;

      await plugin.willReadCache(flowCtx);

      expect(respondMock).toHaveBeenCalledWith('simple string');
    });

    it('should return cached data as-is for arrays', async () => {
      const cachedData = [1, 2, 3];
      mockCacheStore.getValue.mockResolvedValue(cachedData);
      const respondMock = jest.fn();
      const mockTool = {
        fullName: 'test:tool',
        name: 'test:tool',
        safeParseOutputAsync: jest.fn().mockResolvedValue({ success: true }),
      };
      const flowCtx = {
        state: hitState({
          tool: mockTool,
          toolContext: {
            metadata: { cache: true },
            input: { key: 'value' },
            respond: respondMock,
          },
          rawOutput: undefined,
        }),
      } as any;

      await plugin.willReadCache(flowCtx);

      expect(respondMock).toHaveBeenCalledWith([1, 2, 3]);
    });

    it('should delete invalid cached data', async () => {
      const cachedData = { data: 'cached' };
      mockCacheStore.getValue.mockResolvedValue(cachedData);
      const mockTool = {
        fullName: 'test:tool',
        name: 'test:tool',
        safeParseOutputAsync: jest.fn().mockResolvedValue({ success: false }),
      };
      const flowCtx = {
        state: {
          tool: mockTool,
          toolContext: { metadata: { cache: true }, input: { key: 'value' } },
        },
      } as any;

      await plugin.willReadCache(flowCtx);

      expect(mockCacheStore.delete).toHaveBeenCalled();
    });

    it('should slide window when slideWindow is true', async () => {
      const cachedData = { data: 'cached' };
      mockCacheStore.getValue.mockResolvedValue(cachedData);
      const respondMock = jest.fn();
      const mockTool = {
        fullName: 'test:tool',
        name: 'test:tool',
        safeParseOutputAsync: jest.fn().mockResolvedValue({ success: true }),
      };
      const flowCtx = {
        state: hitState({
          tool: mockTool,
          toolContext: {
            metadata: { cache: { ttl: 1000, slideWindow: true } },
            input: { key: 'value' },
            respond: respondMock,
          },
          rawOutput: undefined,
        }),
      } as any;

      await plugin.willReadCache(flowCtx);

      expect(mockCacheStore.setValue).toHaveBeenCalled();
    });

    it('should leave the _meta a tool returned itself in the cached data', async () => {
      const cachedData = { data: 'cached', _meta: { source: 'api' } };
      mockCacheStore.getValue.mockResolvedValue(cachedData);
      const respondMock = jest.fn();
      const mockTool = {
        fullName: 'test:tool',
        name: 'test:tool',
        safeParseOutputAsync: jest.fn().mockResolvedValue({ success: true }),
      };
      const flowCtx = {
        state: hitState({
          tool: mockTool,
          toolContext: {
            metadata: { cache: true },
            input: { key: 'value' },
            respond: respondMock,
          },
          rawOutput: undefined,
        }),
      } as any;

      await plugin.willReadCache(flowCtx);

      expect({ answer: respondMock.mock.calls[0]?.[0], resultMeta: flowCtx.state.resultMeta }).toEqual({
        answer: { data: 'cached', _meta: { source: 'api' } },
        resultMeta: { cache: 'hit' },
      });
    });
  });

  describe('willWriteCache hook', () => {
    let plugin: CachePlugin;
    let mockCacheStore: any;

    beforeEach(() => {
      // These contexts carry no caller, so key without one; the identity specs cover keying by caller.
      plugin = new CachePlugin({ type: 'memory', toolPatterns: ['test:*'], keyByIdentity: false });
      mockCacheStore = {
        getValue: jest.fn(),
        setValue: jest.fn(),
        delete: jest.fn(),
      };
      (plugin as any).get = (token: any) => {
        if (token === CacheStoreToken) return mockCacheStore;
        if (token === ScopeEntry) return { metadata: { info: { name: 'desk' } } };
        return {
          getStore: () => ({ metadata: {} }),
        };
      };
    });

    it('should return early when tool is undefined', async () => {
      const flowCtx = { state: { tool: undefined, toolContext: undefined } } as any;
      await plugin.willWriteCache(flowCtx);
      expect(mockCacheStore.setValue).not.toHaveBeenCalled();
    });

    it('should return early when cache is bypassed', async () => {
      (plugin as any).get = () => ({
        getStore: () => ({
          metadata: { customHeaders: { 'x-frontmcp-disable-cache': 'true' } },
        }),
      });
      const flowCtx = {
        state: {
          tool: { fullName: 'test:tool', name: 'test:tool' },
          toolContext: { metadata: { cache: true }, input: {}, output: {} },
        },
      } as any;
      await plugin.willWriteCache(flowCtx);
      expect(mockCacheStore.setValue).not.toHaveBeenCalled();
    });

    it('should return early when tool should not be cached', async () => {
      plugin = new CachePlugin({ type: 'memory' }); // no toolPatterns
      (plugin as any).get = () => mockCacheStore;
      const flowCtx = {
        state: {
          tool: { fullName: 'other:tool', name: 'other:tool' },
          toolContext: { metadata: {}, input: {}, output: {} },
        },
      } as any;
      await plugin.willWriteCache(flowCtx);
      expect(mockCacheStore.setValue).not.toHaveBeenCalled();
    });

    it('should return early when input is undefined', async () => {
      const flowCtx = {
        state: {
          tool: { fullName: 'test:tool', name: 'test:tool' },
          toolContext: { metadata: { cache: true }, input: undefined, output: {} },
        },
      } as any;
      await plugin.willWriteCache(flowCtx);
      expect(mockCacheStore.setValue).not.toHaveBeenCalled();
    });

    it('should write cache for matching tool', async () => {
      const flowCtx = {
        state: {
          tool: { fullName: 'test:tool', name: 'test:tool' },
          toolContext: {
            metadata: {},
            input: { key: 'value' },
            output: { result: 'data' },
          },
        },
      } as any;

      await plugin.willWriteCache(flowCtx);

      expect(mockCacheStore.setValue).toHaveBeenCalledWith(expect.any(String), { result: 'data' }, expect.any(Number));
    });

    it('should use custom TTL from metadata', async () => {
      const flowCtx = {
        state: {
          tool: { fullName: 'test:tool', name: 'test:tool' },
          toolContext: {
            metadata: { cache: { ttl: 7200 } },
            input: { key: 'value' },
            output: { result: 'data' },
          },
        },
      } as any;

      await plugin.willWriteCache(flowCtx);

      expect(mockCacheStore.setValue).toHaveBeenCalledWith(expect.any(String), { result: 'data' }, 7200);
    });
  });

  describe('isCacheable', () => {
    it('should return false when no toolPatterns configured', () => {
      const plugin = new CachePlugin({ type: 'memory' });
      expect(plugin.isCacheable('any-tool')).toBe(false);
    });

    it('should match exact tool names', () => {
      const plugin = new CachePlugin({
        type: 'memory',
        toolPatterns: ['local:ping', 'api:get-users'],
      });

      expect(plugin.isCacheable('local:ping')).toBe(true);
      expect(plugin.isCacheable('api:get-users')).toBe(true);
      expect(plugin.isCacheable('local:echo')).toBe(false);
      expect(plugin.isCacheable('other:tool')).toBe(false);
    });

    it('should match namespace wildcard patterns', () => {
      const plugin = new CachePlugin({
        type: 'memory',
        toolPatterns: ['mintlify:*'],
      });

      expect(plugin.isCacheable('mintlify:SearchMintlify')).toBe(true);
      expect(plugin.isCacheable('mintlify:GetDocs')).toBe(true);
      expect(plugin.isCacheable('mintlify:nested:tool')).toBe(true);
      expect(plugin.isCacheable('other:tool')).toBe(false);
    });

    it('should match prefix wildcard patterns', () => {
      const plugin = new CachePlugin({
        type: 'memory',
        toolPatterns: ['api:get-*'],
      });

      expect(plugin.isCacheable('api:get-users')).toBe(true);
      expect(plugin.isCacheable('api:get-orders')).toBe(true);
      expect(plugin.isCacheable('api:get-')).toBe(true);
      expect(plugin.isCacheable('api:set-users')).toBe(false);
      expect(plugin.isCacheable('api:delete-users')).toBe(false);
    });

    it('should match suffix wildcard patterns', () => {
      const plugin = new CachePlugin({
        type: 'memory',
        toolPatterns: ['*-readonly'],
      });

      expect(plugin.isCacheable('api-readonly')).toBe(true);
      expect(plugin.isCacheable('cache-readonly')).toBe(true);
      expect(plugin.isCacheable('api-writable')).toBe(false);
    });

    it('should match middle wildcard patterns', () => {
      const plugin = new CachePlugin({
        type: 'memory',
        toolPatterns: ['api:*:list'],
      });

      expect(plugin.isCacheable('api:users:list')).toBe(true);
      expect(plugin.isCacheable('api:orders:list')).toBe(true);
      expect(plugin.isCacheable('api:users:get')).toBe(false);
    });

    it('should match multiple patterns', () => {
      const plugin = new CachePlugin({
        type: 'memory',
        toolPatterns: ['mintlify:*', 'local:ping', 'api:get-*'],
      });

      expect(plugin.isCacheable('mintlify:Search')).toBe(true);
      expect(plugin.isCacheable('local:ping')).toBe(true);
      expect(plugin.isCacheable('api:get-users')).toBe(true);
      expect(plugin.isCacheable('local:echo')).toBe(false);
      expect(plugin.isCacheable('api:set-users')).toBe(false);
    });

    it('should escape special regex characters in patterns', () => {
      const plugin = new CachePlugin({
        type: 'memory',
        toolPatterns: ['api.v1:get-users', 'api[2]:*'],
      });

      // Exact match with dot (should be escaped)
      expect(plugin.isCacheable('api.v1:get-users')).toBe(true);
      expect(plugin.isCacheable('apiXv1:get-users')).toBe(false);

      // Pattern with brackets (should be escaped)
      expect(plugin.isCacheable('api[2]:list')).toBe(true);
      expect(plugin.isCacheable('api[2]:get')).toBe(true);
    });
  });
});
