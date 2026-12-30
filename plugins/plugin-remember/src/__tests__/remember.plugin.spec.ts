// file: plugins/plugin-remember/src/__tests__/remember.plugin.spec.ts

import 'reflect-metadata';

import { serverKeyPart } from '@frontmcp/sdk';

import RememberMemoryProvider from '../providers/remember-memory.provider';
import RememberRedisProvider from '../providers/remember-redis.provider';
import RememberUpstashProvider from '../providers/remember-upstash.provider';
import { RememberConfigurationError } from '../remember.errors';
import RememberPlugin from '../remember.plugin';
import { RememberAccessorToken, RememberConfigToken, RememberStoreToken } from '../remember.symbols';
import { type RememberServerOptions } from '../remember.types';

// Mock ioredis
jest.mock('ioredis', () => {
  return jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    exists: jest.fn(),
    quit: jest.fn(),
    keys: jest.fn().mockResolvedValue([]),
  }));
});

// Mock @upstash/redis
jest.mock('@upstash/redis', () => ({
  Redis: jest.fn().mockReturnValue({
    set: jest.fn(),
    get: jest.fn(),
    del: jest.fn(),
    exists: jest.fn(),
    keys: jest.fn().mockResolvedValue([]),
  }),
}));

// Helper types
type ValueProvider = { name: string; provide: symbol; useValue: unknown };
type FactoryProvider = {
  name: string;
  provide: symbol;
  inject?: () => unknown[];
  useFactory: (...args: unknown[]) => unknown;
};

