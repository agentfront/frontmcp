/**
 * The stores a scope opens for persistent questions. On Node.js, a Redis named only for persistent questions
 * (`elicitation.persistent.storage`) keeps the elicitation state too, and both close with the scope. So does a D1 or
 * Durable Object store on an edge runtime, where any other store fails startup with a reason, before either is opened.
 */

import 'reflect-metadata';

import { createTestD1Database } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import { App } from '../../common/decorators/app.decorator';
import { serverKeyPart } from '../../common/utils/server-keys.utils';
import { type PersistentQuestions } from '../../elicitation/questions/question-scope.helper';
import { InvalidQuestionStoreError } from '../../elicitation/questions/question.errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type TransportService } from '../../transport/transport.registry';

/** What the scope asked each store factory for. */
const mockStoreRequests: { elicitation: Array<Record<string, unknown>>; questions: Array<Record<string, unknown>> } = {
  elicitation: [],
  questions: [],
};

/** The storage each elicitation store the scope opened runs on, with its disconnects counted. */
const mockElicitationStorages: Array<{ disconnect: jest.Mock }> = [];

/** No Redis runs here: a Redis the scope names is stood in for by memory, once the request is recorded. */
const mockMemoryForRedis = (options: Record<string, unknown>) => {
  const storage = options['storage'] as { type?: string } | undefined;
  const isRedis = storage?.type === 'redis' || (options['redis'] !== undefined && !storage);
  return isRedis ? { ...options, redis: undefined, storage: { type: 'memory' }, isEdgeRuntime: false } : options;
};

jest.mock('../../elicitation/store/elicitation-store.factory', () => {
  const actual = jest.requireActual('../../elicitation/store/elicitation-store.factory');
  return {
    ...actual,
    createElicitationStore: jest.fn(async (options: Record<string, unknown>) => {
      mockStoreRequests.elicitation.push(options);
      const result = await actual.createElicitationStore(mockMemoryForRedis(options));
      if (result.storage) {
        const disconnect = result.storage.disconnect.bind(result.storage);
        result.storage.disconnect = jest.fn(disconnect);
        mockElicitationStorages.push(result.storage);
      }
      return result;
    }),
  };
});

jest.mock('../../elicitation/questions/question-store.factory', () => {
  const actual = jest.requireActual('../../elicitation/questions/question-store.factory');
  return {
    ...actual,
    createQuestionStore: jest.fn(async (options: Record<string, unknown>) => {
      mockStoreRequests.questions.push(options);
      return actual.createQuestionStore(mockMemoryForRedis(options));
    }),
  };
});

interface StartedScope {
  persistentQuestions?: PersistentQuestions;
  transportService?: TransportService;
  dispose(): Promise<void>;
}

const startedScopes: StartedScope[] = [];

/** `isEdgeRuntime()` is true while `EdgeRuntime` is a global. */
function withEdgeRuntime<T>(run: () => Promise<T>): Promise<T> {
  const globals = globalThis as Record<string, unknown>;
  const had = 'EdgeRuntime' in globals;
  const previous = globals['EdgeRuntime'];
  globals['EdgeRuntime'] = 'test';
  return run().finally(() => {
    if (had) globals['EdgeRuntime'] = previous;
    else delete globals['EdgeRuntime'];
  });
}

const QUESTIONS_REDIS = { type: 'redis', redis: { config: { host: 'redis.internal', port: 6379 } } } as const;

@App({ id: 'edge-questions', name: 'edge-questions' })
class EdgeQuestionsApp {}

