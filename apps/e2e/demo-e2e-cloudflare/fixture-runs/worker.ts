// Background tasks, jobs and workflows that run in Durable Objects of their own, with their records in D1 or a Durable
// Object, as the STORE_TYPE variable says.
import 'reflect-metadata';

import { env } from 'cloudflare:workers';

import { createEdgeMcp } from '@frontmcp/edge';
import { App, Job, JobContext, Tool, ToolContext, Workflow, z } from '@frontmcp/sdk';
import { createStorage } from '@frontmcp/utils';

const { STORE_TYPE: type } = env as unknown as { STORE_TYPE: 'cloudflare-d1' | 'cloudflare-durable-object' };

const untilStopped = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('stopped'));
    });
  });

/** Counts how often the code of a call ran, in the store. */
async function countRun(key: string): Promise<number> {
  return (await createStorage({ type, fallback: 'error' })).incr(`runs:${key}`);
}

const timedOutput = { run: z.number(), began: z.number(), ended: z.number(), user: z.string() };

@Tool({
  name: 'export',
  description: 'Counts its run, waits, then answers when it began and ended',
  inputSchema: { key: z.string(), ms: z.number() },
  outputSchema: timedOutput,
  execution: { taskSupport: 'required' },
})
class ExportTool extends ToolContext {
  async execute({ key, ms }: { key: string; ms: number }) {
    const run = await countRun(key);
    const began = Date.now();
    await untilStopped(ms, this.signal);
    return { run, began, ended: Date.now(), user: String(this.context.authInfo.user?.sub) };
  }
}

@Tool({
  name: 'print',
  description: 'As export, one at a time',
  inputSchema: { key: z.string(), ms: z.number() },
  outputSchema: timedOutput,
  execution: { taskSupport: 'required' },
  concurrency: { maxConcurrent: 1, queueTimeoutMs: 20_000 },
})
class PrintTool extends ExportTool {}

@Tool({
  name: 'runs_of',
  description: 'How often the code of a call ran',
  inputSchema: { key: z.string() },
  outputSchema: { runs: z.number() },
})
class RunsOfTool extends ToolContext {
  async execute({ key }: { key: string }) {
    const storage = await createStorage({ type, fallback: 'error' });
    return { runs: Number((await storage.get(`runs:${key}`)) ?? 0) };
  }
}

@Tool({
  name: 'book',
  description: 'Asks for how many nights',
  inputSchema: { room: z.string() },
  outputSchema: { booked: z.string() },
  execution: { taskSupport: 'required' },
})
class BookTool extends ToolContext {
  async execute({ room }: { room: string }) {
    const answer = await this.elicit(`Book ${room}?`, z.object({ nights: z.number() }));
    return { booked: `${room} for ${(answer.content as { nights: number }).nights} nights` };
  }
}

@Tool({
  name: 'dump',
  description: 'Answers a text of the given length',
  inputSchema: { length: z.number() },
  outputSchema: { text: z.string() },
  execution: { taskSupport: 'required' },
})
class DumpTool extends ToolContext {
  async execute({ length }: { length: number }) {
    return { text: 'x'.repeat(length) };
  }
}

const reportInput = { key: z.string(), ms: z.number(), failures: z.number().default(0) };

@Job({
  name: 'report',
  description: 'Counts its attempts, waits, fails as often as asked, then answers the attempt',
  inputSchema: reportInput,
  outputSchema: { attempt: z.number(), user: z.string() },
  retry: { maxAttempts: 3, backoffMs: 50 },
  cleanup: async (job) => void (await countRun(`${(job.input as { key: string }).key}:cleanup`)),
})
class ReportJob extends JobContext {
  async execute({ key, ms, failures }: { key: string; ms: number; failures: number }) {
    const attempt = await countRun(key);
    this.log(`attempt ${attempt} of ${key}`);
    await untilStopped(ms, this.signal);
    if (attempt <= failures) throw new Error('the printer is off');
    return { attempt, user: String(this.context.authInfo.user?.sub) };
  }
}

@Workflow({
  name: 'month-end',
  description: 'Two reports, one after the other',
  inputSchema: { key: z.string(), ms: z.number() },
  steps: [
    { id: 'first', jobName: 'report' },
    { id: 'second', jobName: 'report', dependsOn: ['first'] },
  ],
})
class MonthEndWorkflow {}

@App({
  id: 'cf-runs-app',
  name: 'cf-runs-app',
  tools: [ExportTool, PrintTool, RunsOfTool, BookTool, DumpTool],
  jobs: [ReportJob],
  workflows: [MonthEndWorkflow],
})
class CfRunsApp {}

const mcp = createEdgeMcp({
  info: { name: 'cf-runs-fixture', version: '1.0.0' },
  apps: [CfRunsApp],
  http: { entryPath: '/mcp' },
  auth: { mode: 'static', tokens: ['desk-key', 'other-desk-key'] },
  elicitation: { enabled: true },
  tasks: { enabled: true, storage: { type }, defaultPollIntervalMs: 200 },
  jobs: { enabled: true, store: { type } },
  throttle: { enabled: true, storage: { type } },
  runs: {},
});

export default mcp;
export const FrontMcpStore = mcp.StorageDurableObject;
export const FrontMcpRun = mcp.RunDurableObject;
