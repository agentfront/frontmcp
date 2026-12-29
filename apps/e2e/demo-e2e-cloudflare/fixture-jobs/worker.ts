// Job runs and idempotent results kept in D1 or a Durable Object, as the STORE_TYPE variable says.
import 'reflect-metadata';

import { env } from 'cloudflare:workers';

import { createEdgeMcp } from '@frontmcp/edge';
import { App, Job, JobContext, Tool, ToolContext, z } from '@frontmcp/sdk';
import { createStorage } from '@frontmcp/utils';

const { STORE_TYPE: type, ADMISSION: admission } = env as unknown as {
  STORE_TYPE: 'cloudflare-d1' | 'cloudflare-durable-object';
  ADMISSION: { concurrency: number; memoryMb?: number; scope?: 'process' };
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

@Job({
  name: 'report',
  description: 'Waits, then answers when it began and ended',
  inputSchema: { ms: z.number() },
  outputSchema: { began: z.number(), ended: z.number() },
})
class ReportJob extends JobContext {
  async execute({ ms }: { ms: number }) {
    const began = Date.now();
    this.log(`waiting ${ms} ms`);
    await wait(ms);
    return { began, ended: Date.now() };
  }
}

@Job({
  name: 'export',
  description: 'Answers a text of the given length',
  inputSchema: { length: z.number() },
  outputSchema: { text: z.string() },
})
class ExportJob extends JobContext {
  async execute({ length }: { length: number }) {
    return { text: 'x'.repeat(length) };
  }
}

const openStorage = () => createStorage({ type, fallback: 'error' });

@Job({
  name: 'transcode',
  description: 'Keeps the id of its run, waits, and counts its cleanups',
  inputSchema: { video: z.string(), ms: z.number() },
  outputSchema: { video: z.string() },
  cleanup: async (job) => {
    await wait(300);
    const { video } = (job as TranscodeJob).input;
    await (await openStorage()).incr(`cleanups:${video}`);
  },
})
class TranscodeJob extends JobContext {
  async execute({ video, ms }: { video: string; ms: number }) {
    await (await openStorage()).set(`transcoding:${video}`, this.runId ?? '');
    await wait(ms);
    return { video };
  }
}

@Tool({
  name: 'transcoding',
  description: 'The run of a video, and how many cleanups it had',
  inputSchema: { video: z.string() },
  outputSchema: { runId: z.string(), cleanups: z.number() },
})
class TranscodingTool extends ToolContext {
  async execute({ video }: { video: string }) {
    const storage = await openStorage();
    const [runId, cleanups] = await storage.mget([`transcoding:${video}`, `cleanups:${video}`]);
    return { runId: runId ?? '', cleanups: Number(cleanups ?? 0) };
  }
}

@Tool({
  name: 'charge',
  description: 'Counts each run in the store and answers its number',
  inputSchema: { amount: z.number(), ms: z.number().default(0) },
  outputSchema: { amount: z.number(), run: z.number() },
  idempotent: { ttl: 600 },
})
class ChargeTool extends ToolContext {
  async execute({ amount, ms }: { amount: number; ms: number }) {
    const storage = await openStorage();
    const run = await storage.incr(`charges:${amount}`);
    await wait(ms);
    return { amount, run };
  }
}

@App({
  id: 'cf-jobs-app',
  name: 'cf-jobs-app',
  jobs: [ReportJob, ExportJob, TranscodeJob],
  tools: [ChargeTool, TranscodingTool],
})
class CfJobsApp {}

const mcp = createEdgeMcp({
  info: { name: 'cf-jobs-fixture', version: '1.0.0' },
  apps: [CfJobsApp],
  http: { entryPath: '/mcp' },
  auth: { mode: 'static', tokens: ['desk-key', 'other-desk-key'] },
  tasks: { enabled: false },
  jobs: { enabled: true, store: { type }, admission: { ...admission, maxWaitMs: 20_000 } },
  idempotency: { store: { type } },
});

export default mcp;
export const FrontMcpStore = mcp.StorageDurableObject;