describe('the stores of persistent questions', () => {
  afterEach(async () => {
    await Promise.all(startedScopes.splice(0).map((scope) => scope.dispose()));
    mockStoreRequests.elicitation.length = 0;
    mockStoreRequests.questions.length = 0;
    mockElicitationStorages.length = 0;
  });

  const withQuestionsRedis = () =>
    FrontMcpInstance.createForGraph({
      info: { name: 'edge-questions', version: '0.0.0' },
      apps: [EdgeQuestionsApp],
      elicitation: { enabled: true, persistent: { storage: QUESTIONS_REDIS } },
    });

  it('keeps the elicitation state in the Redis named for persistent questions', async () => {
    const instance = await withQuestionsRedis();
    const [scope] = instance.getScopes() as unknown as StartedScope[];
    startedScopes.push(scope);

    expect(mockStoreRequests.elicitation).toEqual([expect.objectContaining({ storage: QUESTIONS_REDIS })]);
    expect(mockStoreRequests.questions).toEqual([expect.objectContaining({ storage: QUESTIONS_REDIS })]);
    expect(scope.persistentQuestions).toBeDefined();
  });

  it("asks the scope's transport service whether a caller's session has ended", async () => {
    const instance = await withQuestionsRedis();
    const [scope] = instance.getScopes() as unknown as StartedScope[];
    startedScopes.push(scope);
    const check = async () => true;
    const sessionEndCheck = jest
      .spyOn(scope.transportService as TransportService, 'sessionEndCheck')
      .mockReturnValue(check);

    expect(scope.persistentQuestions?.sessionEndCheck?.('session-1')).toBe(check);
    expect(sessionEndCheck).toHaveBeenCalledWith('session-1');
  });

  it('closes the connection of the elicitation store it opened when the scope is disposed', async () => {
    const instance = await withQuestionsRedis();
    const [scope] = instance.getScopes() as unknown as StartedScope[];
    expect(mockElicitationStorages).toHaveLength(1);

    await scope.dispose();

    expect(mockElicitationStorages[0].disconnect).toHaveBeenCalledTimes(1);
  });

  describe('the prefix of the elicitation state', () => {
    @App({ id: 'second', name: 'second' })
    class SecondApp {}

    const redis = { host: 'redis.internal', port: 6379 };
    const prefixesOf = async (name: string, options: Record<string, unknown>) => {
      mockStoreRequests.elicitation.length = 0;
      const { elicitation, ...server } = options;
      const instance = await FrontMcpInstance.createForGraph({
        info: { name, version: '0.0.0' },
        apps: [EdgeQuestionsApp, SecondApp],
        elicitation: { enabled: true, ...(elicitation as object) },
        ...server,
      });
      startedScopes.push(...(instance.getScopes() as unknown as StartedScope[]));
      return mockStoreRequests.elicitation.map(({ keyPrefix }) => keyPrefix);
    };

    it.each([
      ['elicitation.redis', { elicitation: { redis } }],
      ['elicitation.redis with the default written out', { elicitation: { redis: { ...redis, keyPrefix: 'mcp:' } } }],
      ['the sqlite of the server', { sqlite: { path: ':memory:' } }],
      ['the Redis of persistent questions', { elicitation: { persistent: { storage: QUESTIONS_REDIS } } }],
    ])('names the server in %s', async (_store, options) => {
      expect(await prefixesOf('desk', options)).toEqual([`mcp:elicit:${serverKeyPart('desk')}:`]);
      expect(await prefixesOf('front-desk', options)).toEqual([`mcp:elicit:${serverKeyPart('front-desk')}:`]);
    });

    it('is the keyPrefix the host sets, as it stands', async () => {
      const elicitation = { redis: { ...redis, keyPrefix: '{desk}:elicit:' } };
      expect(await prefixesOf('desk', { elicitation })).toEqual(['{desk}:elicit:']);
    });

    it('is one for all endpoints of a server split by app', async () => {
      const prefixes = await prefixesOf('desk', { elicitation: { redis }, splitByApp: true });

      expect(prefixes).toHaveLength(2);
      expect(new Set(prefixes)).toEqual(new Set([`mcp:elicit:${serverKeyPart('desk')}:`]));
    });
  });

  describe('in a Cloudflare store', () => {
    const storage = { type: 'cloudflare-d1' as const, cloudflareD1: { database: createTestD1Database() } };
    const start = async (elicitation: Record<string, unknown> = {}) => {
      const instance = await FrontMcpInstance.createForGraph({
        info: { name: 'edge-questions', version: '0.0.0' },
        apps: [EdgeQuestionsApp],
        elicitation: { enabled: true, persistent: { storage }, ...elicitation },
      });
      startedScopes.push(...(instance.getScopes() as unknown as StartedScope[]));
    };

    it('keeps the elicitation state with the questions on an edge runtime', async () => {
      await withEdgeRuntime(() => start());

      const keyPrefix = expect.stringMatching(/^mcp:elicit:[0-9a-f]{16}:$/);
      expect(mockStoreRequests.elicitation).toEqual([
        expect.objectContaining({ storage, isEdgeRuntime: true, keyPrefix }),
      ]);
      expect(startedScopes[0].persistentQuestions?.type).toBe('cloudflare-d1');
    });

    it('leaves the elicitation state in the memory of the process on Node.js, where its answers arrive', async () => {
      await start();

      expect(mockStoreRequests.elicitation).toEqual([expect.objectContaining({ storage: undefined })]);
    });
  });

  it.each([
    ['redis', QUESTIONS_REDIS],
    ['memory', { type: 'memory' }],
  ] as const)(
    'refuses persistent questions on an edge runtime, with the reason, before opening a store (%s)',
    async (_type, storage) => {
      const starting = withEdgeRuntime(() =>
        FrontMcpInstance.createForGraph({
          info: { name: 'edge-questions', version: '0.0.0' },
          apps: [EdgeQuestionsApp],
          elicitation: { enabled: true, persistent: { storage } },
        }),
      );

      await expect(starting).rejects.toThrow(InvalidQuestionStoreError);
      await expect(starting).rejects.toThrow(/not available on an edge runtime.*'redis' needs a TCP connection/);
      expect(mockStoreRequests.elicitation).toEqual([]);
      expect(mockStoreRequests.questions).toEqual([]);
    },
  );
});
