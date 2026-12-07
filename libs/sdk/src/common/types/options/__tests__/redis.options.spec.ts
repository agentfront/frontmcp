// common/types/options/__tests__/redis.options.spec.ts

import { frontMcpMetadataSchema, parseFrontMcpConfigLite } from '../../../metadata/front-mcp.metadata';
import {
  parseRedisUrl,
  pubsubOptionsSchema,
  redisOptionsSchema,
  type RedisOptions,
  type RedisOptionsInput,
} from '../redis';

// Helper to safely access redis properties (handles union type with Upstash)
function getRedisProperty<K extends string>(redis: RedisOptions | undefined, key: K): unknown {
  if (!redis) return undefined;
  return (redis as unknown as Record<string, unknown>)[key];
}

describe('redisOptionsSchema', () => {
  describe('required fields', () => {
    it('should require host', () => {
      const result = redisOptionsSchema.safeParse({});
      expect(result.success).toBe(false);
    });

    it('should accept valid host', () => {
      const result = redisOptionsSchema.safeParse({ host: 'localhost' });
      expect(result.success).toBe(true);
    });

    it('should reject empty host', () => {
      const result = redisOptionsSchema.safeParse({ host: '' });
      expect(result.success).toBe(false);
    });
  });

  describe('default values', () => {
    it('should apply default port of 6379', () => {
      const result = redisOptionsSchema.parse({ host: 'localhost' });
      expect(getRedisProperty(result, 'port')).toBe(6379);
    });

    it('should apply default db of 0', () => {
      const result = redisOptionsSchema.parse({ host: 'localhost' });
      expect(getRedisProperty(result, 'db')).toBe(0);
    });

    it('should apply default tls of false', () => {
      const result = redisOptionsSchema.parse({ host: 'localhost' });
      expect(getRedisProperty(result, 'tls')).toBe(false);
    });

    it('should apply default keyPrefix of mcp:', () => {
      const result = redisOptionsSchema.parse({ host: 'localhost' });
      expect(result.keyPrefix).toBe('mcp:');
    });

    it('should apply default defaultTtlMs of 3600000 (1 hour)', () => {
      const result = redisOptionsSchema.parse({ host: 'localhost' });
      expect(result.defaultTtlMs).toBe(3600000);
    });
  });

  describe('optional fields', () => {
    it('should accept custom port', () => {
      const result = redisOptionsSchema.parse({ host: 'localhost', port: 6380 });
      expect(getRedisProperty(result, 'port')).toBe(6380);
    });

    it('should accept password', () => {
      const result = redisOptionsSchema.parse({ host: 'localhost', password: 'secret' });
      expect(getRedisProperty(result, 'password')).toBe('secret');
    });

    it('should accept tls enabled', () => {
      const result = redisOptionsSchema.parse({ host: 'localhost', tls: true });
      expect(getRedisProperty(result, 'tls')).toBe(true);
    });

    it('should accept custom keyPrefix', () => {
      const result = redisOptionsSchema.parse({ host: 'localhost', keyPrefix: 'myapp:' });
      expect(result.keyPrefix).toBe('myapp:');
    });

    it('should accept custom defaultTtlMs', () => {
      const result = redisOptionsSchema.parse({ host: 'localhost', defaultTtlMs: 7200000 });
      expect(result.defaultTtlMs).toBe(7200000);
    });
  });

  describe('validation', () => {
    it('should reject negative port', () => {
      const result = redisOptionsSchema.safeParse({ host: 'localhost', port: -1 });
      expect(result.success).toBe(false);
    });

    it('should reject non-integer port', () => {
      const result = redisOptionsSchema.safeParse({ host: 'localhost', port: 6379.5 });
      expect(result.success).toBe(false);
    });

    it('should reject negative db', () => {
      const result = redisOptionsSchema.safeParse({ host: 'localhost', db: -1 });
      expect(result.success).toBe(false);
    });

    it('should reject negative defaultTtlMs', () => {
      const result = redisOptionsSchema.safeParse({ host: 'localhost', defaultTtlMs: -1 });
      expect(result.success).toBe(false);
    });

    it('should reject zero defaultTtlMs', () => {
      const result = redisOptionsSchema.safeParse({ host: 'localhost', defaultTtlMs: 0 });
      expect(result.success).toBe(false);
    });
  });

  describe('type inference', () => {
    it('should infer correct input type', () => {
      const input: RedisOptionsInput = { host: 'localhost' };
      expect(input.host).toBe('localhost');
      expect(input.port).toBeUndefined();
    });

    it('should infer correct output type', () => {
      const result: RedisOptions = redisOptionsSchema.parse({ host: 'localhost' });
      expect(getRedisProperty(result, 'host')).toBe('localhost');
      expect(getRedisProperty(result, 'port')).toBe(6379); // default applied
    });
  });

  describe('edge cases', () => {
    describe('port boundary values', () => {
      it('should accept port 1 (minimum valid)', () => {
        const result = redisOptionsSchema.safeParse({ host: 'localhost', port: 1 });
        expect(result.success).toBe(true);
      });

      it('should accept port 65535 (maximum valid)', () => {
        const result = redisOptionsSchema.safeParse({ host: 'localhost', port: 65535 });
        expect(result.success).toBe(true);
      });

      it('should reject port 65536 (exceeds max)', () => {
        const result = redisOptionsSchema.safeParse({ host: 'localhost', port: 65536 });
        expect(result.success).toBe(false);
      });

      it('should reject port 0 (reserved)', () => {
        const result = redisOptionsSchema.safeParse({ host: 'localhost', port: 0 });
        expect(result.success).toBe(false);
      });
    });

    describe('hostname formats', () => {
      it('should accept IPv4 addresses', () => {
        const result = redisOptionsSchema.safeParse({ host: '192.168.1.100' });
        expect(result.success).toBe(true);
      });

      it('should accept IPv6 addresses', () => {
        const result = redisOptionsSchema.safeParse({ host: '::1' });
        expect(result.success).toBe(true);
      });

      it('should accept hostnames with hyphens', () => {
        const result = redisOptionsSchema.safeParse({ host: 'redis-primary-01' });
        expect(result.success).toBe(true);
      });

      it('should accept fully qualified domain names', () => {
        const result = redisOptionsSchema.safeParse({ host: 'redis.cluster.example.com' });
        expect(result.success).toBe(true);
      });

      it('should reject whitespace-only host', () => {
        const result = redisOptionsSchema.safeParse({ host: '   ' });
        expect(result.success).toBe(false);
      });
    });

    describe('password edge cases', () => {
      it('should accept password with special characters', () => {
        const result = redisOptionsSchema.parse({ host: 'localhost', password: 'p@ss!w0rd#$%^&*()' });
        expect(getRedisProperty(result, 'password')).toBe('p@ss!w0rd#$%^&*()');
      });

      it('should accept empty string password', () => {
        const result = redisOptionsSchema.parse({ host: 'localhost', password: '' });
        expect(getRedisProperty(result, 'password')).toBe('');
      });

      it('should accept password with unicode characters', () => {
        const result = redisOptionsSchema.parse({ host: 'localhost', password: 'パスワード123' });
        expect(getRedisProperty(result, 'password')).toBe('パスワード123');
      });
    });

    describe('TTL edge cases', () => {
      it('should accept very large TTL values', () => {
        const result = redisOptionsSchema.safeParse({ host: 'localhost', defaultTtlMs: 86400000 * 365 });
        expect(result.success).toBe(true);
        expect(result.data?.defaultTtlMs).toBe(86400000 * 365);
      });

      it('should accept minimum valid TTL (1ms)', () => {
        const result = redisOptionsSchema.safeParse({ host: 'localhost', defaultTtlMs: 1 });
        expect(result.success).toBe(true);
      });
    });

    describe('keyPrefix edge cases', () => {
      it('should accept keyPrefix with special characters', () => {
        const result = redisOptionsSchema.parse({ host: 'localhost', keyPrefix: 'app:v2:session:' });
        expect(result.keyPrefix).toBe('app:v2:session:');
      });

      it('should accept very long keyPrefix', () => {
        const longPrefix = 'a'.repeat(100) + ':';
        const result = redisOptionsSchema.parse({ host: 'localhost', keyPrefix: longPrefix });
        expect(result.keyPrefix).toBe(longPrefix);
      });

      it('should accept empty keyPrefix', () => {
        const result = redisOptionsSchema.parse({ host: 'localhost', keyPrefix: '' });
        expect(result.keyPrefix).toBe('');
      });
    });

    describe('db edge cases', () => {
      it('should accept db 15 (common max)', () => {
        const result = redisOptionsSchema.safeParse({ host: 'localhost', db: 15 });
        expect(result.success).toBe(true);
      });

      it('should accept high db numbers', () => {
        const result = redisOptionsSchema.safeParse({ host: 'localhost', db: 100 });
        expect(result.success).toBe(true);
      });
    });
  });
});

