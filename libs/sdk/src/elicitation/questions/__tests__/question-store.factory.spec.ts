import 'reflect-metadata';

import * as os from 'node:os';
import * as path from 'node:path';

import * as utils from '@frontmcp/utils';
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from '@frontmcp/utils';

import {
  createTestD1Database,
  createTestDurableObjectNamespace,
} from '../../../__test-utils__/helpers/cloudflare-stores.helpers';
import { elicitationOptionsSchema } from '../../../common/types/options/elicitation';
import {
  DEFAULT_QUESTION_TTL_MS,
  openPersistentQuestions,
  parsePersistentQuestionsOptions,
  questionsServerStore,
} from '../question-scope.helper';
import { createQuestionStore, resolveQuestionStorage } from '../question-store.factory';
import { InvalidQuestionStoreError } from '../question.errors';
import { QuestionStore } from '../question.store';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual<typeof import('@frontmcp/utils')>('@frontmcp/utils');
  return { ...actual, getRuntimeContext: jest.fn(actual.getRuntimeContext) };
});

const logger = { info: jest.fn(), warn: jest.fn() } as never;

describe('resolveQuestionStorage', () => {
  const previousHome = process.env['FRONTMCP_HOME'];
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-home-'));
    process.env['FRONTMCP_HOME'] = path.join(home, 'nested');
  });

  afterEach(async () => {
    if (previousHome === undefined) delete process.env['FRONTMCP_HOME'];
    else process.env['FRONTMCP_HOME'] = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  it('takes the store the options name first', async () => {
    expect(
      await resolveQuestionStorage({
        storage: { type: 'memory' },
        redis: { host: 'redis.local' },
        sqlite: { path: '/x.sqlite' },
      }),
    ).toEqual({ type: 'memory' });
  });

  it("takes the server's redis next", async () => {
    expect(
      await resolveQuestionStorage({ redis: { host: 'redis.local', port: 6380 }, sqlite: { path: '/x' } }),
    ).toEqual({ type: 'redis', redis: { config: expect.objectContaining({ host: 'redis.local', port: 6380 }) } });
  });

  it("takes the server's sqlite file next", async () => {
    expect(await resolveQuestionStorage({ sqlite: { path: '/srv/state.sqlite' } })).toEqual({
      type: 'sqlite',
      sqlite: { path: '/srv/state.sqlite' },
    });
  });

  it('falls back to an owner-only questions.sqlite in FRONTMCP_HOME', async () => {
    const storage = await resolveQuestionStorage({});
    const file = path.join(home, 'nested', 'questions.sqlite');

    expect(storage).toEqual({ type: 'sqlite', sqlite: { path: file } });
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(path.join(home, 'nested'))).mode & 0o777).toBe(0o700);
    }
  });

  const posixOnly = process.platform === 'win32' ? it.skip : it;

  posixOnly('refuses a default file the group or others can read', async () => {
    await resolveQuestionStorage({});
    await chmod(path.join(home, 'nested', 'questions.sqlite'), 0o644);

    await expect(resolveQuestionStorage({})).rejects.toThrow(/others can read/);
  });

  posixOnly('refuses a default file that is a link', async () => {
    await mkdir(path.join(home, 'nested'), { recursive: true, mode: 0o700 });
    await writeFile(path.join(home, 'elsewhere.sqlite'), '', { mode: 0o600 });
    await symlink(path.join(home, 'elsewhere.sqlite'), path.join(home, 'nested', 'questions.sqlite'));

    await expect(resolveQuestionStorage({})).rejects.toThrow(/not a regular file/);
  });

  posixOnly('refuses a FRONTMCP_HOME another user could replace the file in', async () => {
    await mkdir(path.join(home, 'nested'), { recursive: true });
    await chmod(path.join(home, 'nested'), 0o777);

    await expect(resolveQuestionStorage({})).rejects.toThrow(InvalidQuestionStoreError);
    await expect(resolveQuestionStorage({})).rejects.toThrow(/the group or others can write to it/);
  });

  it.each([
    ['an edge runtime', { runtime: 'edge', deployment: 'standalone' }],
    ['a serverless deployment', { runtime: 'node', deployment: 'serverless' }],
  ])('has no default store on %s', async (_case, context) => {
    jest.mocked(utils.getRuntimeContext).mockReturnValueOnce(context as never);

    await expect(resolveQuestionStorage({})).rejects.toThrow(InvalidQuestionStoreError);
  });
});

