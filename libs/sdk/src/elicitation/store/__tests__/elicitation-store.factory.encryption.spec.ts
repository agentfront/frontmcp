import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createMemoryStorage } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../../common';
import { ElicitationNotSupportedError } from '../../../errors/elicitation.error';
import {
  createElicitationStore,
  createElicitationStoreFromStorage,
  createMemoryElicitationStore,
} from '../elicitation-store.factory';

const SECRET_VARIABLES = ['MCP_ELICITATION_SECRET', 'MCP_SESSION_SECRET', 'MCP_SERVER_SECRET'];
const VARIABLES = [...SECRET_VARIABLES, 'NODE_ENV'];

describe('elicitation store factories with encryption enabled', () => {
  const saved = VARIABLES.map((variable) => process.env[variable]);

  beforeEach(() => {
    for (const variable of SECRET_VARIABLES) delete process.env[variable];
  });

  afterEach(() => {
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
      'refuses production without a secret, and names it (MCP_SESSION_SECRET is "%s")',
      async (blank) => {
        process.env['NODE_ENV'] = 'production';
        process.env['MCP_SESSION_SECRET'] = blank;
        const sqlite = { path: path.join(directory, 'elicitations.sqlite') };

        expect(() => createElicitationStoreFromStorage(redisStorage())).toThrow(
          /the redis store needs a secret in production.*MCP_SESSION_SECRET/,
        );
        await expect(createElicitationStore({ sqlite })).rejects.toThrow(
          /the sqlite store needs a secret in production/,
        );
      },
    );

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