describe('redis: { url } (#680)', () => {
  it('reads host, port, password and db from a redis:// URL', () => {
    const result = redisOptionsSchema.parse({ url: 'redis://:s3cret@cache.internal:6380/2' });
    expect(result).toEqual({
      provider: 'redis',
      host: 'cache.internal',
      port: 6380,
      password: 's3cret',
      db: 2,
      tls: false,
      keyPrefix: 'mcp:',
      defaultTtlMs: 3600000,
    });
  });

  it('turns TLS on for rediss:// and accepts the default ACL user', () => {
    const result = redisOptionsSchema.parse({ url: 'rediss://default:p%40ss@redis.example.com' });
    expect(result).toMatchObject({
      provider: 'redis',
      host: 'redis.example.com',
      port: 6379,
      password: 'p@ss',
      tls: true,
    });
  });

  it('defaults port and db and omits the password when the URL has none', () => {
    const result = redisOptionsSchema.parse({ url: 'redis://localhost' }) as Record<string, unknown>;
    expect(result).toMatchObject({ host: 'localhost', port: 6379, db: 0, tls: false });
    expect(result).not.toHaveProperty('password');
  });

  it('reads the database from ?db= when the path has none', () => {
    expect(redisOptionsSchema.parse({ url: 'redis://localhost:6379?db=4' })).toMatchObject({ db: 4 });
  });

  it('unwraps an IPv6 literal', () => {
    expect(redisOptionsSchema.parse({ url: 'redis://[::1]:6379' })).toMatchObject({ host: '::1' });
  });

  it('keeps keyPrefix and defaultTtlMs next to the url', () => {
    const result = redisOptionsSchema.parse({
      provider: 'redis',
      url: 'redis://localhost',
      keyPrefix: 'app:',
      defaultTtlMs: 1000,
    });
    expect(result).toMatchObject({ provider: 'redis', keyPrefix: 'app:', defaultTtlMs: 1000 });
  });

  it('still parses an upstash url as Upstash', () => {
    const result = redisOptionsSchema.parse({ provider: 'upstash', url: 'https://kv.upstash.io', token: 't' });
    expect(result).toMatchObject({ provider: 'upstash', url: 'https://kv.upstash.io', keyPrefix: 'mcp:' });
  });

  it.each([
    ['not a url', 'not a valid URL'],
    ['http://localhost:6379', 'redis:// or rediss://'],
    ['redis://alice:pw@localhost', 'ACL user "alice"'],
    ['redis://localhost/abc', 'database "abc"'],
    ['redis://localhost:0', 'port must be between 1 and 65535'],
    ['redis://:p%ZZ@localhost', 'password has a malformed percent-escape'],
    ['redis://:%E0%A4%A@localhost', 'password has a malformed percent-escape'],
    ['redis://us%ZZer:pw@localhost', 'username has a malformed percent-escape'],
  ])('rejects %p with a message that says why', (url, message) => {
    const result = redisOptionsSchema.safeParse({ url });
    expect(result.success).toBe(false);
    const issues = result.success ? [] : result.error.issues.map((issue) => issue.message).join('\n');
    expect(issues).toContain(message);
  });

  it('parses a url on pubsub and on the top-level @FrontMcp config', () => {
    expect(pubsubOptionsSchema.parse({ url: 'redis://localhost:7000' })).toMatchObject({
      host: 'localhost',
      port: 7000,
    });

    const config = frontMcpMetadataSchema.parse({
      info: { name: 'redis-url', version: '1.0.0' },
      apps: [],
      redis: { url: 'redis://:pw@redis.internal:6390/1' },
    }) as { redis?: unknown; transport?: { persistence?: { redis?: unknown } } };
    const expected = { provider: 'redis', host: 'redis.internal', port: 6390, password: 'pw', db: 1 };
    expect(config.redis).toMatchObject(expected);
    // Transport persistence auto-enables from the top-level block — with the parsed connection.
    expect(config.transport?.persistence?.redis).toMatchObject(expected);
  });
});

