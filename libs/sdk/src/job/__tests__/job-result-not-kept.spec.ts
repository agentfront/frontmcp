/**
 * A run whose end the job store refuses, as D1 refuses a row over its size limit: the run is recorded as failed without
 * what was refused, and the caller reads that the work was done.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { type CloudflareD1Database } from '@frontmcp/utils';

import { createTestD1Database } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Job, JobContext, Workflow, type FrontMcpConfigInput } from '../../common';

const ROW_LIMIT = 10_000;

const inputSchema = {
  resultLength: z.number().default(0),
  logLength: z.number().default(0),
  failures: z.number().default(0),
  losesStore: z.boolean().default(false),
};

type ReportInput = z.infer<z.ZodObject<typeof inputSchema>>;

let attempts = 0;
let isDown = false;

@Job({
  name: 'report',
  inputSchema,
  outputSchema: { text: z.string() },
  retry: { maxAttempts: 2, backoffMs: 1 },
})
class ReportJob extends JobContext {
  async execute({ resultLength, logLength, failures, losesStore }: ReportInput) {
    attempts += 1;
    isDown = losesStore;
    if (attempts === 1 || failures > 1) this.log('l'.repeat(logLength));
    if (attempts <= failures) throw new Error('the printer is out of paper');
    return { text: 'r'.repeat(resultLength) };
  }
}

@Workflow({
  name: 'month-end',
  steps: [{ id: 'report', jobName: 'report', input: { resultLength: ROW_LIMIT, logLength: 0, failures: 0 } }],
})
class MonthEndWorkflow {}

@App({ id: 'desk', name: 'Desk', jobs: [ReportJob], workflows: [MonthEndWorkflow] })
class DeskApp {}

/** A D1 database that refuses a value over {@link ROW_LIMIT}, and every write while it is down. */
function createLimitedD1Database(): CloudflareD1Database {
  const database = createTestD1Database();
  return {
    ...database,
    prepare: (sql) => {
      const statement = database.prepare(sql);
      return {
        ...statement,
        bind: (...values) => {
          const isTooBig = values.some((value) => typeof value === 'string' && value.length > ROW_LIMIT);
          if (isTooBig) throw new Error('D1_ERROR: string or blob too big: SQLITE_TOOBIG');
          if (isDown && /^\s*(INSERT|UPDATE)/i.test(sql)) throw new Error('D1_ERROR: no such host');
          return statement.bind(...values);
        },
      };
    },
  };
}

const servers: TestFetchServer[] = [];
let server: TestFetchServer;

beforeEach(async () => {
  attempts = 0;
  isDown = false;
  const database = createLimitedD1Database();
  server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: { mode: 'static', tokens: ['alice-key'] },
    jobs: { enabled: true, store: { type: 'cloudflare-d1', cloudflareD1: { database } } },
  } as FrontMcpConfigInput);
  servers.push(server);
});

afterEach(() => disposeServers(servers));

async function callTool(name: string, args: Record<string, unknown>) {
  const headers = { authorization: 'Bearer alice-key' };
  const { message } = await rpc20260728(server.handler, 'tools/call', { name, arguments: args }, { headers });
  return message.result as { structuredContent?: Record<string, unknown>; isError?: boolean; content: unknown };
}

const runReport = (input: Record<string, unknown>, background = false) =>
  callTool('execute_job', { name: 'report', input, background });

const readRun = async (runId: string) => (await callTool('get_job_status', { runId })).structuredContent;

function runIdIn(answer: { content: unknown }): string {
  return /Run "([^"]+)"/.exec(JSON.stringify(answer.content).replaceAll('\\"', '"'))?.[1] ?? '';
}

const notKept = {
  name: 'JobResultNotKeptError',
  message: expect.stringMatching(/^Run ".+" did its work, but its result could not be kept$/),
};

it.each([
  ['a result', { resultLength: ROW_LIMIT }],
  ['logs', { logLength: ROW_LIMIT }],
])('records a run as failed when the store refuses %s, and says so to the caller', async (_what, input) => {
  const answer = await runReport(input);

  expect(answer).toMatchObject({ isError: true, _meta: { code: 'JOB_RESULT_NOT_KEPT' } });
  const run = await readRun(runIdIn(answer));
  expect(run).toMatchObject({ state: 'failed', error: notKept, logs: [] });
  expect(run).not.toHaveProperty('result');
  expect(attempts).toBe(1);
});

it('records a background run as failed when the store refuses its result', async () => {
  const started = await runReport({ resultLength: ROW_LIMIT }, true);
  const { runId } = started.structuredContent as { runId: string };

  for (let wait = 0; wait < 100 && (await readRun(runId))?.['state'] !== 'failed'; wait++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  expect(await readRun(runId)).toMatchObject({ state: 'failed', error: notKept });
});

it('tells the caller that the run did its work when the store takes no write at all', async () => {
  expect(await runReport({ losesStore: true })).toMatchObject({
    isError: true,
    _meta: { code: 'JOB_RESULT_NOT_KEPT' },
  });
  expect(attempts).toBe(1);
});

it("keeps a failed run's own error when the store refuses its logs", async () => {
  const answer = await runReport({ logLength: ROW_LIMIT, failures: 2 });

  expect(JSON.stringify(answer.content)).toContain('the printer is out of paper');
  expect(attempts).toBe(2);
});

it('starts the next attempt when the store refuses the logs of the first', async () => {
  const answer = await runReport({ logLength: ROW_LIMIT, failures: 1, resultLength: 5 });

  expect(answer.structuredContent).toMatchObject({ state: 'completed', result: { text: 'rrrrr' } });
  const { runId } = answer.structuredContent as { runId: string };
  expect(await readRun(runId)).toMatchObject({ state: 'completed', attempt: 2 });
});

it('records a workflow run as failed when the store refuses its result', async () => {
  const answer = await callTool('execute_workflow', { name: 'month-end' });

  expect(answer).toMatchObject({ isError: true, _meta: { code: 'JOB_RESULT_NOT_KEPT' } });
  const status = await callTool('get_workflow_status', { runId: runIdIn(answer) });
  expect(status.structuredContent).toMatchObject({
    state: 'failed',
    stepResults: { report: { state: 'completed' } },
  });
  expect(JSON.stringify(status)).not.toContain('rrr');
});