describe('createQuestionStore', () => {
  const previousSecret = process.env['MCP_ELICITATION_SECRET'];

  afterEach(() => {
    if (previousSecret === undefined) delete process.env['MCP_ELICITATION_SECRET'];
    else process.env['MCP_ELICITATION_SECRET'] = previousSecret;
  });

  it('encrypts when the elicitation secret is set', async () => {
    process.env['MCP_ELICITATION_SECRET'] = 'a-secret-from-the-environment';
    const { store, encrypted } = await createQuestionStore({ storage: { type: 'memory' } });

    expect([encrypted, store.encrypted]).toEqual([true, true]);
    await store.close();
  });

  it('refuses encryption it cannot do', async () => {
    delete process.env['MCP_ELICITATION_SECRET'];
    delete process.env['MCP_SESSION_SECRET'];
    delete process.env['MCP_SERVER_SECRET'];

    await expect(createQuestionStore({ storage: { type: 'memory' }, encryption: { enabled: true } })).rejects.toThrow(
      InvalidQuestionStoreError,
    );
  });

  it('fails, rather than falling back, on a store it cannot open', async () => {
    await expect(createQuestionStore({ storage: { type: 'sqlite', sqlite: {} } as never })).rejects.toThrow(
      /elicitation\.persistent: the sqlite store cannot be opened/,
    );
  });
});

