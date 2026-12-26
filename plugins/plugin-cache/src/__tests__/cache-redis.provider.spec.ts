/**
 * Tests for CacheRedisProvider
 */

import type { RedisCacheOptions, RedisCachePluginOptions } from '../cache.types';
import CacheRedisProvider from '../providers/cache-redis.provider';

// Mock ioredis
jest.mock('ioredis', () => {
  const mockClient = {
    set: jest.fn(),
    get: jest.fn(),
    del: jest.fn(),
    exists: jest.fn(),
    quit: jest.fn(),
    on: jest.fn(),
  };

  return jest.fn().mockImplementation(() => mockClient);
});

describe('CacheRedisProvider', () => {
  let provider: CacheRedisProvider;
  let mockClient: any;

  beforeEach(() => {
    jest.clearAllMocks();
    const Redis = require('ioredis');
    provider = new CacheRedisProvider({
      type: 'redis',
      config: { host: 'localhost', port: 6379 },
    });
    mockClient = Redis.mock.results[0].value;
  });

  afterEach(async () => {
    jest.clearAllMocks();
  });

  describe('constructor', () => {
    it('should create provider with redis config', () => {
      const Redis = require('ioredis');
      jest.clearAllMocks();

      new CacheRedisProvider({
        type: 'redis',
        config: { host: 'localhost', port: 6379 },
      });

      expect(Redis).toHaveBeenCalledWith(
        expect.objectContaining({
          host: 'localhost',
          port: 6379,
          lazyConnect: false,
          maxRetriesPerRequest: 3,
        }),
      );
    });

    it('waits two seconds for an answer, or as long as the config says', () => {
      const Redis = require('ioredis');
      jest.clearAllMocks();
      const documented: RedisCachePluginOptions[] = [
        { type: 'redis', config: { host: 'localhost', port: 6379 } },
        { type: 'redis', config: { host: 'localhost', port: 6379, commandTimeout: 500, maxRetriesPerRequest: 1 } },
      ];

      for (const options of documented) new CacheRedisProvider(options);

      expect(Redis.mock.calls).toEqual([
        [expect.objectContaining({ commandTimeout: 2_000, maxRetriesPerRequest: 3 })],
        [expect.objectContaining({ commandTimeout: 500, maxRetriesPerRequest: 1 })],
      ]);
    });

    it('should accept existing redis client', () => {
      const existingClient = {
        set: jest.fn(),
        get: jest.fn(),
        del: jest.fn(),
        exists: jest.fn(),
        quit: jest.fn(),
      };

      const p = new CacheRedisProvider({
        type: 'redis-client',
        client: existingClient as any,
      });

      expect(p).toBeDefined();
    });

    it('should throw for invalid type', () => {
      expect(() => {
        new CacheRedisProvider({
          type: 'invalid' as any,
        } as RedisCacheOptions);
      }).toThrow(
        expect.objectContaining({
          message: expect.stringContaining('Invalid cache provider type'),
        }),
      );
    });

    it('should set up event listeners', () => {
      expect(mockClient.on).toHaveBeenCalledWith('connect', expect.any(Function));
      expect(mockClient.on).toHaveBeenCalledWith('error', expect.any(Function));
    });

    it('tells the server log when the connection opens and when it fails', () => {
      const Redis = require('ioredis');
      const logger = { info: jest.fn(), error: jest.fn() };
      const written = [jest.spyOn(console, 'log'), jest.spyOn(console, 'error')];
      mockClient.on.mockClear();

      new CacheRedisProvider({ type: 'redis', config: { host: 'localhost', port: 6379 } }, logger);
      const listeners = Object.fromEntries(Redis.mock.results[1].value.on.mock.calls);
      const lost = new Error('connection lost');
      listeners.connect();
      listeners.error(lost);

      expect(logger.info.mock.calls).toEqual([['CachePlugin is connected to Redis']]);
      expect(logger.error.mock.calls).toEqual([['CachePlugin has a Redis connection error', lost]]);
      for (const spy of written) {
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
      }
    });

    it('tells of the tries to connect that fail once a minute at most', () => {
      const Redis = require('ioredis');
      const logger = { info: jest.fn(), error: jest.fn() };
      const built = Redis.mock.results.length;
      new CacheRedisProvider({ type: 'redis', config: { host: 'localhost', port: 6379 } }, logger);
      const listeners = Object.fromEntries(Redis.mock.results[built].value.on.mock.calls);
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);

      for (let tries = 0; tries < 5; tries++) listeners.error(new Error('refused'));
      listeners.connect();
      listeners.error(new Error('reset'));
      expect(logger.error).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(now + 60_000);
      listeners.error(new Error('refused'));
      expect(logger.error).toHaveBeenCalledTimes(2);
      clock.mockRestore();
    });
  });

  describe('setValue', () => {
    it('should set a string value JSON-encoded, without TTL', async () => {
      mockClient.set.mockResolvedValue('OK');

      await provider.setValue('key', 'value');

      expect(mockClient.set).toHaveBeenCalledWith('key', '"value"');
    });

    it('should set object value (JSON stringify)', async () => {
      mockClient.set.mockResolvedValue('OK');
      const obj = { foo: 'bar' };

      await provider.setValue('key', obj);

      expect(mockClient.set).toHaveBeenCalledWith('key', JSON.stringify(obj));
    });

    it('should set value with TTL', async () => {
      mockClient.set.mockResolvedValue('OK');

      await provider.setValue('key', 'value', 60);

      expect(mockClient.set).toHaveBeenCalledWith('key', '"value"', 'EX', 60);
    });

    it('should not set TTL for zero seconds', async () => {
      mockClient.set.mockResolvedValue('OK');

      await provider.setValue('key', 'value', 0);

      expect(mockClient.set).toHaveBeenCalledWith('key', '"value"');
    });

    it('should not set TTL for negative seconds', async () => {
      mockClient.set.mockResolvedValue('OK');

      await provider.setValue('key', 'value', -5);

      expect(mockClient.set).toHaveBeenCalledWith('key', '"value"');
    });
  });

  describe('getValue', () => {
    it('should return parsed JSON value', async () => {
      const obj = { foo: 'bar' };
      mockClient.get.mockResolvedValue(JSON.stringify(obj));

      const result = await provider.getValue('key');

      expect(result).toEqual(obj);
    });

    it('should return raw string if not valid JSON', async () => {
      mockClient.get.mockResolvedValue('plain-string');

      const result = await provider.getValue('key');

      expect(result).toBe('plain-string');
    });

    it('should return undefined for non-existent key', async () => {
      mockClient.get.mockResolvedValue(null);

      const result = await provider.getValue('nonexistent');

      expect(result).toBeUndefined();
    });

    it('should return default value for non-existent key', async () => {
      mockClient.get.mockResolvedValue(null);

      const result = await provider.getValue('nonexistent', 'default');

      expect(result).toBe('default');
    });
  });

  describe('delete', () => {
    it('should delete a key', async () => {
      mockClient.del.mockResolvedValue(1);

      await provider.delete('key');

      expect(mockClient.del).toHaveBeenCalledWith('key');
    });
  });

  describe('exists', () => {
    it('should return true when key exists', async () => {
      mockClient.exists.mockResolvedValue(1);

      const result = await provider.exists('key');

      expect(result).toBe(true);
    });

    it('should return false when key does not exist', async () => {
      mockClient.exists.mockResolvedValue(0);

      const result = await provider.exists('nonexistent');

      expect(result).toBe(false);
    });
  });

  describe('close', () => {
    it('should quit the Redis connection', async () => {
      mockClient.quit.mockResolvedValue('OK');

      await provider.close();

      expect(mockClient.quit).toHaveBeenCalled();
    });
  });

  describe('error handling', () => {
    it('should propagate errors from Redis set command', async () => {
      mockClient.set.mockRejectedValue(new Error('Redis connection lost'));
      await expect(provider.setValue('key', 'value')).rejects.toThrow('Redis connection lost');
    });

    it('should propagate errors from Redis get command', async () => {
      mockClient.get.mockRejectedValue(new Error('Redis timeout'));
      await expect(provider.getValue('key')).rejects.toThrow('Redis timeout');
    });

    it('should propagate errors from Redis del command', async () => {
      mockClient.del.mockRejectedValue(new Error('Redis unavailable'));
      await expect(provider.delete('key')).rejects.toThrow('Redis unavailable');
    });

    it('should propagate errors from Redis exists command', async () => {
      mockClient.exists.mockRejectedValue(new Error('Connection refused'));
      await expect(provider.exists('key')).rejects.toThrow('Connection refused');
    });

    it('should propagate errors from Redis quit command', async () => {
      mockClient.quit.mockRejectedValue(new Error('Shutdown failed'));
      await expect(provider.close()).rejects.toThrow('Shutdown failed');
    });
  });
});
