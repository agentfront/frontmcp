/**
 * E2E: instances of one server that share a job store, a host name and a process id. The runs of one that lives are left
 * alone, and those of one that was killed end for whoever reads them, and get their cleanup when nobody does.
 */
import * as os from 'node:os';
import * as path from 'node:path';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';
import { mkdtemp, rm } from '@frontmcp/utils';

interface Instance {
  server: TestServer;
  client: McpTestClient;
}

/** How long a killed instance may still count as alive, and then some. */
const GONE_WITHIN_MS = 60_000;

describe('Instances of a jobs server on machines that look the same', () => {
  let directory: string;
  const instances: Instance[] = [];

  async function startInstance(): Promise<Instance> {
    const server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-jobs/src/main.shared-host.ts',
      project: 'demo-e2e-jobs',
      env: { JOBS_SQLITE_PATH: path.join(directory, 'jobs.sqlite'), JOBS_PROCESS_ID: '2147483640' },
      startupTimeout: 60_000,
    });
    const client = await McpTestClient.create({ baseUrl: server.info.baseUrl, publicMode: true }).buildAndConnect();
    const instance = { server, client };
    instances.push(instance);
    return instance;
  }

  const logOf = async ({ client }: Instance) =>
    (await client.tools.call('get-durable-log', {})).json<{ entries: string[] }>().entries;

  async function until(condition: () => Promise<boolean>, what: string): Promise<void> {
    const deadline = Date.now() + GONE_WITHIN_MS;
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  /** Starts a run that goes on until it is stopped, and answers what reads it from any instance. */
  async function startRun(on: Instance, tag: string) {
    const started = await on.client.tools.call('execute_job', {
      name: 'wait-for-cancel',
      input: { tag },
      background: true,
    });
    const { runId, runToken } = started.json<{ runId: string; runToken: string }>();
    await until(async () => (await logOf(on)).includes(`${tag}:started`), `${tag} to start`);
    return async ({ client }: Instance) =>
      (await client.tools.call('get_job_status', { runId, runToken })).json<{ state: string }>().state;
  }

  const kill = ({ server }: Instance) => process.kill(server.info.pid as number, 'SIGKILL');

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'jobs-instances-'));
  });

  afterEach(async () => {
    for (const { client, server } of instances.splice(0)) {
      await client.disconnect().catch(() => undefined);
      await server.stop();
    }
    await rm(directory, { recursive: true, force: true });
  }, 30_000);

  it('leaves the run of a live instance alone, and ends it on a read once that instance was killed', async () => {
    const first = await startInstance();
    const stateOn = await startRun(first, 'read');
    const second = await startInstance();

    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(await stateOn(second)).toBe('running');
    expect(await stateOn(first)).toBe('running');

    kill(first);
    await until(async () => (await stateOn(second)) === 'interrupted', 'the run to end');
    await until(async () => (await logOf(second)).includes('read:interrupt'), 'its cleanup');
  }, 180_000);

  it('runs the cleanup of a run nobody reads on an instance that starts right after the kill', async () => {
    const killed = await startInstance();
    await startRun(killed, 'unread');
    kill(killed);

    const next = await startInstance();

    await until(async () => (await logOf(next)).includes('unread:interrupt'), 'the cleanup');
  }, 180_000);
});
