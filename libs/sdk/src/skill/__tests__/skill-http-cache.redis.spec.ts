/**
 * The Redis-backed skills HTTP cache on a single node, a cluster, and the app's own client (#1503):
 * keys are found with SCAN (on every master of a cluster), never KEYS.
 */
import { type ScopeEntry } from '../../common';
import { createSkillHttpCache } from '../cache/skill-http-cache.factory';
import { getSkillHttpCache } from '../cache/skill-http-cache.holder';

const mockOwnClient = {
  connect: jest.fn(async () => undefined),
  quit: jest.fn(async () => 'OK'),
  get: jest.fn(async () => null),
  on: jest.fn(),
};
jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn(() => mockOwnClient),
  Redis: jest.fn(() => mockOwnClient),
}));

function master(keys: string[]) {
  return { scan: jest.fn().mockResolvedValue(['0', keys]) };
}

function appCluster(masters: ReturnType<typeof master>[]) {
  return {
    status: 'ready',
    isCluster: true,
    call: jest.fn(),
    sendCommand: jest.fn(),
    duplicate: jest.fn(),
    nodes: jest.fn(() => masters),
    ping: jest.fn().mockResolvedValue('PONG'),
    connect: jest.fn(),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn(),
    setex: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
    keys: jest.fn(),
    scan: jest.fn(),
    quit: jest.fn(),
    on: jest.fn(),
  };
}

describe('createSkillHttpCache on Redis', () => {
  it("uses the app's own cluster without connecting it, and scans every master to invalidate", async () => {
    const client = appCluster([master(['skills:llm.txt', 'skills:list:a']), master(['skills:skill:x'])]);
    const { cache, type } = await createSkillHttpCache({
      redis: { provider: 'redis', client },
      keyPrefix: 'skills:',
    });

    expect(type).toBe('redis');
    expect(client.connect).not.toHaveBeenCalled();

    await cache.invalidateAll();

    expect(client.keys).not.toHaveBeenCalled();
    // One DEL per key: the keys span hash slots
    expect(client.del.mock.calls).toEqual([['skills:llm.txt'], ['skills:list:a'], ['skills:skill:x']]);

    await cache.dispose();
    expect(client.quit).not.toHaveBeenCalled();
  });

  it('scans list keys when one skill is invalidated', async () => {
    const client = appCluster([master(['skills:list:a']), master(['skills:list:b'])]);
    const { cache } = await createSkillHttpCache({ redis: { provider: 'redis', client }, keyPrefix: 'skills:' });

    await cache.invalidateSkill('x');

    const deleted = client.del.mock.calls.map(([key]) => key).sort();
    expect(deleted).toEqual([
      'skills:list:a',
      'skills:list:b',
      'skills:llm.txt',
      'skills:llm_full.txt',
      'skills:skill:x',
    ]);
  });

  it('closes the connection it opened when the scope of the cache is disposed', async () => {
    const onDispose: Array<() => void | Promise<void>> = [];
    const scope = {
      metadata: { id: 'desk', skillsConfig: { cache: { enabled: true, redis: { provider: 'redis' } } } },
      logger: { warn: jest.fn(), verbose: jest.fn() },
      onDispose: (callback: () => void | Promise<void>) => onDispose.push(callback),
    } as unknown as ScopeEntry;

    const cache = await getSkillHttpCache(scope);
    expect(cache?.type).toBe('redis');
    expect(mockOwnClient.connect).toHaveBeenCalledTimes(1);
    expect(mockOwnClient.quit).not.toHaveBeenCalled();

    for (const callback of onDispose) await callback();
    expect(mockOwnClient.quit).toHaveBeenCalledTimes(1);
  });
});