describe('openPersistentQuestions', () => {
  it('opens nothing while persistent questions are off', async () => {
    expect(await openPersistentQuestions({ persistent: undefined, logger })).toBeUndefined();
    expect(await openPersistentQuestions({ persistent: false, logger })).toBeUndefined();
  });

  it('opens the store with the TTL the options give, or a day', async () => {
    const custom = await openPersistentQuestions({
      persistent: { ttlMs: 3_600_000, storage: { type: 'memory' } },
      logger,
    });
    const fallback = await openPersistentQuestions({ persistent: { storage: { type: 'memory' } }, logger });

    expect([custom?.ttlMs, custom?.type, fallback?.ttlMs]).toEqual([3_600_000, 'memory', DEFAULT_QUESTION_TTL_MS]);
    expect([custom?.inboxLinks, fallback?.inboxLinks]).toEqual(['terminal', 'terminal']);
    await Promise.all([custom?.store.close(), fallback?.store.close()]);
  });

  it('refuses a store that ends with the isolate on an edge runtime, and names the ones that do not', async () => {
    const opening = openPersistentQuestions({
      persistent: { storage: { type: 'memory' } },
      onEdgeRuntime: true,
      logger,
    });

    await expect(opening).rejects.toThrow(InvalidQuestionStoreError);
    await expect(opening).rejects.toThrow(
      /not available on an edge runtime.*\{ type: 'cloudflare-d1' \} or \{ type: 'cloudflare-durable-object' \}/,
    );
  });

  it.each([
    ['cloudflare-d1', () => ({ cloudflareD1: { database: createTestD1Database() } })],
    [
      'cloudflare-durable-object',
      () => ({ cloudflareDurableObject: { namespace: createTestDurableObjectNamespace() } }),
    ],
  ])('shares the questions of two isolates in %s, where an answer is taken once', async (type, binding) => {
    const persistent = { storage: { type, ...binding() } };
    const open = () => openPersistentQuestions({ persistent, serverName: 'desk', onEdgeRuntime: true, logger });
    const [asking, answering] = [await open(), await open()];
    const question = { subject: 'principal:alice', key: 'deploy', message: 'Deploy?', ttlMs: 60_000 };
    const ask = (waiter: string) => asking?.store.ask({ ...question, requestedSchema: { type: 'object' }, waiter });

    const asked = await ask('first');
    const [listed] = (await answering?.store.list('principal:alice')) ?? [];
    await answering?.store.answer('principal:alice', listed.id, { status: 'accept', content: {} });
    const taken = await Promise.all([ask('second'), ask('third')]);

    expect([asking?.type, asked?.kind, listed.key]).toEqual([type, 'waiting', 'deploy']);
    expect(taken.map((outcome) => outcome?.kind).sort()).toEqual(['answered', 'waiting']);
    await Promise.all([asking?.store.close(), answering?.store.close()]);
  });

  it.each([
    ['cloudflare-d1', 'FRONTMCP_DB'],
    ['cloudflare-durable-object', 'FRONTMCP_STORE'],
  ])('fails the boot on %s without its binding, and names it', async (type, binding) => {
    const opening = openPersistentQuestions({ persistent: { storage: { type } }, onEdgeRuntime: true, logger });

    await expect(opening).rejects.toThrow(InvalidQuestionStoreError);
    await expect(opening).rejects.toThrow(new RegExp(`the ${type} store cannot be opened: .*"${binding}"`));
  });

  describe('in a SQLite file the server names, in production without a secret', () => {
    const environment = { ...process.env };
    const posixOnly = process.platform === 'win32' ? it.skip : it;
    let folder: string;
    const open = (encryption?: { secret: string }) => {
      const storage = { type: 'sqlite', sqlite: { path: path.join(folder, 'questions.sqlite'), encryption } };
      return openPersistentQuestions({ persistent: { storage }, logger });
    };

    beforeEach(async () => {
      folder = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-questions-'));
      process.env['NODE_ENV'] = 'production';
      for (const name of ['MCP_ELICITATION_SECRET', 'MCP_SESSION_SECRET', 'MCP_SERVER_SECRET'])
        delete process.env[name];
    });

    afterEach(async () => {
      process.env = { ...environment };
      jest.restoreAllMocks();
      await rm(folder, { recursive: true, force: true });
    });

    posixOnly('opens one that only its owner can read', async () => {
      const questions = await open();

      expect(questions?.type).toBe('sqlite');
      await questions?.store.close();
    });

    posixOnly('refuses and closes one that another user could replace', async () => {
      const close = jest.spyOn(QuestionStore.prototype, 'close');
      await chmod(folder, 0o777);

      await expect(open()).rejects.toThrow(/the sqlite store needs a secret in production/);
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('opens one that encrypts its values', async () => {
      await chmod(folder, 0o777);
      const questions = await open({ secret: 'a-secret-of-the-file-0123456789' });

      expect(questions?.type).toBe('sqlite');
      await questions?.store.close();
    });
  });

  describe('in a Cloudflare store without a secret', () => {
    const environment = { ...process.env };
    const open = () => {
      const storage = { type: 'cloudflare-d1', cloudflareD1: { database: createTestD1Database() } };
      return openPersistentQuestions({ persistent: { storage }, onEdgeRuntime: true, logger });
    };

    beforeEach(() => {
      jest.mocked((logger as { warn: jest.Mock }).warn).mockClear();
      for (const name of ['MCP_ELICITATION_SECRET', 'MCP_SESSION_SECRET', 'MCP_SERVER_SECRET'])
        delete process.env[name];
    });

    afterEach(() => {
      process.env = { ...environment };
    });

    it('fails the boot in production, and names the secret and the store', async () => {
      process.env['NODE_ENV'] = 'production';

      await expect(open()).rejects.toThrow(InvalidQuestionStoreError);
      await expect(open()).rejects.toThrow(/the cloudflare-d1 store needs a secret in production.*MCP_SESSION_SECRET/);
      process.env['MCP_SESSION_SECRET'] = 'a-secret-of-the-worker-0123456789abcdef';
      await expect(open()).resolves.toMatchObject({ store: { encrypted: true } });
    });

    it('opens in development, and warns', async () => {
      process.env['NODE_ENV'] = 'development';

      await expect(open()).resolves.toMatchObject({ store: { encrypted: false } });
      expect((logger as { warn: jest.Mock }).warn).toHaveBeenCalledWith(
        expect.stringMatching(/cloudflare-d1 store keeps .* unencrypted.*MCP_SESSION_SECRET/),
      );
    });
  });

  describe('in SQLite without a secret, in production', () => {
    const environment = { ...process.env };
    let directory: string;

    beforeEach(async () => {
      directory = await mkdtemp(path.join(os.tmpdir(), 'questions-secret-'));
      for (const name of ['MCP_ELICITATION_SECRET', 'MCP_SESSION_SECRET', 'MCP_SERVER_SECRET'])
        delete process.env[name];
      process.env['NODE_ENV'] = 'production';
    });

    afterEach(() => {
      process.env = { ...environment };
    });

    it('opens the default file, which only its owner can read', async () => {
      process.env['FRONTMCP_HOME'] = directory;

      const questions = await openPersistentQuestions({ persistent: true, logger });

      expect(questions?.store.encrypted).toBe(false);
      await questions?.store.close();
    });
  });

  it('keeps the questions of two servers on one store apart', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'questions-servers-'));
    const storage = { type: 'sqlite', sqlite: { path: path.join(directory, 'questions.sqlite') } };
    const open = (serverName: string) => openPersistentQuestions({ persistent: { storage }, serverName, logger });
    const [deploys, billing] = await Promise.all([open('deploys'), open('billing')]);
    const ask = (questions: typeof deploys, waiter: string) =>
      questions?.store.ask({
        subject: 'principal:alice',
        key: 'approve',
        message: `${waiter} asks`,
        requestedSchema: { type: 'object' },
        ttlMs: 60_000,
        waiter,
      });

    const asked = [await ask(deploys, 'deploys'), await ask(billing, 'billing')];

    const ids = asked.map((outcome) => (outcome?.kind === 'waiting' ? outcome.question.id : outcome?.kind));
    expect(new Set(ids).size).toBe(2);
    expect((await billing?.store.list('principal:alice'))?.map((question) => question.message)).toEqual([
      'billing asks',
    ]);
    expect(await deploys?.store.take('principal:alice', 'approve', 'deploys')).toEqual(
      expect.objectContaining({ kind: 'waiting' }),
    );
    await Promise.all([deploys?.store.close(), billing?.store.close()]);
    await rm(directory, { recursive: true, force: true });
  });
});

