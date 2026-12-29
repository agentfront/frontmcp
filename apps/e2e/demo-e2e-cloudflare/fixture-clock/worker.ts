// A Worker with a clock: a duty, a job and a scheduled workflow in D1 or a Durable Object, as STORE_TYPE says.
import 'reflect-metadata';

import { env } from 'cloudflare:workers';

import { createEdgeMcp } from '@frontmcp/edge';
import { App, Duty, FrontMcpContextStorage, Job, JobContext, Tool, ToolContext, Workflow, z } from '@frontmcp/sdk';
import { createStorage } from '@frontmcp/utils';

const { STORE_TYPE: type } = env as unknown as { STORE_TYPE: 'cloudflare-d1' | 'cloudflare-durable-object' };

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const openStorage = () => createStorage({ type, fallback: 'error' });

@Duty({ name: 'count-orders', every: 3_600_000, scope: 'cluster' })
class CountOrdersDuty {
  async run() {
    const bindings = new FrontMcpContextStorage().getStore()?.platformEnv as { STORE_TYPE?: string } | undefined;
    await wait(200);
    await (await openStorage()).incr(`count-orders:${bindings?.STORE_TYPE}`);
  }
}

@Job({
  name: 'transcode',
  description: 'Waits, and counts its cleanups',
  inputSchema: { ms: z.number() },
  outputSchema: {},
  cleanup: async () => void (await (await openStorage()).incr('cleanups')),
})
class TranscodeJob extends JobContext {
  async execute({ ms }: { ms: number }) {
    await wait(ms);
    return {};
  }
}

@Job({
  name: 'send-digest',
  description: 'Counts the digests sent as the role of the schedule, and to whom',
  inputSchema: { to: z.string() },
  outputSchema: {},
  permissions: [{ action: 'execute', roles: ['schedule:digest'] }],
})
class SendDigestJob extends JobContext {
  async execute({ to }: { to: string }) {
    await (await openStorage()).incr(`digests:${to}`);
    return {};
  }
}

@Workflow({
  name: 'digest',
  description: 'Sends the digest every ten seconds',
  trigger: 'schedule',
  schedule: { cron: '*/10 * * * * *', input: { to: 'team' } },
  inputSchema: { to: z.string() },
  steps: [{ id: 'send', jobName: 'send-digest', input: (_steps, { to }) => ({ to }) }],
})
class DigestWorkflow {}

@Job({ name: 'send-digest', description: 'Counts the digests of the archive', inputSchema: {}, outputSchema: {} })
class SendArchiveDigestJob extends JobContext {
  async execute() {
    await (await openStorage()).incr('digests:archive');
    return {};
  }
}

@Workflow({
  name: 'digest',
  description: 'The workflow of another app, with the same name and times',
  trigger: 'schedule',
  schedule: { cron: '*/10 * * * * *' },
  steps: [{ id: 'send', jobName: 'send-digest' }],
})
class ArchiveDigestWorkflow {}

@App({
  id: 'archive',
  name: 'archive',
  jobs: [SendArchiveDigestJob],
  workflows: [ArchiveDigestWorkflow],
  standalone: true,
})
class ArchiveApp {}

@Tool({
  name: 'work_done',
  description: 'How often the duty ran, the job was cleaned up and the digest was sent',
  inputSchema: {},
  outputSchema: { duty: z.number(), cleanups: z.number(), digests: z.number(), archiveDigests: z.number() },
})
class WorkDoneTool extends ToolContext {
  async execute() {
    const counters = [`count-orders:${type}`, 'cleanups', 'digests:team', 'digests:archive'];
    const [duty, cleanups, digests, archiveDigests] = (await (await openStorage()).mget(counters)).map(Number);
    return { duty, cleanups, digests, archiveDigests };
  }
}

@App({
  id: 'cf-clock-app',
  name: 'cf-clock-app',
  providers: [CountOrdersDuty],
  jobs: [TranscodeJob, SendDigestJob],
  workflows: [DigestWorkflow],
  tools: [WorkDoneTool],
})
class CfClockApp {}

const mcp = createEdgeMcp({
  info: { name: 'cf-clock-fixture', version: '1.0.0' },
  apps: [CfClockApp, ArchiveApp],
  http: { entryPath: '/mcp' },
  auth: { mode: 'static', tokens: ['desk-key'] },
  tasks: { enabled: false },
  jobs: { enabled: true, store: { type } },
  clock: { store: { type } },
  runs: {},
});

export default mcp;
export const FrontMcpStore = mcp.StorageDurableObject;
export const FrontMcpRun = mcp.RunDurableObject;
