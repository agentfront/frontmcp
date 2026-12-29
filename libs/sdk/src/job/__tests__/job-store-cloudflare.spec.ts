/**
 * Two servers on one D1 database or Durable Object, as two isolates of a Worker are: `jobs.store` and
 * `idempotency.store` keep there what the next isolate reads.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { setWorkerBindings } from '@frontmcp/utils';

import { createTestD1Database, createTestWorkerBindings } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, IDEMPOTENCY_KEY_META, Job, JobContext, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { createJobStateStore, type JobStateStoreOptions } from '../store/job-state-store.factory';
import { StorageJobStateStore } from '../store/storage-job-state.store';

const ALICE = 'alice-key';
const BOB = 'bob-key';

let charges = 0;

@Job({ name: 'report', inputSchema: { month: z.string() }, outputSchema: { rows: z.number() } })
class ReportJob extends JobContext {
  async execute({ month }: { month: string }) {
    return { rows: month.length };
  }
}

let print: () => Promise<void> = async () => undefined;

@Job({ name: 'print', inputSchema: {}, outputSchema: {} })
class PrintJob extends JobContext {
  async execute() {
    await print();
    return {};
  }
}

@Tool({ name: 'charge', inputSchema: { amount: z.number() }, idempotent: true })
class ChargeTool extends ToolContext {
  async execute({ amount }: { amount: number }) {
    charges += 1;
    return { charge: charges, amount };
  }
}

@App({ id: 'desk', name: 'Desk', jobs: [ReportJob, PrintJob], tools: [ChargeTool] })
class DeskApp {}

const servers: TestFetchServer[] = [];

async function startServer(options: Record<string, unknown>): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: { mode: 'static', tokens: [ALICE, BOB] },
    ...options,
  } as FrontMcpConfigInput);
  servers.push(server);
  return server;
}

async function callTool(
  server: TestFetchServer,
  token: string,
  name: string,
  args: Record<string, unknown>,
  meta: Record<string, unknown> = {},
) {
  const headers = { authorization: `Bearer ${token}` };
  const { message } = await rpc20260728(server.handler, 'tools/call', { name, arguments: args }, { headers, meta });
  return message.result;
}

beforeEach(() => {
  charges = 0;
  setWorkerBindings(createTestWorkerBindings());
});

afterEach(async () => {
  await disposeServers(servers);
  setWorkerBindings({});
});

describe.each(['cloudflare-d1', 'cloudflare-durable-object'])('jobs.store and idempotency.store on %s', (type) => {
  const options = { jobs: { enabled: true, store: { type } }, idempotency: { store: { type } } };

  it('answers the status of a run another server ran, to the caller who started it', async () => {
    const [first, second] = [await startServer(options), await startServer(options)];
    const started = await callTool(first, ALICE, 'execute_job', { name: 'report', input: { month: 'May' } });
    const { runId } = started?.['structuredContent'] as { runId: string };

    expect(await callTool(second, ALICE, 'get_job_status', { runId })).toMatchObject({
      structuredContent: { runId, state: 'completed', result: { rows: 3 } },
    });
    expect(await callTool(second, BOB, 'get_job_status', { runId })).toMatchObject({
      isError: true,
      _meta: { code: 'JOB_RUN_NOT_FOUND' },
    });
  });

  it('ends a run whose isolate stopped for who reads it, and leaves the runs of a server of another name', async () => {
    const own = await startServer(options);
    const other = await startServer({ ...options, info: { name: 'front-desk', version: '1.0.0' } });
    const started = await callTool(own, ALICE, 'execute_job', { name: 'report', input: { month: 'May' } });
    const { runId } = started?.['structuredContent'] as { runId: string };
    const { store } = await createJobStateStore({ type } as JobStateStoreOptions);
    await store.updateRun(runId, { state: 'running', runner: { kind: 'inline', id: 'stopped', pid: 200 } });

    await callTool(other, ALICE, 'execute_job', { name: 'report', input: { month: 'June' } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await store.getRun(runId)).toMatchObject({ state: 'running' });
    expect(await callTool(own, ALICE, 'get_job_status', { runId })).toMatchObject({
      structuredContent: { state: 'interrupted', error: { name: 'JobInterruptedError' } },
    });
    await store.dispose();
  });

  it("replays the result of a call another server ran, and runs another caller's", async () => {
    const [first, second] = [await startServer(options), await startServer(options)];
    const charge = (server: TestFetchServer, token: string) =>
      callTool(server, token, 'charge', { amount: 40 }, { [IDEMPOTENCY_KEY_META]: 'order-1' });

    expect(await charge(first, ALICE)).toMatchObject({ structuredContent: { charge: 1, amount: 40 } });
    expect(await charge(second, ALICE)).toMatchObject({
      structuredContent: { charge: 1, amount: 40 },
      _meta: { 'frontmcp/idempotency': { replayed: true } },
    });
    expect(await charge(second, BOB)).toMatchObject({ structuredContent: { charge: 2, amount: 40 } });
  });

  it('runs a call with the key a caller used at a server of another name', async () => {
    const other = await startServer({ ...options, info: { name: 'front-desk', version: '1.0.0' } });
    for (const server of [await startServer(options), other]) {
      await callTool(server, ALICE, 'charge', { amount: 40 }, { [IDEMPOTENCY_KEY_META]: 'order-1' });
    }

    expect(charges).toBe(2);
  });

  it.each([
    ['jobs.store', { jobs: options.jobs }],
    ['idempotency.store', { idempotency: options.idempotency, jobs: { enabled: false } }],
  ])('stops the start when the Worker lacks the binding of %s, and names it', async (_option, storeOptions) => {
    setWorkerBindings({});

    await expect(startServer(storeOptions)).rejects.toThrow(
      /the Worker has no binding "FRONTMCP_(DB|STORE)"\. Declare it in wrangler\.toml \(\[\[/,
    );
  });

  it('is read by a build without the binding', async () => {
    setWorkerBindings({});
    const config = { info: { name: 'desk', version: '1.0.0' }, apps: [DeskApp], ...options } as FrontMcpConfigInput;

    const server = await FrontMcpInstance.createForManifest(config);

    expect(server.getScopes()).toHaveLength(1);
    await server.shutdown();
  });
});

it.each([
  ['jobs.store', { jobs: { enabled: true, store: { type: 'cloudflare-d1', prefix: 'desk:' } } }, 'prefix'],
  ['jobs.store.type', { jobs: { enabled: true, store: { type: 'cloudflare-kv' } } }, 'Cloudflare KV'],
  ['idempotency.store', { idempotency: { store: { type: 'cloudflare-d1', prefix: 'desk:' } } }, 'has no key'],
  ['events.store', { events: { store: { sqlite: { path: '' } } } }, 'path'],
])('stops a build on a wrong %s, as it stops the start', async (_option, options, problem) => {
  const config = { info: { name: 'desk', version: '1.0.0' }, apps: [DeskApp], ...options } as FrontMcpConfigInput;

  await expect(FrontMcpInstance.createForManifest(config)).rejects.toThrow(problem);
});

it('reads a server for a build that lacks what its jobs.store reads from the environment', async () => {
  const unset = undefined as unknown as string;
  const stores = [
    { redis: { url: unset } },
    { type: 'redis', redis: { url: unset } },
    { type: 'cloudflare-d1', cloudflareD1: { binding: unset, database: unset } },
  ];
  for (const store of stores) {
    const jobs = { enabled: true, store };
    const config = { info: { name: 'desk', version: '1.0.0' }, apps: [DeskApp], jobs } as FrontMcpConfigInput;

    const server = await FrontMcpInstance.createForManifest(config);

    expect(server.getScopes()).toHaveLength(1);
    await server.shutdown();
  }
});

it('reads a server for a build whose events need their store', async () => {
  const config = {
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    events: { store: { redis: { host: 'events.internal' } }, subscriptions: { allowNoExpiry: true } },
  } as FrontMcpConfigInput;

  const server = await FrontMcpInstance.createForManifest(config);

  expect(server.getScopes()).toHaveLength(1);
  await server.shutdown();
});

it('does not read the stored runs when a server starts on D1', async () => {
  const database = createTestD1Database();
  const store = { type: 'cloudflare-d1', cloudflareD1: { database } };
  const jobs = { enabled: true, store };
  await callTool(await startServer({ jobs }), ALICE, 'execute_job', { name: 'report', input: { month: 'May' } });
  const prepare = jest.spyOn(database, 'prepare');

  await startServer({ jobs });
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(prepare.mock.calls.filter(([sql]) => sql.startsWith('SELECT key, value'))).toEqual([]);
});

it.each(['cloudflare-d1', 'cloudflare-durable-object'])(
  'looks for a free slot of jobs.admission on %s once a second',
  async (type) => {
    const admission = { concurrency: 1, scope: 'machine', maxWaitMs: 700 };
    const server = await startServer({ jobs: { enabled: true, store: { type }, admission } });
    let finishPrinting = (): void => undefined;
    const printing = new Promise<void>((started) => {
      print = () =>
        new Promise((finished) => {
          finishPrinting = finished;
          started();
        });
    });
    const busy = callTool(server, ALICE, 'execute_job', { name: 'print', input: {} });
    await printing;
    const readLeases = jest.spyOn(StorageJobStateStore.prototype, 'readLeases');

    const refused = await callTool(server, ALICE, 'execute_job', { name: 'report', input: { month: 'May' } });

    const looksAtStartAndDeadline = 2;
    expect(readLeases).toHaveBeenCalledTimes(looksAtStartAndDeadline);
    expect(refused).toMatchObject({ isError: true, _meta: { code: 'JOB_ADMISSION_TIMEOUT' } });
    readLeases.mockRestore();
    finishPrinting();
    await busy;
  },
);

it.each([
  ['jobs.store', { jobs: { enabled: true, store: { type: 'cloudflare-kv' } } }],
  ['idempotency.store', { idempotency: { store: { type: 'cloudflare-kv' } } }],
])('stops the start on %s in Cloudflare KV', async (option, options) => {
  await expect(startServer(options)).rejects.toThrow(`${option}.type: Cloudflare KV has no compare-and-set`);
});
