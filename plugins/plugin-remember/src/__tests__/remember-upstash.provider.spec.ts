// file: plugins/plugin-remember/src/__tests__/remember-upstash.provider.spec.ts

import 'reflect-metadata';

import RememberUpstashProvider from '../providers/remember-upstash.provider';

// Mock @upstash/redis
const mockKvClient = {
  set: jest.fn(),
  get: jest.fn(),
  del: jest.fn(),
  exists: jest.fn(),
  keys: jest.fn(),
  scan: jest.fn(),
};

const mockCreateClient = jest.fn().mockReturnValue(mockKvClient);

jest.mock('@upstash/redis', () => ({ Redis: mockCreateClient }));

describe('RememberUpstashProvider', () => {
  const previousEnvironment = {
    url: process.env['UPSTASH_REDIS_REST_URL'],
    token: process.env['UPSTASH_REDIS_REST_TOKEN'],
  };

  beforeAll(() => {
    process.env['UPSTASH_REDIS_REST_URL'] = 'https://env.upstash.io';
    process.env['UPSTASH_REDIS_REST_TOKEN'] = 'env-token';
  });

  afterAll(() => {
    restoreEnvironment('UPSTASH_REDIS_REST_URL', previousEnvironment.url);
    restoreEnvironment('UPSTASH_REDIS_REST_TOKEN', previousEnvironment.token);
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('constructor', () => {
    it('should build its client from UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN on first use', async () => {
      const provider = new RememberUpstashProvider();
      expect(mockCreateClient).not.toHaveBeenCalled();

      await provider.exists('key');
      expect(mockCreateClient).toHaveBeenCalledWith({
        url: 'https://env.upstash.io',
        token: 'env-token',
        automaticDeserialization: false,
      });
    });

    it('should fail on first use when neither options nor the environment give a url and token', async () => {
      const url = process.env['UPSTASH_REDIS_REST_URL'];
      delete process.env['UPSTASH_REDIS_REST_URL'];
      try {
        const provider = new RememberUpstashProvider();
        await expect(provider.exists('key')).rejects.toThrow('UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN');
      } finally {
        process.env['UPSTASH_REDIS_REST_URL'] = url;
      }
    });

    it('should create provider with custom url and token', async () => {
      const provider = new RememberUpstashProvider({
        url: 'https://custom.upstash.io',
        token: 'custom-token',
      });
      await provider.exists('key');

      expect(mockCreateClient).toHaveBeenCalledWith({
        url: 'https://custom.upstash.io',
        token: 'custom-token',
        automaticDeserialization: false,
      });
    });

    it('should throw if only url is provided', () => {
      expect(() => {
        new RememberUpstashProvider({ url: 'https://custom.kv' });
      }).toThrow("Both 'url' and 'token' must be provided together");
    });

    it('should throw if only token is provided', () => {
      expect(() => {
        new RememberUpstashProvider({ token: 'custom-token' });
      }).toThrow("Both 'url' and 'token' must be provided together");
    });

    it('should use default key prefix', () => {
      const provider = new RememberUpstashProvider();
      expect(provider).toBeDefined();
    });

    it('should use custom key prefix', () => {
      const provider = new RememberUpstashProvider({
        keyPrefix: 'myapp:',
      });
      expect(provider).toBeDefined();
    });

    it('should use custom default TTL', () => {
      const provider = new RememberUpstashProvider({
        defaultTTL: 3600,
      });
      expect(provider).toBeDefined();
    });
  });

  describe('setValue', () => {
    let provider: RememberUpstashProvider;

    beforeEach(() => {
      provider = new RememberUpstashProvider();
    });

    it('should set string value without TTL', async () => {
      await provider.setValue('key', 'value');

      expect(mockKvClient.set).toHaveBeenCalledWith('remember:key', JSON.stringify('value'));
    });

    it('should set string value with TTL', async () => {
      await provider.setValue('key', 'value', 3600);

      expect(mockKvClient.set).toHaveBeenCalledWith('remember:key', JSON.stringify('value'), { ex: 3600 });
    });

    it('should serialize object values', async () => {
      await provider.setValue('key', { foo: 'bar' });

      expect(mockKvClient.set).toHaveBeenCalledWith('remember:key', JSON.stringify({ foo: 'bar' }));
    });

    it('should use default TTL when not provided', async () => {
      const providerWithTTL = new RememberUpstashProvider({ defaultTTL: 1800 });
      await providerWithTTL.setValue('key', 'value');

      expect(mockKvClient.set).toHaveBeenCalledWith('remember:key', JSON.stringify('value'), { ex: 1800 });
    });

    it('should use custom key prefix', async () => {
      const customProvider = new RememberUpstashProvider({ keyPrefix: 'custom:' });
      await customProvider.setValue('key', 'value');

      expect(mockKvClient.set).toHaveBeenCalledWith('custom:key', JSON.stringify('value'));
    });

    it('should not use TTL if 0', async () => {
      await provider.setValue('key', 'value', 0);

      expect(mockKvClient.set).toHaveBeenCalledWith('remember:key', JSON.stringify('value'));
    });

    it('should not use TTL if negative', async () => {
      await provider.setValue('key', 'value', -1);

      expect(mockKvClient.set).toHaveBeenCalledWith('remember:key', JSON.stringify('value'));
    });
  });

  describe('getValue', () => {
    let provider: RememberUpstashProvider;

    beforeEach(() => {
      provider = new RememberUpstashProvider();
    });

    it('should return undefined when key not found (null)', async () => {
      mockKvClient.get.mockResolvedValue(null);

      const result = await provider.getValue('key');

      expect(result).toBeUndefined();
      expect(mockKvClient.get).toHaveBeenCalledWith('remember:key');
    });

    it('should return undefined when key not found (undefined)', async () => {
      mockKvClient.get.mockResolvedValue(undefined);

      const result = await provider.getValue('key');

      expect(result).toBeUndefined();
    });

    it('should return default value when key not found', async () => {
      mockKvClient.get.mockResolvedValue(null);

      const result = await provider.getValue('key', 'default');

      expect(result).toBe('default');
    });

    it('should parse JSON string value', async () => {
      mockKvClient.get.mockResolvedValue(JSON.stringify({ foo: 'bar' }));

      const result = await provider.getValue('key');

      expect(result).toEqual({ foo: 'bar' });
    });

    it('should return raw string if JSON parse fails', async () => {
      mockKvClient.get.mockResolvedValue('plain-string');

      const result = await provider.getValue('key');

      expect(result).toBe('plain-string');
    });

    it('should use custom key prefix', async () => {
      const customProvider = new RememberUpstashProvider({ keyPrefix: 'custom:' });
      mockKvClient.get.mockResolvedValue(null);

      await customProvider.getValue('key');

      expect(mockKvClient.get).toHaveBeenCalledWith('custom:key');
    });
  });

  describe('delete', () => {
    let provider: RememberUpstashProvider;

    beforeEach(() => {
      provider = new RememberUpstashProvider();
    });

    it('should delete key', async () => {
      await provider.delete('key');

      expect(mockKvClient.del).toHaveBeenCalledWith('remember:key');
    });

    it('should use custom key prefix', async () => {
      const customProvider = new RememberUpstashProvider({ keyPrefix: 'custom:' });
      await customProvider.delete('key');

      expect(mockKvClient.del).toHaveBeenCalledWith('custom:key');
    });
  });

  describe('exists', () => {
    let provider: RememberUpstashProvider;

    beforeEach(() => {
      provider = new RememberUpstashProvider();
    });

    it('should return true when key exists', async () => {
      mockKvClient.exists.mockResolvedValue(1);

      const result = await provider.exists('key');

      expect(result).toBe(true);
      expect(mockKvClient.exists).toHaveBeenCalledWith('remember:key');
    });

    it('should return false when key does not exist', async () => {
      mockKvClient.exists.mockResolvedValue(0);

      const result = await provider.exists('key');

      expect(result).toBe(false);
    });

    it('should use custom key prefix', async () => {
      const customProvider = new RememberUpstashProvider({ keyPrefix: 'custom:' });
      mockKvClient.exists.mockResolvedValue(1);

      await customProvider.exists('key');

      expect(mockKvClient.exists).toHaveBeenCalledWith('custom:key');
    });
  });

  describe('keys', () => {
    let provider: RememberUpstashProvider;

    beforeEach(() => {
      provider = new RememberUpstashProvider();
    });

    it('should return keys using scan', async () => {
      mockKvClient.scan.mockResolvedValue([0, ['remember:key1', 'remember:key2']]);

      const result = await provider.keys();

      expect(result).toEqual(['key1', 'key2']);
      expect(mockKvClient.scan).toHaveBeenCalledWith(0, {
        match: 'remember:*',
        count: 100,
      });
    });

    it('should iterate cursor until 0', async () => {
      mockKvClient.scan.mockResolvedValueOnce([123, ['remember:key1']]).mockResolvedValueOnce([0, ['remember:key2']]);

      const result = await provider.keys();

      expect(result).toEqual(['key1', 'key2']);
      expect(mockKvClient.scan).toHaveBeenCalledTimes(2);
    });

    it('should use pattern in search', async () => {
      mockKvClient.scan.mockResolvedValue([0, ['remember:user:1', 'remember:user:2']]);

      const result = await provider.keys('user:*');

      expect(result).toEqual(['user:1', 'user:2']);
      expect(mockKvClient.scan).toHaveBeenCalledWith(0, {
        match: 'remember:user:*',
        count: 100,
      });
    });

    it('should fallback to keys command if scan fails', async () => {
      mockKvClient.scan.mockRejectedValue(new Error('scan not supported'));
      mockKvClient.keys.mockResolvedValue(['remember:key1', 'remember:key2']);

      const result = await provider.keys();

      expect(result).toEqual(['key1', 'key2']);
      expect(mockKvClient.keys).toHaveBeenCalledWith('remember:*');
    });

    it('rejects when both scan and keys fail, rather than answering that there are no keys', async () => {
      mockKvClient.scan.mockRejectedValue(new Error('scan not supported'));
      mockKvClient.keys.mockRejectedValue(new Error('keys not supported'));

      await expect(provider.keys()).rejects.toThrow('keys not supported');
    });

    it('should use custom key prefix', async () => {
      const customProvider = new RememberUpstashProvider({ keyPrefix: 'custom:' });
      mockKvClient.scan.mockResolvedValue([0, ['custom:key1']]);

      const result = await customProvider.keys();

      expect(result).toEqual(['key1']);
      expect(mockKvClient.scan).toHaveBeenCalledWith(0, {
        match: 'custom:*',
        count: 100,
      });
    });
  });

  describe('a failed command', () => {
    it('rejects with the reason', async () => {
      const unreadable = new Error('Unable to parse response body: <html>502 Bad Gateway</html>');
      mockKvClient.get.mockRejectedValueOnce(unreadable);

      const failure = await new RememberUpstashProvider().getValue('key').catch((error: unknown) => error);

      expect(String(failure)).toBe('Error: Unable to parse response body');
    });
  });

  describe('close', () => {
    it('should be a no-op', async () => {
      const provider = new RememberUpstashProvider();
      await provider.close();
      // No assertions needed - just verifying it doesn't throw
    });
  });

  describe('setIfAbsent', () => {
    it('sets the nx option and reports the key was created', async () => {
      mockKvClient.set.mockResolvedValue('OK');
      const provider = new RememberUpstashProvider();

      await expect(provider.setIfAbsent('marker', 'value')).resolves.toBe(true);
      expect(mockKvClient.set).toHaveBeenCalledWith('remember:marker', JSON.stringify('value'), { nx: true });
    });

    it('passes the TTL alongside nx', async () => {
      mockKvClient.set.mockResolvedValue('OK');
      const provider = new RememberUpstashProvider();

      await provider.setIfAbsent('marker', 'value', 60);

      expect(mockKvClient.set).toHaveBeenCalledWith('remember:marker', JSON.stringify('value'), { nx: true, ex: 60 });
    });

    it('reports false when the key already existed', async () => {
      mockKvClient.set.mockResolvedValue(null);
      const provider = new RememberUpstashProvider();

      await expect(provider.setIfAbsent('marker', 'value')).resolves.toBe(false);
    });
  });
});

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