describe('parseRedisUrl', () => {
  it('returns the problem as a string', () => {
    expect(parseRedisUrl('redis://')).toEqual(expect.any(String));
    expect(parseRedisUrl('redis://h:1/0')).toEqual({ host: 'h', port: 1, db: 0, tls: false });
  });

  it('reports a malformed credential escape without echoing the credential', () => {
    const problem = parseRedisUrl('redis://:secret%ZZ@localhost');
    expect(problem).toEqual(expect.stringContaining('malformed percent-escape'));
    expect(problem).not.toEqual(expect.stringContaining('secret'));
  });
});

describe('redis url beside connection fields (#768)', () => {
  it('fills in a password the URL leaves out', () => {
    const parsed = redisOptionsSchema.parse({ url: 'redis://cache:6379', password: 'p' });
    expect(parsed).toMatchObject({ provider: 'redis', host: 'cache', port: 6379, password: 'p' });
  });

  it('fills in a port, db and tls the URL leaves out', () => {
    const parsed = redisOptionsSchema.parse({ url: 'redis://cache', port: 6390, db: 2, tls: true });
    expect(parsed).toMatchObject({ host: 'cache', port: 6390, db: 2, tls: true });
  });

  it('keeps the URL when a host beside it names the same server', () => {
    const parsed = redisOptionsSchema.parse({ url: 'redis://cache:6390', host: 'cache' });
    expect(parsed).toMatchObject({ host: 'cache', port: 6390 });
  });

  it.each([
    [{ url: 'redis://cache:6379', host: 'other' }, 'host'],
    [{ provider: 'redis', url: 'redis://cache:6379', host: 'other' }, 'host'],
    [{ url: 'redis://cache:6379', port: 6380 }, 'port'],
    [{ url: 'redis://:url-secret@cache', password: 'other' }, 'password'],
    [{ url: 'redis://cache/1', db: 2 }, 'db'],
    [{ url: 'rediss://cache', tls: false }, 'tls'],
  ])('rejects %j instead of dropping a field', (input, field) => {
    const result = redisOptionsSchema.safeParse(input);
    expect(result.success).toBe(false);
    const message = result.error?.issues[0]?.message ?? '';
    expect(message).toContain(`redis ${field} contradicts redis.url`);
    expect(message).not.toContain('url-secret');
  });

  it('reads the password a URL states in ?password=', () => {
    expect(redisOptionsSchema.parse({ url: 'redis://cache?password=p' })).toMatchObject({ password: 'p' });
    expect(redisOptionsSchema.parse({ url: 'redis://cache?password=p', password: 'p' })).toMatchObject({
      password: 'p',
    });
    expect(redisOptionsSchema.safeParse({ url: 'redis://cache?password=p', password: 'other' }).success).toBe(false);
  });

  it('applies the same rule to pubsub', () => {
    expect(pubsubOptionsSchema.parse({ url: 'redis://cache', password: 'p' })).toMatchObject({ password: 'p' });
    expect(pubsubOptionsSchema.safeParse({ url: 'redis://cache', host: 'other' }).success).toBe(false);
  });
});

