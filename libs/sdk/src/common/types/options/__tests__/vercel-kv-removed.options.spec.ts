/**
 * Vercel KV storage is removed in 2.0 (BC2-052): `redis: { provider: 'vercel-kv' }` fails validation with a message
 * naming the entry and `provider: 'upstash'`, and `@FrontMcp` stops with `InvalidDecoratorMetadataError`.
 */
import 'reflect-metadata';

import { InvalidDecoratorMetadataError } from '../../../../errors';
import { FrontMcp } from '../../../decorators/front-mcp.decorator';
import { isUpstashProvider, pubsubOptionsSchema, redisOptionsSchema } from '../redis';

const REMOVED = /redis\.provider 'vercel-kv' is removed \(BC2-052\).*provider: 'upstash'.*KV_REST_API_URL/;

function messagesOf(input: unknown): string[] {
  return redisOptionsSchema.safeParse(input).error?.issues.map((issue) => issue.message) ?? [];
}

describe("redis: { provider: 'vercel-kv' } (BC2-052)", () => {
  it.each([
    { provider: 'vercel-kv' },
    { provider: 'vercel-kv', url: 'https://kv.example.com', token: 't' },
    { provider: 'vercel-kv', host: 'cache.internal' },
  ])('refuses %j, naming the entry and the Upstash provider', (input) => {
    expect(messagesOf(input)).toEqual([expect.stringMatching(REMOVED)]);
  });

  it('refuses it in pubsub too', () => {
    const issues = pubsubOptionsSchema.safeParse({ provider: 'vercel-kv' }).error?.issues ?? [];
    expect(issues.map((issue) => issue.message)).toEqual([expect.stringMatching(/is removed \(BC2-052\)/)]);
  });

  it('names the path of a nested redis option, such as transport.persistence.redis', () => {
    const decorate = () =>
      FrontMcp({
        info: { name: 'kv', version: '1.0.0' },
        apps: [],
        serve: false,
        transport: { persistence: { redis: { provider: 'vercel-kv' } } } as never,
      })(class Server {});

    expect(decorate).toThrow(/invalid metadata for "transport\.persistence\.redis": .*is removed \(BC2-052\)/);
  });

  it('parses the Upstash provider that replaces it, with the same fields', () => {
    const parsed = redisOptionsSchema.parse({ provider: 'upstash', url: 'https://eu1.upstash.io', token: 't' });
    expect(parsed).toEqual({
      provider: 'upstash',
      url: 'https://eu1.upstash.io',
      token: 't',
      keyPrefix: 'mcp:',
      defaultTtlMs: 3600000,
    });
    expect(isUpstashProvider(parsed)).toBe(true);
  });

  it('stops @FrontMcp with InvalidDecoratorMetadataError naming redis.provider', () => {
    const decorate = () =>
      FrontMcp({
        info: { name: 'kv', version: '1.0.0' },
        apps: [],
        serve: false,
        redis: { provider: 'vercel-kv' } as never,
      })(class Server {});

    expect(decorate).toThrow(InvalidDecoratorMetadataError);
    expect(decorate).toThrow(/invalid metadata for "redis": .*is removed \(BC2-052\)/);
  });
});
