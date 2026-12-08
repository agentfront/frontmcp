import { EmbeddingService } from 'vectoriadb';

import type { FrontMcpContext } from '@frontmcp/sdk';

import { RememberAccessor } from '../providers/remember-accessor.provider';
import RememberMemoryProvider from '../providers/remember-memory.provider';
import { compactVector, cosineSimilarity, embeddingText, localEmbedder } from '../providers/remember-semantic';
import RememberPlugin from '../remember.plugin';
import type { RememberEmbedder, RememberPluginOptions } from '../remember.types';
import { createRememberTools } from '../tools';

const VOCABULARY = ['coffee', 'espresso', 'tea', 'dog', 'cat', 'pet', 'flight', 'paris', 'travel'];

/** A remote-style embedder: one dimension per vocabulary word the text mentions. */
const wordEmbedder: RememberEmbedder & { calls: string[][] } = {
  calls: [],
  async embed(texts) {
    this.calls.push(texts);
    return texts.map((text) => VOCABULARY.map((word) => (text.toLowerCase().includes(word) ? 1 : 0)));
  },
};

const config = (overrides: Partial<RememberPluginOptions> = {}): RememberPluginOptions =>
  ({
    type: 'memory',
    keyPrefix: 'remember:',
    encryption: { enabled: true },
    skipLegacyPurge: true,
    semantic: { embedder: wordEmbedder },
    ...overrides,
  }) as RememberPluginOptions;

function caller(user: string, session: string): FrontMcpContext {
  return {
    sessionId: session,
    authInfo: { sessionId: session, clientId: user, extra: { sub: user } },
  } as unknown as FrontMcpContext;
}

