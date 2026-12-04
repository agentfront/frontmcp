/**
 * What the d.ts of `transport.persistence` says: a top-level `redis` is threaded into transport persistence when the
 * config is parsed, unless `persistence` is `false` or has a `redis` of its own.
 */
import { frontMcpMetadataSchema } from '../front-mcp.metadata';

// The remote-app form is a valid `apps` entry without decorator metadata.
const apps = [{ name: 'remote-app', urlType: 'url', url: 'https://example.com' }] as never;
const info = { name: 'demo', version: '0.1.0' };

function persistenceOf(input: Record<string, unknown>): unknown {
  const parsed = frontMcpMetadataSchema.parse({ info, apps, ...input }) as { transport?: { persistence?: unknown } };
  return parsed.transport?.persistence;
}

describe('transport.persistence and the top-level redis', () => {
  it('takes the top-level redis when persistence is omitted', () => {
    expect(persistenceOf({ redis: { host: 'redis.internal' } })).toEqual({
      redis: expect.objectContaining({ host: 'redis.internal' }),
    });
  });

  it('adds it to a persistence object without a redis of its own', () => {
    expect(
      persistenceOf({ redis: { host: 'redis.internal' }, transport: { persistence: { defaultTtlMs: 5000 } } }),
    ).toEqual(
      expect.objectContaining({ defaultTtlMs: 5000, redis: expect.objectContaining({ host: 'redis.internal' }) }),
    );
  });

  it('keeps persistence: false', () => {
    expect(persistenceOf({ redis: { host: 'redis.internal' }, transport: { persistence: false } })).toBe(false);
  });
});
