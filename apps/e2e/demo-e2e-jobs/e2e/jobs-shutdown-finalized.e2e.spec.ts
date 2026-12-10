/**
 * E2E: a server shuts down (SIGTERM) while a hook after `finalize` still holds a job run's answer (#1942). The shutdown
 * waits for the hook and records the answer it gave; a hook that outlasts the shutdown has the answer `finalize`
 * settled recorded instead. The next server on the same SQLite store reads the run as completed, with its result, and
 * runs no interrupt cleanup.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';
import { pathJoin } from '@frontmcp/utils';

interface RunHandle {
  runId: string;
  runToken: string;
}

interface RunStatus {
  runId: string;
  state: string;
  result?: unknown;
}

const SERVER = 'npx tsx apps/e2e/demo-e2e-jobs/src/main.durable.ts';

let dir: string;
const servers: TestServer[] = [];
const clients: McpTestClient[] = [];

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function startServer(): Promise<{ server: TestServer; mcp: McpTestClient }> {
  const server = await TestServer.start({
    command: SERVER,
    project: 'demo-e2e-jobs',
    env: { JOBS_SQLITE_PATH: pathJoin(dir, 'jobs.sqlite') },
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

async function log(mcp: McpTestClient): Promise<string[]> {
  return (await mcp.tools.call('get-durable-log', {})).json<{ entries: string[] }>().entries;
}

/** The run as another caller reads it, with the runToken its start answered. */
async function status(mcp: McpTestClient, run: RunHandle): Promise<RunStatus> {
  return (await mcp.tools.call('get_job_status', { ...run })).json<RunStatus>();
}

/** Start a background run whose answer a hook holds for `holdMs` after finalize, and wait until it holds it. */
async function heldRun(mcp: McpTestClient, tag: string, holdMs: number): Promise<RunHandle> {
  const started = await mcp.tools.call('execute_job', {
    name: 'held-after-finalize',
    input: { tag, holdMs },
    background: true,
  });
  expect(started).toBeSuccessful();
  await until(
    () => log(mcp),
    (entries) => entries.includes(`${tag}:held`),
    'the hook to hold the answer',
  );
  const { runId, runToken } = started.json<RunHandle>();
  return { runId, runToken };
}

/** Shut the server down with SIGTERM and wait for its graceful shutdown to end (the harness's stop kills after 5 s). */
async function shutDown({ server, mcp }: { server: TestServer; mcp: McpTestClient }): Promise<void> {
  await mcp.disconnect();
  const pid = server.info.pid;
  if (pid === undefined) throw new Error('the server pid is unknown');
  process.kill(pid, 'SIGTERM');
  const alive = async () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  await until(alive, (running) => !running, 'the server to shut down');
  await server.stop();
}

describe('Job shutdown while a hook holds the finalized answer E2E', () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(pathJoin(os.tmpdir(), 'frontmcp-e2e-shutdown-finalized-'));
  });

  afterEach(async () => {
    for (const mcp of clients.splice(0)) await mcp.disconnect().catch(() => undefined);
    for (const server of servers.splice(0)) await server.stop().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('waits for the hook and records the answer it gave', async () => {
    const first = await startServer();
    const handle = await heldRun(first.mcp, 'wait', 800);

    await shutDown(first);
    const next = await startServer();
    const run = await status(next.mcp, handle);

    expect(run).toEqual(expect.objectContaining({ state: 'completed', result: { answered: true, receipt: true } }));
    expect(await log(next.mcp)).not.toContain('wait:interrupt');
  });

  it('records the answer finalize settled when the hook outlasts the shutdown', async () => {
    const first = await startServer();
    const handle = await heldRun(first.mcp, 'handoff', 60_000);

    await shutDown(first);
    const next = await startServer();
    const run = await status(next.mcp, handle);

    expect(run).toEqual(expect.objectContaining({ state: 'completed', result: { answered: true } }));
    expect(await log(next.mcp)).not.toContain('handoff:interrupt');
  });
});
