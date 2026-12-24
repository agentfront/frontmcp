import type { ScopeEntry } from '../../common';
import { skillsConfigCacheOptionsSchema } from '../../common/types/options/skills-http/schema';
import { createSkillHttpCache } from '../cache/skill-http-cache.factory';
import { disposeAllCaches, getSkillHttpCache } from '../cache/skill-http-cache.holder';

const mockStoredValues = new Map<string, string>();

function mockKvClient(config: { automaticDeserialization?: boolean }) {
  const readStoredValue = (raw: string): unknown => (config.automaticDeserialization === false ? raw : JSON.parse(raw));
  return {
    get: jest.fn(async (key: string) => {
      const raw = mockStoredValues.get(key);
      return raw === undefined ? null : readStoredValue(raw);
    }),
    setex: jest.fn(async (key: string, _seconds: number, value: string) => {
      mockStoredValues.set(key, value);
      return 'OK';
    }),
    del: jest.fn(async () => 0),
    keys: jest.fn(async () => []),
  };
}

const mockCreateClient = jest.fn(mockKvClient);

jest.mock('@upstash/redis', () => ({ Redis: mockCreateClient }));

describe('createSkillHttpCache with the upstash provider', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    mockStoredValues.clear();
    mockCreateClient.mockClear();
    process.env['UPSTASH_REDIS_REST_URL'] = 'https://kv.example.com';
    process.env['UPSTASH_REDIS_REST_TOKEN'] = 'token';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('creates the client without automatic JSON deserialization (#716)', async () => {
    const { type } = await createSkillHttpCache({ redis: { provider: 'upstash' } });

    expect(type).toBe('redis');
    expect(mockCreateClient).toHaveBeenCalledWith({
      url: 'https://kv.example.com',
      token: 'token',
      automaticDeserialization: false,
    });
  });

  it('connects to the url and token passed in the options before the environment (#711)', async () => {
    await createSkillHttpCache({
      redis: { provider: 'upstash', url: 'https://options-kv.example.com', token: 'options-token' },
    });

    expect(mockCreateClient).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://options-kv.example.com', token: 'options-token' }),
    );
  });

  it('reads cached entries back from the stored JSON strings', async () => {
    const { cache } = await createSkillHttpCache({ redis: { provider: 'upstash' } });

    await cache.setLlmTxt('# Skills');
    await cache.setSkill('skill-1', { name: 'skill-1' });

    await expect(cache.getLlmTxt()).resolves.toBe('# Skills');
    await expect(cache.getSkill('skill-1')).resolves.toEqual({ name: 'skill-1' });
  });

  it('falls back to the memory cache when the Upstash environment variables are missing', async () => {
    delete process.env['UPSTASH_REDIS_REST_URL'];

    const { type } = await createSkillHttpCache({ redis: { provider: 'upstash' } });

    expect(type).toBe('memory');
    expect(mockCreateClient).not.toHaveBeenCalled();
  });

  it("warns through the scope's logger when a scope's configured cache falls back to memory", async () => {
    delete process.env['UPSTASH_REDIS_REST_URL'];
    const warn = jest.fn();
    const scope = {
      metadata: {
        id: 'kv-fallback-scope',
        skillsConfig: { cache: { enabled: true, redis: { provider: 'upstash' } } },
      },
      logger: { warn, verbose: jest.fn() },
      onDispose: jest.fn(),
    } as unknown as ScopeEntry;

    try {
      await getSkillHttpCache(scope);
      expect(warn).toHaveBeenCalledWith('Failed to create Redis cache, falling back to memory', expect.any(Object));
    } finally {
      await disposeAllCaches();
    }
  });

  it.each(['vercel-kv', '@vercel/kv'])(
    "refuses the removed provider '%s' in skillsConfig.cache, naming BC2-052",
    (provider) => {
      const result = skillsConfigCacheOptionsSchema.safeParse({ enabled: true, redis: { provider } });

      expect(result.error?.issues[0]?.message).toMatch(/provider '.*' is removed \(BC2-052\).*provider: 'upstash'/);
    },
  );
});
