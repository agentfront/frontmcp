/**
 * E2E: the cleanup an orphaned run owes outlives a crash during it (#1850). A server is killed while a run runs; the
 * next one ends the run and starts its cleanup, and is killed during the cleanup; of the two that start after that,
 * one takes the cleanup over and runs it to its end, once, and no later server runs it again.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';
import { pathJoin } from '@frontmcp/utils';

interface RunStatus {
  runId: string;
  state: string;
}

const SERVER = 'npx tsx apps/e2e/demo-e2e-jobs/src/main.cleanup-pending.ts';

let dir: string;
let env: Record<string, string>;
const servers: TestServer[] = [];
const clients: McpTestClient[] = [];

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, what: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function startServer(extra: Record<string, string> = {}): Promise<{ server: TestServer; mcp: McpTestClient }> {
  const server = await TestServer.start({
    command: SERVER,
    project: 'demo-e2e-jobs',
    env: { ...env, ...extra },
    startupTimeout: 60_000,
  });
  servers.push(server);
  const mcp = await McpTestClient.create({
    baseUrl: server.info.baseUrl,
    transport: 'streamable-http',
  }).buildAndConnect();
  clients.push(mcp);
  return { server, mcp };
}

/** Kill the server process outright, as a crash would, then let the harness release its port. */
async function killServer(server: TestServer): Promise<void> {
  const pid = server.info.pid;
  if (pid !== undefined) process.kill(pid, 'SIGKILL');
  await server.stop();
}

/** The lines the fixture wrote, as `<event> <pid>`. */
function events(): string[] {
  const file = env['JOBS_EVENTS_PATH'];
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ').slice(1).join(' '));
}

function count(event: string): number {
  return events().filter((line) => line.startsWith(`${event} `)).length;
}

describe('Owed job cleanup E2E', () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(pathJoin(os.tmpdir(), 'frontmcp-e2e-cleanup-pending-'));
    env = { JOBS_SQLITE_PATH: pathJoin(dir, 'jobs.sqlite'), JOBS_EVENTS_PATH: pathJoin(dir, 'events.log') };
  });

  afterEach(async () => {
    for (const mcp of clients.splice(0)) await mcp.disconnect().catch(() => undefined);
    for (const server of servers.splice(0)) await server.stop().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('runs the cleanup a killed server left unfinished once, on the next start', async () => {
    const first = await startServer();
    const started = await first.mcp.tools.call('execute_job', {
      name: 'owes-cleanup',
      input: { tag: 'crash' },
      background: true,
    });
    expect(started).toBeSuccessful();
    const { runId } = started.json<RunStatus>();
    await until(events, (lines) => lines.some((line) => line.startsWith('started ')), 'the run to start');
    await killServer(first.server);

    const second = await startServer({ CLEANUP_HANG: '1' });
    await until(
      () => count('cleanup-start:interrupt'),
      (n) => n === 1,
      'the second server to start the cleanup',
    );
    await killServer(second.server);
    expect(count('cleanup-end:interrupt')).toBe(0);

    const [third, alsoThird] = await Promise.all([startServer(), startServer()]);
    await until(
      () => count('cleanup-end:interrupt'),
      (n) => n === 1,
      'one of the next two servers to end the cleanup',
    );
    const status = await third.mcp.tools.call('get_job_status', { runId });
    expect(status).toBeSuccessful();
    expect(status.json<RunStatus>().state).toBe('interrupted');
    await Promise.all([third.server.stop(), alsoThird.server.stop()]);

    const fourth = await startServer();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(count('cleanup-start:interrupt')).toBe(2);
    expect(count('cleanup-end:interrupt')).toBe(1);
    await fourth.server.stop();
  }, 240_000);
});