describe('Remember semantic recall (#1636)', () => {
  let store: RememberMemoryProvider;

  beforeEach(() => {
    store = new RememberMemoryProvider();
    wordEmbedder.calls = [];
  });

  afterEach(async () => {
    await store.close();
  });

  it("returns the caller's closest values by meaning, best first", async () => {
    const alice = new RememberAccessor(store, caller('alice', 's-a'), config(), undefined, wordEmbedder);
    await alice.set('drink', 'Prefers espresso over tea', { scope: 'user' });
    await alice.set('animal', 'Has a dog and a cat', { scope: 'user' });
    await alice.set('trip', 'Flight to Paris in May', { scope: 'user' });

    const results = await alice.search('what coffee or espresso do I like', { scope: 'user' });

    expect(results.map((result) => result.key)).toEqual(['drink']);
    expect(results[0]).toMatchObject({ value: 'Prefers espresso over tea', scope: 'user' });
    expect(results[0].score).toBeGreaterThan(0.3);
  });

  it("never returns another user's or another session's values", async () => {
    const alice = new RememberAccessor(store, caller('alice', 's-a'), config(), undefined, wordEmbedder);
    const bob = new RememberAccessor(store, caller('bob', 's-b'), config(), undefined, wordEmbedder);
    const aliceElsewhere = new RememberAccessor(store, caller('alice', 's-c'), config(), undefined, wordEmbedder);
    await bob.set('drink', 'espresso', { scope: 'user' });
    await bob.set('note', 'espresso', { scope: 'session' });
    await alice.set('note', 'espresso', { scope: 'session' });

    await expect(alice.search('espresso', { scope: 'user' })).resolves.toEqual([]);
    await expect(aliceElsewhere.search('espresso')).resolves.toEqual([]);
    await expect(alice.search('espresso')).resolves.toMatchObject([{ key: 'note' }]);
  });

  it('honours limit and minScore, and embeds a chosen field of an object value', async () => {
    const options = config({ semantic: { embedder: wordEmbedder, field: 'summary', minScore: 0.1 } });
    const alice = new RememberAccessor(store, caller('alice', 's-a'), options, undefined, wordEmbedder);
    await alice.set('a', { summary: 'travel to Paris', id: 'dog' });
    await alice.set('b', { summary: 'flight travel', id: 'cat' });
    await alice.set('c', { summary: 'pet dog' });

    await expect(alice.search('travel', { limit: 1 })).resolves.toHaveLength(1);
    await expect(alice.search('cat')).resolves.toEqual([]);
    await expect(alice.search('dog', { minScore: 0.9 })).resolves.toEqual([]);
  });

  it('keeps the embedding out of what get() and getEntry() return, and re-embeds on update()', async () => {
    const alice = new RememberAccessor(store, caller('alice', 's-a'), config(), undefined, wordEmbedder);
    await alice.set('drink', 'tea');
    await alice.update('drink', 'espresso');

    expect(await alice.getEntry('drink')).not.toHaveProperty('embedding');
    await expect(alice.search('espresso')).resolves.toMatchObject([{ key: 'drink', value: 'espresso' }]);
  });

  it('refuses search() without the semantic option, and embeds nothing then', async () => {
    const plain = new RememberAccessor(store, caller('alice', 's-a'), config({ semantic: undefined }));
    await plain.set('drink', 'tea');

    await expect(plain.search('tea')).rejects.toThrow(/semantic/);
    expect(wordEmbedder.calls).toEqual([]);
  });

  it('adds search_memories to the memory tools only with semantic', () => {
    expect(createRememberTools('m_', false)).toHaveLength(4);
    expect(createRememberTools('m_', true)).toHaveLength(5);
    expect(RememberPlugin.dynamicTools({ tools: { enabled: true }, semantic: {} })).toHaveLength(5);
  });

  it('runs the local embedder through VectoriaDB, loading its model once', async () => {
    const pipelineFactory = jest.fn(async () => async (text: string) => ({
      data: Float32Array.from(VOCABULARY.map((word) => (text.includes(word) ? 1 : 0))),
    }));
    EmbeddingService.setTransformersModule({ pipeline: pipelineFactory });
    try {
      const embedder = localEmbedder('test-model');
      const [first] = await embedder.embed(['coffee']);
      const [second] = await embedder.embed(['coffee tea']);

      expect(pipelineFactory).toHaveBeenCalledTimes(1);
      expect(pipelineFactory).toHaveBeenCalledWith('feature-extraction', 'test-model', expect.anything());
      expect(cosineSimilarity(first, second)).toBeCloseTo(Math.SQRT1_2, 5);
    } finally {
      EmbeddingService.clearTransformersModule();
    }
  });

  it('stores a value without an embedding when the embedder fails, and search() skips it', async () => {
    const failing: RememberEmbedder = {
      embed: jest.fn(async (texts: string[]) => {
        if (texts[0] === 'tea') throw new Error('embedding API unavailable');
        return wordEmbedder.embed(texts);
      }),
    };
    const logger = { warn: jest.fn(), debug: jest.fn() };
    const options = config({ semantic: { embedder: failing } });
    const alice = new RememberAccessor(store, caller('alice', 's-a'), options, logger, failing);

    await expect(alice.set('drink', 'tea')).resolves.toMatchObject({ value: 'tea' });
    await expect(alice.update('drink', 'tea')).resolves.toBe(true);
    await alice.set('animal', 'dog');

    await expect(alice.get('drink')).resolves.toBe('tea');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('embedding API unavailable'));
    await expect(alice.search('dog tea', { minScore: 0 })).resolves.toMatchObject([{ key: 'animal' }]);
  });

  it('loads the local model again after a failed load, instead of keeping the failure', async () => {
    let attempts = 0;
    const pipelineFactory = jest.fn(async () => {
      if (++attempts === 1) throw new Error('model download failed');
      return async (text: string) => ({
        data: Float32Array.from(VOCABULARY.map((word) => (text.includes(word) ? 1 : 0))),
      });
    });
    EmbeddingService.setTransformersModule({ pipeline: pipelineFactory });
    try {
      const embedder = localEmbedder('retry-model');

      await expect(embedder.embed(['coffee'])).rejects.toThrow();
      await expect(embedder.embed(['coffee'])).resolves.toHaveLength(1);
      expect(pipelineFactory).toHaveBeenCalledTimes(2);
    } finally {
      EmbeddingService.clearTransformersModule();
    }
  });

  it('keeps the direction of a vector with tiny components, so an identical query still matches', async () => {
    expect(compactVector([1e-7, 0])).toEqual([1, 0]);
    expect(cosineSimilarity([1e-7, 0], compactVector([1e-7, 0]))).toBeCloseTo(1, 5);
    expect(compactVector([3, 4])).toEqual([0.6, 0.8]);
    expect(compactVector([0, 0])).toEqual([0, 0]);

    const tiny: RememberEmbedder = { embed: async (texts) => texts.map(() => [1e-7, 2e-7]) };
    const options = config({ semantic: { embedder: tiny } });
    const alice = new RememberAccessor(store, caller('alice', 's-a'), options, undefined, tiny);
    await alice.set('note', 'anything');

    await expect(alice.search('anything')).resolves.toMatchObject([{ key: 'note' }]);
  });

  it('turns a value into the text it embeds', () => {
    expect(embeddingText('plain', undefined)).toBe('plain');
    expect(embeddingText({ a: { b: 'deep' } }, 'a.b')).toBe('deep');
    expect(embeddingText({ a: 1 }, 'missing')).toBeUndefined();
    expect(embeddingText({ n: 1 }, undefined)).toBe('{"n":1}');
  });
});
