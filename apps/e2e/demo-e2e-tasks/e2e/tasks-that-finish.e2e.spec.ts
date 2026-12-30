/**
 * E2E: the tasks of a server on a serverless platform, called with the official client of the tasks extension (SEP-2663).
 * A task goes on after the answer of its call, tells its progress, and ends as failed when its instance is gone.
 */
import * as os from 'node:os';
import * as path from 'node:path';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';

import { TestServer } from '@frontmcp/testing';
import { bytesToHex, mkdtemp, randomBytes, rm } from '@frontmcp/utils';

const ACCESS_KEY = bytesToHex(randomBytes(16));

describe('Tasks behind a fetch handler', () => {
  let directory: string;
  const servers: TestServer[] = [];
  const clients: Client[] = [];

  async function startInstance(): Promise<{ server: TestServer; tasks: TasksClientExtension }> {
    const server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-tasks/src/main-fetch-handler.ts',
      project: 'demo-e2e-tasks',
      env: { TASKS_SQLITE_PATH: path.join(directory, 'tasks.sqlite'), TASKS_ACCESS_KEY: ACCESS_KEY },
      startupTimeout: 60_000,
    });
    servers.push(server);
    const tasks = new TasksClientExtension();
    const client = new Client(
      { name: 'official-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } }, extensions: [tasks] },
    );
    clients.push(client);
    const headers = { authorization: `Bearer ${ACCESS_KEY}` };
    await client.connect(new StreamableHTTPClientTransport(new URL(server.info.baseUrl), { requestInit: { headers } }));
    return { server, tasks };
  }

  async function start(tasks: TasksClientExtension, name: string, args: Record<string, unknown>): Promise<string> {
    const outcome = await tasks.callTool({ name, arguments: args });
    if (outcome.kind !== 'task') throw new Error(`${name} did not start a task: ${JSON.stringify(outcome)}`);
    return outcome.task.taskId;
  }

  const waitingOn = async (server: TestServer) => Number(await (await fetch(`${server.info.baseUrl}/waiting`)).text());

  beforeAll(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'tasks-that-finish-'));
  });

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    for (const server of servers) await server.stop();
    await rm(directory, { recursive: true, force: true });
  });

  it('are read by the official client, are handed to waitUntil and tell their progress', async () => {
    const { server, tasks } = await startInstance();
    const taskId = await start(tasks, 'read-pages', { pages: 30, pageMs: 150 });

    expect(await waitingOn(server)).toBeGreaterThan(0);
    const told: Array<string | undefined> = [];
    const done = await tasks.waitFor(taskId, { onUpdate: ({ statusMessage }) => void told.push(statusMessage) });

    expect(done).toMatchObject({ status: 'completed', result: { structuredContent: { read: 30 } } });
    expect(told).toContainEqual(expect.stringMatching(/^\d+ of 30: reading page \d+$/));
    expect(await waitingOn(server)).toBe(0);
  }, 90_000);

  it('are cancelled by the official client', async () => {
    const { tasks } = await startInstance();
    const taskId = await start(tasks, 'cancellable-wait', { maxMs: 20_000 });

    await tasks.cancel(taskId);

    expect(await tasks.waitFor(taskId)).toMatchObject({ status: 'cancelled' });
  }, 90_000);

  it('end as failed on another instance once their own is gone', async () => {
    const [stopping, other] = [await startInstance(), await startInstance()];
    const taskId = await start(stopping.tasks, 'cancellable-wait', { maxMs: 30_000 });
    process.kill(stopping.server.info.pid as number, 'SIGKILL');

    expect(await other.tasks.get(taskId)).toMatchObject({ status: 'working' });
    expect(await other.tasks.waitFor(taskId)).toMatchObject({
      status: 'failed',
      error: { message: 'The server that ran the task stopped before it finished. The task is not run again.' },
    });
  }, 180_000);
});
