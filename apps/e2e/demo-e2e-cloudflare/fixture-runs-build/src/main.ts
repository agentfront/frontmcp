// A decorated server whose background runs `frontmcp build --target cloudflare` gives a Durable Object class, and a clock.
import 'reflect-metadata';

import { App, Duty, FrontMcp, Job, JobContext, Tool, ToolContext, z } from '@frontmcp/sdk';
import { createStorage, startSharedWork } from '@frontmcp/utils';

const outputSchema = { user: z.string() };

@Tool({
  name: 'stamp',
  description: 'Answers who called',
  inputSchema: {},
  outputSchema,
  execution: { taskSupport: 'required' },
})
class StampTool extends ToolContext {
  async execute() {
    return { user: String(this.context.authInfo.user?.sub) };
  }
}

@Job({ name: 'report', description: 'Answers who started it', inputSchema: {}, outputSchema })
class ReportJob extends JobContext {
  async execute() {
    return { user: String(this.context.authInfo.user?.sub) };
  }
}

const openStorage = () => createStorage({ type: 'cloudflare-d1', fallback: 'error' });

/** Begins work that requests share, and ends before it. */
@Duty({ name: 'warm-catalog', every: 3_600_000, scope: 'cluster' })
class WarmCatalogDuty {
  async run() {
    void startSharedWork(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      await (await openStorage()).incr('catalogs-warmed');
    });
  }
}

@Tool({
  name: 'catalogs_warmed',
  description: 'How often the work that the duty began has ended',
  inputSchema: {},
  outputSchema: { count: z.number() },
})
class CatalogsWarmedTool extends ToolContext {
  async execute() {
    return { count: Number(await (await openStorage()).get('catalogs-warmed')) };
  }
}

@App({
  id: 'cf-runs-build-app',
  name: 'cf-runs-build-app',
  providers: [WarmCatalogDuty],
  tools: [StampTool, CatalogsWarmedTool],
  jobs: [ReportJob],
})
class CfRunsBuildApp {}

@FrontMcp({
  info: { name: 'cf-runs-build-fixture', version: '1.0.0' },
  apps: [CfRunsBuildApp],
  http: { entryPath: '/mcp' },
  auth: { mode: 'static', tokens: ['desk-key'] },
  tasks: { enabled: true, storage: { type: 'cloudflare-d1' } },
  jobs: { enabled: true, store: { type: 'cloudflare-durable-object' } },
})
export default class CfRunsBuildServer {}
