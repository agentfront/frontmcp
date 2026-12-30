import { chmod, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { SqliteElicitationStore } from '@frontmcp/storage-sqlite';
import { createMemoryStorage } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../../common';
import { ElicitationNotSupportedError } from '../../../errors/elicitation.error';
import {
  createElicitationStore,
  createElicitationStoreFromStorage,
  createMemoryElicitationStore,
} from '../elicitation-store.factory';

const SECRET_VARIABLES = ['MCP_ELICITATION_SECRET', 'MCP_SESSION_SECRET', 'MCP_SERVER_SECRET'];
const VARIABLES = [...SECRET_VARIABLES, 'NODE_ENV', 'REDIS_URL'];

describe('elicitation store factories with encryption enabled', () => {
  const saved = VARIABLES.map((variable) => process.env[variable]);

  beforeEach(() => {
    for (const variable of SECRET_VARIABLES) delete process.env[variable];
  });

  afterEach(() => {
    jest.restoreAllMocks();
    VARIABLES.forEach((variable, index) => {
      if (saved[index] === undefined) delete process.env[variable];
      else process.env[variable] = saved[index];
    });
  });

  it('createMemoryElicitationStore refuses to return a plaintext store when no secret is available', () => {
    expect(() => createMemoryElicitationStore({ encryption: { enabled: true } })).toThrow(ElicitationNotSupportedError);
  });

  it('createElicitationStoreFromStorage refuses to return a plaintext store when no secret is available', () => {
    expect(() => createElicitationStoreFromStorage(createMemoryStorage(), { encryption: { enabled: true } })).toThrow(
      ElicitationNotSupportedError,
    );
  });

  it('both encrypt when a secret is given', () => {
    const encryption = { enabled: true, secret: 'a-secret-of-enough-length-for-tests' };
    expect(createMemoryElicitationStore({ encryption }).encrypted).toBe(true);
    expect(createElicitationStoreFromStorage(createMemoryStorage(), { encryption }).encrypted).toBe(true);
  });

  it('auto mode without a secret returns an unencrypted store in memory, in production too', () => {
    process.env['NODE_ENV'] = 'production';

    expect(createMemoryElicitationStore({ encryption: { enabled: 'auto' } }).encrypted).toBe(false);
  });

  describe('for a store outside memory, in auto mode', () => {
    const redisStorage = () => Object.assign(createMemoryStorage(), { type: 'redis' });
    let directory: string;

    beforeEach(async () => {
      directory = await mkdtemp(path.join(os.tmpdir(), 'elicitations-'));
    });

    afterEach(() => rm(directory, { recursive: true, force: true }));

    it.each(['', '   '])(
      'refuses production without a secret, and names the ways out (MCP_SESSION_SECRET is "%s")',
      (blank) => {
        process.env['NODE_ENV'] = 'production';
        process.env['MCP_SESSION_SECRET'] = blank;

        expect(() => createElicitationStoreFromStorage(redisStorage())).toThrow(
          /the redis store needs a secret in production.*MCP_SESSION_SECRET.*elicitation\.store: false/,
        );
      },
    );

    it('refuses a storage of an unknown kind in production too', () => {
      process.env['NODE_ENV'] = 'production';
      const unknownStorage = Object.assign(createMemoryStorage(), { root: {} });

      expect(() => createElicitationStoreFromStorage(unknownStorage)).toThrow(
        /the given store needs a secret in production/,
      );
    });

    it('takes a Redis of the environment that fell back to memory for memory', async () => {
      process.env['NODE_ENV'] = 'production';
      process.env['REDIS_URL'] = 'redis://127.0.0.1:1';
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      const { type, encrypted, storage } = await createElicitationStore();
      await storage?.disconnect();

      expect([type, encrypted]).toEqual(['memory', false]);
    });

    describe('that is a SQLite file', () => {
      const posixOnly = process.platform === 'win32' ? it.skip : it;
      const sqliteFile = () => ({ path: path.join(directory, 'elicitations.sqlite') });
      const logger = { warn: jest.fn(), debug: jest.fn(), info: jest.fn() } as unknown as FrontMcpLogger;

      beforeEach(() => jest.mocked(logger.warn).mockClear());

      posixOnly.each(['production', 'development'])(
        'needs no secret when only its owner can read it (%s)',
        async (env) => {
          process.env['NODE_ENV'] = env;

          const { store, encrypted } = await createElicitationStore({ sqlite: sqliteFile(), logger });
          await store.destroy?.();

          expect(encrypted).toBe(false);
          expect(logger.warn).not.toHaveBeenCalled();
        },
      );

      posixOnly.each([
        ['another user could replace it', 0o777],
        ['another user could write its -wal file first, as in /tmp', 0o1777],
      ])('is refused and closed when %s', async (_label, mode) => {
        process.env['NODE_ENV'] = 'production';
        const close = jest.spyOn(SqliteElicitationStore.prototype, 'destroy');
        await chmod(directory, mode);

        await expect(createElicitationStore({ sqlite: sqliteFile(), logger })).rejects.toThrow(
          /the sqlite store needs a secret in production.*write in its folder.*sqlite\.encryption\.secret/,
        );
        expect(close).toHaveBeenCalledTimes(1);
      });

      it.each(['production', 'development'])('needs no other secret when it encrypts its values (%s)', async (env) => {
        process.env['NODE_ENV'] = env;
        await chmod(directory, 0o777);
        const sqlite = { ...sqliteFile(), encryption: { secret: 'a-secret-of-the-file-0123456789' } };

        const { store, encrypted } = await createElicitationStore({ sqlite, logger });
        await store.destroy?.();

        expect(encrypted).toBe(true);
        expect(logger.warn).not.toHaveBeenCalled();
      });

      describe('named by `storage`', () => {
        const createStore = async (extra: { encryption?: { secret: string } } = {}) => {
          const storage = { type: 'sqlite' as const, sqlite: { ...sqliteFile(), ...extra } };
          const created = await createElicitationStore({ storage, requiresPubSub: false, logger });
          await created.storage?.disconnect();
          return [created.type, created.encrypted];
        };

        beforeEach(() => {
          process.env['NODE_ENV'] = 'production';
        });

        posixOnly('needs no secret when only its owner can read it', async () => {
          expect(await createStore()).toEqual(['sqlite', false]);
          expect(logger.warn).not.toHaveBeenCalled();
        });

        posixOnly('is refused when another user could replace it', async () => {
          await chmod(directory, 0o777);

          await expect(createStore()).rejects.toThrow(/the sqlite store needs a secret in production/);
        });

        it('needs no other secret when it encrypts its values', async () => {
          await chmod(directory, 0o777);

          expect(await createStore({ encryption: { secret: 'a-secret-of-the-file-0123456789' } })).toEqual([
            'sqlite',
            true,
          ]);
        });
      });
    });

    it('encrypts in production with a secret', () => {
      process.env['NODE_ENV'] = 'production';
      process.env['MCP_ELICITATION_SECRET'] = 'a-secret-of-enough-length-for-tests';

      expect(createElicitationStoreFromStorage(redisStorage()).encrypted).toBe(true);
    });

    it('warns in development without a secret', () => {
      process.env['NODE_ENV'] = 'development';
      const logger = { warn: jest.fn(), debug: jest.fn(), info: jest.fn() } as unknown as FrontMcpLogger;

      expect(createElicitationStoreFromStorage(redisStorage(), { logger }).encrypted).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/the redis store keeps .* unencrypted/));
    });
  });
});
