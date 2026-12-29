// A decorated server whose background runs `frontmcp build --target cloudflare` gives a Durable Object class.
import 'reflect-metadata';

import { App, FrontMcp, Job, JobContext, Tool, ToolContext, z } from '@frontmcp/sdk';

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

@App({ id: 'cf-runs-build-app', name: 'cf-runs-build-app', tools: [StampTool], jobs: [ReportJob] })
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