describe('elicitation.persistent options', () => {
  it.each([[true], [false], [{ ttlMs: 1000 }], [{ storage: { type: 'sqlite', sqlite: { path: '/q.sqlite' } } }]])(
    'lets the server metadata hold %j, checked when the server opens the store',
    (persistent) => {
      expect(elicitationOptionsSchema.safeParse({ enabled: true, persistent }).success).toBe(true);
    },
  );

  it.each([
    [true, {}],
    [{ ttlMs: 1000 }, { ttlMs: 1000 }],
    [{ inboxLinks: 'stderr' }, { inboxLinks: 'stderr' }],
    [{ inboxLinks: 'off' }, { inboxLinks: 'off' }],
  ])('reads %j as the settings %j', (persistent, settings) => {
    expect(parsePersistentQuestionsOptions(persistent)).toEqual(settings);
  });

  it.each([
    [{ ttlMs: 0 }, 'elicitation.persistent: ttlMs must be greater than 0'],
    [{ ttlMs: 1.5 }, 'elicitation.persistent: ttlMs must be a whole number of milliseconds'],
    [
      { storage: { type: 'upstash' } },
      "elicitation.persistent: storage.type must be 'memory', 'redis', 'sqlite', 'cloudflare-d1' or 'cloudflare-durable-object'",
    ],
    [{ storage: { type: 'cloudflare-kv' } }, "'cloudflare-d1' or 'cloudflare-durable-object'"],
    [
      { storage: { type: 'cloudflare-d1', keyPrefix: 'staging:' } },
      "elicitation.persistent: storage.keyPrefix is not read with type 'cloudflare-d1': set storage.cloudflareD1.keyPrefix",
    ],
    [
      { storage: { type: 'cloudflare-durable-object', keyPrefix: 'staging:' } },
      "storage.keyPrefix is not read with type 'cloudflare-durable-object': set storage.cloudflareDurableObject.name",
    ],
    [
      { storage: { type: 'cloudflare-d1', cloudflareD1: { bindings: 'QUESTIONS_DB' } } },
      'elicitation.persistent: storage.cloudflareD1: cloudflareD1 has no key "bindings"',
    ],
    [
      { storage: { type: 'cloudflare-d1', tables: 'questions' } },
      /storage has no key "tables"\. Its keys are type, redis, sqlite, cloudflareD1, cloudflareDurableObject$/,
    ],
    [
      { storage: { type: 'cloudflare-d1', cloudflareDurableObject: {} } },
      "elicitation.persistent: storage.type is 'cloudflare-d1', so storage takes no cloudflareDurableObject",
    ],
    [{ ttl: 5 }, 'elicitation.persistent: Unrecognized key: "ttl"'],
    [{ inboxLinks: 'console' }, "elicitation.persistent: inboxLinks must be 'terminal', 'stderr' or 'off'"],
    ['yes', 'elicitation.persistent: it must be true, false or an object of settings'],
  ])('fails the boot on %j', async (persistent, message) => {
    const opening = openPersistentQuestions({ persistent, logger });

    await expect(opening).rejects.toThrow(InvalidQuestionStoreError);
    await expect(opening).rejects.toThrow(message);
  });
});

describe('questionsServerStore', () => {
  const redis = { provider: 'redis', host: 'cache.internal' };
  const sqlite = { path: '/var/lib/app/state.sqlite' };

  it('names the storage, the Redis or the SQLite the questions would open, or their default file', () => {
    expect(questionsServerStore({ type: 'sqlite', sqlite }, { redis })).toBe('elicitation.persistent.storage');
    expect(questionsServerStore(undefined, { elicitation: { redis }, sqlite })).toBe('elicitation.redis');
    expect(questionsServerStore(undefined, { redis, sqlite })).toBe('redis');
    expect(questionsServerStore(undefined, { redis: { provider: 'upstash' }, sqlite })).toBe('sqlite');
    expect(questionsServerStore(undefined, {})).toBe('the default questions.sqlite file');
  });

  it('names none for a memory storage', () => {
    expect(questionsServerStore({ type: 'memory' }, { redis, sqlite })).toBeUndefined();
  });
});