describe('RememberPlugin', () => {
  describe('defaultOptions', () => {
    it('should have memory as default type', () => {
      expect(RememberPlugin.defaultOptions.type).toBe('memory');
    });

    it('should have remember: as default key prefix', () => {
      expect(RememberPlugin.defaultOptions.keyPrefix).toBe('remember:');
    });

    it('should have encryption enabled by default', () => {
      expect(RememberPlugin.defaultOptions.encryption?.enabled).toBe(true);
    });
  });

  describe('constructor', () => {
    it('should use default options when none provided', () => {
      const plugin = new RememberPlugin();
      expect(plugin.options.type).toBe('memory');
      expect(plugin.options.keyPrefix).toBe('remember:');
    });

    it('should merge provided options with defaults', () => {
      const plugin = new RememberPlugin({
        type: 'memory',
        keyPrefix: 'custom:',
        defaultTTL: 3600,
      });
      expect(plugin.options.type).toBe('memory');
      expect(plugin.options.keyPrefix).toBe('custom:');
      expect(plugin.options.defaultTTL).toBe(3600);
    });
  });

  describe('dynamicProviders', () => {
    it.each([-60, 1.5, Number.NaN])('refuses a defaultTTL of %p seconds at startup', (defaultTTL) => {
      expect(() => RememberPlugin.dynamicProviders({ type: 'memory', defaultTTL })).toThrow(RememberConfigurationError);
    });

    it.each(['', '   '])('refuses an empty encryption.customKey (%p) at startup', (customKey) => {
      const options = { type: 'memory' as const, encryption: { customKey } };

      expect(() => RememberPlugin.dynamicProviders(options)).toThrow(RememberConfigurationError);
      expect(() => new RememberPlugin(options)).toThrow(RememberConfigurationError);
    });

    it('accepts a whole number of seconds for defaultTTL', () => {
      expect(() => RememberPlugin.dynamicProviders({ type: 'memory', defaultTTL: 3600 })).not.toThrow();
    });

    it('treats a defaultTTL of 0 as no default expiry', async () => {
      const storeProvider = RememberPlugin.dynamicProviders({ type: 'memory', defaultTTL: 0 }).find(
        (provider) => provider.name === 'remember:store:memory',
      ) as { useFactory: () => RememberMemoryProvider };
      const store = storeProvider.useFactory();

      await expect(store.setValue('key', 'value')).resolves.toBeUndefined();
      await expect(store.getValue('key')).resolves.toBe('value');
      await store.close();
    });

    describe('type: memory', () => {
      it('should create memory provider', () => {
        const providers = RememberPlugin.dynamicProviders({ type: 'memory' });
        const storeProvider = providers.find((p) => p.name === 'remember:store:memory') as FactoryProvider;

        expect(storeProvider).toBeDefined();
        expect(storeProvider.provide).toBe(RememberStoreToken);
        expect(storeProvider.useFactory()).toBeInstanceOf(RememberMemoryProvider);
      });

      it('should build a new memory store for every server that installs it', () => {
        const providers = RememberPlugin.dynamicProviders({ type: 'memory' });
        const storeProvider = providers.find((p) => p.name === 'remember:store:memory') as FactoryProvider;

        expect(storeProvider.useFactory()).not.toBe(storeProvider.useFactory());
      });

      it('should use memory as default type', () => {
        const providers = RememberPlugin.dynamicProviders({});
        const storeProvider = providers.find((p) => p.name === 'remember:store:memory');
        expect(storeProvider).toBeDefined();
      });

      it('should expire values stored without a ttl after defaultTTL (#717)', async () => {
        const providers = RememberPlugin.dynamicProviders({ type: 'memory', defaultTTL: 60 });
        const storeProvider = providers.find((p) => p.name === 'remember:store:memory') as FactoryProvider;
        const store = storeProvider.useFactory() as RememberMemoryProvider;

        await store.setValue('key', 'value');
        jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);

        await expect(store.getValue('key')).resolves.toBeUndefined();
        jest.restoreAllMocks();
        await store.close();
      });
    });

    describe('type: redis', () => {
      it('should create redis provider with config', () => {
        const providers = RememberPlugin.dynamicProviders({
          type: 'redis',
          config: {
            host: 'localhost',
            port: 6379,
            password: 'secret',
          },
        });
        const storeProvider = providers.find((p) => p.name === 'remember:store:redis') as FactoryProvider;

        expect(storeProvider).toBeDefined();
        expect(storeProvider.provide).toBe(RememberStoreToken);
        expect(storeProvider.useFactory()).toBeInstanceOf(RememberRedisProvider);
      });

      it('refuses a missing config, which would keep memories in memory', () => {
        expect(() => RememberPlugin.dynamicProviders({ type: 'redis' } as never)).toThrow(RememberConfigurationError);
        expect(() => RememberPlugin.init({ type: 'redis' } as never)).toThrow(/type: 'redis' needs config/);
      });
    });

    describe('type: redis-client', () => {
      it('should create redis provider with existing client', () => {
        const mockClient = {
          get: jest.fn(),
          set: jest.fn(),
          del: jest.fn(),
          exists: jest.fn(),
          keys: jest.fn(),
          on: jest.fn(),
        };

        const providers = RememberPlugin.dynamicProviders({
          type: 'redis-client',
          client: mockClient as any,
        });
        const storeProvider = providers.find((p) => p.name === 'remember:store:redis-client') as ValueProvider;

        expect(storeProvider).toBeDefined();
        expect(storeProvider.useValue).toBeInstanceOf(RememberRedisProvider);
      });

      it('refuses a missing client, which would keep memories in memory', () => {
        expect(() => RememberPlugin.dynamicProviders({ type: 'redis-client' } as never)).toThrow(
          RememberConfigurationError,
        );
        expect(() => RememberPlugin.init({ type: 'redis-client' } as never)).toThrow(
          /type: 'redis-client' needs client/,
        );
      });
    });

    describe('type: upstash', () => {
      it('should create upstash provider', () => {
        const providers = RememberPlugin.dynamicProviders({
          type: 'upstash',
          url: 'https://kv.upstash.io',
          token: 'secret-token',
        });
        const storeProvider = providers.find((p) => p.name === 'remember:store:upstash') as ValueProvider;

        expect(storeProvider).toBeDefined();
        expect(storeProvider.provide).toBe(RememberStoreToken);
        expect(storeProvider.useValue).toBeInstanceOf(RememberUpstashProvider);
      });

      it('should create upstash provider with default settings', () => {
        const providers = RememberPlugin.dynamicProviders({ type: 'upstash' });
        const storeProvider = providers.find((p) => p.name === 'remember:store:upstash');
        expect(storeProvider).toBeDefined();
      });

      it("refuses type 'vercel-kv', naming BC2-052 and type: 'upstash'", () => {
        const options = { type: 'vercel-kv' } as never;

        expect(() => RememberPlugin.dynamicProviders(options)).toThrow(RememberConfigurationError);
        expect(() => new RememberPlugin(options)).toThrow(/type 'vercel-kv' is removed \(BC2-052\).*type: 'upstash'/);
      });
    });

    describe('type: global-store', () => {
      it('should create provider with inject and useFactory', () => {
        const providers = RememberPlugin.dynamicProviders({ type: 'global-store' });
        const storeProvider = providers.find((p) => p.name === 'remember:store:global') as FactoryProvider;

        expect(storeProvider).toBeDefined();
        expect(storeProvider.provide).toBe(RememberStoreToken);
        expect(typeof storeProvider.inject).toBe('function');
        expect(typeof storeProvider.useFactory).toBe('function');
      });

      it('should create Upstash provider when global config is upstash', () => {
        const providers = RememberPlugin.dynamicProviders({
          type: 'global-store',
          keyPrefix: 'test:',
          defaultTTL: 1800,
        });
        const storeProvider = providers.find((p) => p.name === 'remember:store:global') as FactoryProvider;

        const mockConfig = {
          redis: {
            provider: 'upstash',
            url: 'https://kv.upstash.io',
            token: 'secret-token',
          },
        };

        const result = storeProvider.useFactory(mockConfig);
        expect(result).toBeInstanceOf(RememberUpstashProvider);
      });

      it('should create Redis provider when global config is redis', () => {
        const providers = RememberPlugin.dynamicProviders({ type: 'global-store' });
        const storeProvider = providers.find((p) => p.name === 'remember:store:global') as FactoryProvider;

        const mockConfig = {
          redis: {
            provider: 'redis',
            host: 'redis.example.com',
            port: 6380,
            password: 'secret',
            db: 2,
          },
        };

        const result = storeProvider.useFactory(mockConfig);
        expect(result).toBeInstanceOf(RememberRedisProvider);
      });

      it('should expire values stored without a ttl after defaultTTL on the Redis store (#717)', async () => {
        const providers = RememberPlugin.dynamicProviders({ type: 'global-store', defaultTTL: 900 });
        const storeProvider = providers.find((p) => p.name === 'remember:store:global') as FactoryProvider;
        const store = storeProvider.useFactory({
          redis: { provider: 'redis', host: 'redis.example.com', port: 6379 },
        }) as RememberRedisProvider;
        const redisConstructor = jest.requireMock<jest.Mock>('ioredis');
        const redisClient = redisConstructor.mock.results[redisConstructor.mock.results.length - 1].value as {
          set: jest.Mock;
        };

        await store.setValue('key', 'value');

        expect(redisClient.set).toHaveBeenCalledWith('remember:key', JSON.stringify('value'), 'EX', 900);
      });

      it('should throw when redis config is missing', () => {
        const providers = RememberPlugin.dynamicProviders({ type: 'global-store' });
        const storeProvider = providers.find((p) => p.name === 'remember:store:global') as FactoryProvider;

        expect(() => storeProvider.useFactory({})).toThrow('requires global "redis" configuration');
      });
    });

    describe('config provider', () => {
      it.each([
        ['one that names the server', undefined, `remember:${serverKeyPart('desk')}:`, 'remember:'],
        ['the chosen one alone', 'notes:', 'notes:', undefined],
      ])('provides the key prefix: %s', (_label, chosen, keyPrefix, earlierKeyPrefix) => {
        const providers = RememberPlugin.dynamicProviders({ type: 'memory', keyPrefix: chosen });
        const configProvider = providers.find((p) => p.name === 'remember:config') as FactoryProvider;
        const config = configProvider.useFactory({ metadata: { info: { name: 'desk' } } }) as RememberServerOptions;

        expect(configProvider.provide).toBe(RememberConfigToken);
        expect(config).toMatchObject({ type: 'memory', keyPrefix });
        expect(config.earlierKeyPrefix).toBe(earlierKeyPrefix);
      });
    });

    describe('accessor provider', () => {
      it('should always include accessor provider', () => {
        const providers = RememberPlugin.dynamicProviders({ type: 'memory' });
        const accessorProvider = providers.find((p) => p.name === 'remember:accessor') as FactoryProvider;

        expect(accessorProvider).toBeDefined();
        expect(accessorProvider.provide).toBe(RememberAccessorToken);
        expect(typeof accessorProvider.inject).toBe('function');
        expect(typeof accessorProvider.useFactory).toBe('function');
      });
    });
  });
});
