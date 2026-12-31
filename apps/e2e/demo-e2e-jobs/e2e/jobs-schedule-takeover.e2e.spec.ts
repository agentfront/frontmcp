/**
 * E2E: an app that gets an endpoint of its own takes its schedule over from the server's lease. A server is killed
 * between starting a scheduled run and noting it: the next one, whose app has a lease of its own, starts no second run
 * for that time and goes on with the next ones.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';

import { expect, TestServer } from '@frontmcp/testing';
import { createStorage, pathJoin } from '@frontmcp/utils';

import { sqliteKeys } from './helpers/sqlite-keys';

const RUN_ID = /schedule-(\d+)-[0-9a-f]{16}$/;

describe('A schedule taken over by an app with an endpoint of its own', () => {
  let home: string;
  let jobsPath: string;
  const servers: TestServer[] = [];

  beforeEach(() => {
    home = fs.mkdtempSync(pathJoin(os.tmpdir(), 'frontmcp-e2e-schedule-takeover-'));
    jobsPath = pathJoin(home, 'jobs.sqlite');
  });

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.stop().catch(() => undefined);
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function startServer(env: Record<string, string> = {}): Promise<TestServer> {
    const server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-jobs/src/main.schedule-takeover.ts',
      project: 'demo-e2e-jobs',
      env: { FRONTMCP_HOME: home, JOBS_SQLITE_PATH: jobsPath, ...env },
      startupTimeout: 60_000,
    });
    servers.push(server);
    return server;
  }

  /** The scheduled time of each run in the job store, once one is later than `after`. */
  async function scheduledTimesPast(after: number): Promise<number[]> {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const runKeys = (await sqliteKeys(jobsPath)).filter((key) => key.includes(':run:'));
      const times = runKeys.flatMap((key) => RUN_ID.exec(key)?.slice(1).map(Number) ?? []);
      if (times.some((time) => time > after)) return times;
      if (Date.now() > deadline) throw new Error(`no run later than ${after}; runs: ${runKeys.join(', ')}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  /** What the lease store holds when a server dies once the run of `scheduledAt` exists and before it is noted. */
  async function leaveOwed(scheduledAt: number): Promise<void> {
    const leases = await createStorage({
      type: 'sqlite',
      sqlite: { path: pathJoin(home, 'duties.sqlite'), ttlCleanupIntervalMs: 0 },
    });
    try {
      const ledgers = (await leases.keys('*')).filter((key) => key.endsWith(':ran'));
      expect(ledgers).toHaveLength(1);
      await leases.set(ledgers[0], `${scheduledAt} ${scheduledAt} ${scheduledAt}`);
    } finally {
      await leases.disconnect();
    }
  }

  it('starts no second run for the time the server before it left owed', async () => {
    const before = await startServer();
    await scheduledTimesPast(0);
    if (before.info.pid !== undefined) process.kill(before.info.pid, 'SIGKILL');
    await before.stop();
    const lastTime = Math.max(...(await scheduledTimesPast(0)));
    await leaveOwed(lastTime);

    await startServer({ APP_ENDPOINT: '1' });
    const times = await scheduledTimesPast(lastTime);

    expect(times.filter((time) => time === lastTime)).toHaveLength(1);
  }, 120_000);
});