describe('a redis with neither host nor url', () => {
  const messagesOf = (schema: typeof redisOptionsSchema | typeof pubsubOptionsSchema, input: unknown) => {
    const result = schema.safeParse(input);
    return result.success ? [] : result.error.issues.map((issue) => issue.message);
  };

  it.each([[{}], [{ port: 6380 }], [{ provider: 'redis' }], [{ host: undefined, url: undefined }]])(
    'is refused for %j with a message that names what is missing',
    (input) => {
      expect(messagesOf(redisOptionsSchema, input)).toEqual(['redis needs host or url']);
      expect(messagesOf(pubsubOptionsSchema, input)).toEqual(['redis needs host or url']);
    },
  );

  it('says so where the server and the CLI read redis', () => {
    const config = { info: { name: 'redis-missing', version: '1.0.0' }, apps: [], redis: { port: 6380 } };
    const result = frontMcpMetadataSchema.safeParse(config);
    const issues = JSON.stringify(result.error?.issues);

    expect(issues).toContain('redis needs host or url');
    expect(() => parseFrontMcpConfigLite(config as never)).toThrow('redis needs host or url');
  });

  it.each([
    [{ host: '' }],
    [{ provider: 'upstash', keyPrefix: 5 }],
    [{ provider: 'memcached' }],
    ['redis://localhost'],
  ])('keeps the message of another mistake, such as %j', (input) => {
    expect(messagesOf(redisOptionsSchema, input)).toEqual(['Invalid input']);
  });
});
