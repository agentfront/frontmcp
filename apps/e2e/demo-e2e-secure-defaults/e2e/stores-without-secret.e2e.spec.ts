/**
 * E2E: what a production server without MCP_SESSION_SECRET does with the stores it has. It keeps questions and
 * answers in SQLite only where nobody else can read them, and with a Redis it does not listen for ended sessions, as it
 * can open none.
 */
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type AddressInfo, type Server } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { runServer } from './run-server';

const NO_SESSIONS = { NODE_ENV: 'production', STATELESS_API: 'true', THROTTLE_OFF: 'true' };

describe('a server whose elicitations are kept in SQLite', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'stores-without-secret-'));
  });

  afterEach(() => rm(directory, { recursive: true, force: true }));

  const start = (env: Record<string, string> = {}) =>
    runServer({ ...NO_SESSIONS, SQLITE_PATH: path.join(directory, 'server.sqlite'), ...env });

  it('starts in production without a secret, in a file only its owner can read', async () => {
    const run = await start();

    expect(run.started).toBe(true);
  }, 60_000);

  it.each([
    ['replace the file', 0o777],
    ['write in its folder, as in /tmp', 0o1777],
  ])(
    'refuses to start where another user could %s, and names the ways out',
    async (_label, mode) => {
      await chmod(directory, mode);
      const run = await start();

      expect(run.started).toBe(false);
      expect(run.output).toMatch(
        /the sqlite store needs a secret in production.*write in its folder.*MCP_ELICITATION_SECRET.*sqlite\.encryption\.secret.*elicitation\.store: false/,
      );
    },
    60_000,
  );

  it.each([
    ['MCP_ELICITATION_SECRET', { MCP_ELICITATION_SECRET: 'e2e-elicitation-secret-0123456789abcdef' }],
    ['a file that encrypts its values', { SQLITE_SECRET: 'e2e-sqlite-secret-0123456789abcdef' }],
  ])(
    'starts there with %s',
    async (_label, env) => {
      await chmod(directory, 0o777);
      const run = await start(env);

      expect(run.started).toBe(true);
    },
    60_000,
  );
});

describe('a server that keeps no sessions, with a Redis', () => {
  const commands: string[] = [];
  let redis: Server;

  beforeAll(async () => {
    redis = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.on('data', (data) => {
        for (const [, name] of data.toString().matchAll(/\*\d+\r\n\$\d+\r\n([a-zA-Z]+)\r\n/g)) {
          commands.push(name.toLowerCase());
          socket.write(name.toLowerCase() === 'info' ? '$19\r\nredis_version:7.4.0\r\n' : '+PONG\r\n');
        }
      });
    });
    await new Promise<void>((resolve) => redis.listen(0, '127.0.0.1', resolve));
  });

  afterAll(() => new Promise((resolve) => redis.close(resolve)));

  it('does not listen for ended sessions, and warns of nothing', async () => {
    const run = await runServer({ ...NO_SESSIONS, REDIS_PORT: String((redis.address() as AddressInfo).port) }, 2_500);

    expect(run.started).toBe(true);
    expect(commands).toContain('ping');
    expect(commands).not.toContain('subscribe');
    expect(run.output).not.toContain('Could not listen for sessions');
  }, 60_000);
});
