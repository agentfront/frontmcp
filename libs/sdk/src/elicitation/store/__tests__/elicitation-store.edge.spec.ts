/** The elicitation store on an edge runtime: the memory of the isolate, or a store that the isolates share. */
import { randomUUID } from '@frontmcp/utils';

import {
  createTestD1Database,
  createTestDurableObjectNamespace,
} from '../../../__test-utils__/helpers/cloudflare-stores.helpers';
import { ElicitationNotSupportedError } from '../../../errors';
import { type PendingElicitFallback } from '../../elicitation.types';
import { createElicitationStore } from '../elicitation-store.factory';

const mockUpstashExists = jest.fn(async () => 0);
jest.mock('@upstash/redis', () => ({ Redis: jest.fn(() => ({ exists: mockUpstashExists })) }));

const fallbackIn = (sessionId: string): PendingElicitFallback => ({
  elicitId: 'elicit-1',
  sessionId,
  toolName: 'deploy',
  toolInput: {},
  elicitMessage: 'Deploy?',
  elicitSchema: { type: 'object' },
  createdAt: Date.now(),
  expiresAt: Date.now() + 60_000,
});

/** The id of a request that belongs to no session. */
const newRequestSessionId = () => `web:${randomUUID()}`;

const onEdge = (options: Parameters<typeof createElicitationStore>[0] = {}) =>
  createElicitationStore({ ...options, isEdgeRuntime: true });

describe('the elicitation store on an edge runtime', () => {
  const environment = { ...process.env };

  afterEach(() => {
    process.env = { ...environment };
  });

  it('is the memory of the isolate without a store, whatever the environment names', async () => {
    process.env['UPSTASH_REDIS_REST_URL'] = 'https://cache.example.com';
    process.env['UPSTASH_REDIS_REST_TOKEN'] = 'token';

    const { type } = await onEdge();

    expect(type).toBe('memory');
    expect(mockUpstashExists).not.toHaveBeenCalled();
  });

  it('keeps the question of a session in memory, and refuses one asked outside a session with the ways out', async () => {
    const { store } = await onEdge();

    await store.setPendingFallback(fallbackIn('session-1'));
    const refused = store.setPendingFallback(fallbackIn(newRequestSessionId()));

    await expect(store.getPendingFallback('elicit-1', 'session-1')).resolves.toMatchObject({ toolName: 'deploy' });
    await expect(refused).rejects.toBeInstanceOf(ElicitationNotSupportedError);
    await expect(refused).rejects.toThrow(/`sessions`.*elicitation\.redis.*'cloudflare-d1'/);
  });

  it.each([
    ['cloudflare-d1' as const, () => ({ cloudflareD1: { database: createTestD1Database() } })],
    [
      'cloudflare-durable-object' as const,
      () => ({ cloudflareDurableObject: { namespace: createTestDurableObjectNamespace() } }),
    ],
  ])('keeps a question asked outside a session in %s, where another isolate finds it', async (type, binding) => {
    const storage = { type, ...binding() };
    const sessionId = newRequestSessionId();
    const [asking, answering] = [await onEdge({ storage }), await onEdge({ storage })];

    await asking.store.setPendingFallback(fallbackIn(sessionId));

    expect([asking.type, answering.type]).toEqual([type, type]);
    await expect(answering.store.getPendingFallback('elicit-1', sessionId)).resolves.toMatchObject({
      toolName: 'deploy',
    });
  });

  it("takes the redis option's Upstash, which is reached over HTTPS", async () => {
    const redis = { provider: 'upstash' as const, url: 'https://cache.example.com', token: 'token' };

    const { type } = await onEdge({ redis });

    expect(type).toBe('upstash');
    await expect(createElicitationStore({ redis })).rejects.toBeInstanceOf(ElicitationNotSupportedError);
  });

  it('refuses Cloudflare KV, which could miss an answer or count it twice', async () => {
    const creating = onEdge({ storage: { type: 'cloudflare-kv' } });

    await expect(creating).rejects.toBeInstanceOf(ElicitationNotSupportedError);
    await expect(creating).rejects.toThrow(/KV.*'cloudflare-d1' or 'cloudflare-durable-object'/);
  });

  it('takes Cloudflare KV on Node.js from a caller that needs no pub/sub', async () => {
    const namespace = {
      get: jest.fn(),
      put: jest.fn(),
      delete: jest.fn(),
      list: async () => ({ keys: [], list_complete: true }),
    };
    const storage = { type: 'cloudflare-kv' as const, cloudflareKv: { namespace } } as never;

    await expect(createElicitationStore({ storage, requiresPubSub: false })).resolves.toMatchObject({
      encrypted: false,
    });
    await expect(createElicitationStore({ storage })).rejects.toThrow(/requires pub\/sub/);
  });
});
