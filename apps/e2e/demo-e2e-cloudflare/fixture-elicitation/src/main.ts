import 'reflect-metadata';

import { App, FrontMcp, LoopbackTokenAuth, questionSubjectOf, Tool, ToolContext, z } from '@frontmcp/sdk';

/** The signing keys of the identity provider, which the e2e spec gives as a variable of the Worker. */
const providerKeys = JSON.parse(process.env['FIXTURE_JWKS'] ?? '{"keys":[]}');

/** Where the questions are kept: the e2e spec runs the Worker on each store. */
const storage =
  process.env['FIXTURE_STORE'] === 'cloudflare-durable-object'
    ? { type: 'cloudflare-durable-object' as const }
    : { type: 'cloudflare-d1' as const };

const approval = z.object({ approve: z.boolean() });

@Tool({ name: 'confirm', description: 'Ask the client', inputSchema: {} })
class ConfirmTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Go on?', approval, { ttl: 20_000 });
    return { status: answer.status, approved: answer.content?.approve ?? null };
  }
}

@Tool({
  name: 'approve_deploy',
  description: 'Ask a question that waits in the store',
  inputSchema: { version: z.string(), waitMs: z.number().default(500), keepMs: z.number().default(600_000) },
})
class ApproveDeployTool extends ToolContext {
  async execute({ version, waitMs, keepMs }: { version: string; waitMs: number; keepMs: number }) {
    const answer = await this.elicit(`Deploy ${version}?`, approval, {
      ttl: waitMs,
      persist: { key: `deploy-${version}`, ttlMs: keepMs },
    });
    return { status: answer.status, approved: answer.content?.approve ?? null };
  }
}

@Tool({ name: 'inbox_code', description: 'A sign-in code for the inbox of the caller', inputSchema: {} })
class InboxCodeTool extends ToolContext {
  async execute() {
    const subject = questionSubjectOf(this.tryGetContext()?.authInfo);
    return { subject, ...(await this.get(LoopbackTokenAuth).issueCode({ subject })) };
  }
}

@App({ id: 'cf-elicitation-app', name: 'cf-elicitation-app', tools: [ConfirmTool, ApproveDeployTool, InboxCodeTool] })
class CfElicitationApp {}

@FrontMcp({
  info: { name: 'cf-elicitation-fixture', version: '1.0.0' },
  apps: [CfElicitationApp],
  http: { entryPath: '/mcp', auth: { people: 'loopback-token' } },
  tasks: { enabled: false },
  auth: {
    mode: 'transparent',
    provider: 'https://idp.example.com',
    providerConfig: { jwks: providerKeys },
    requireAudience: false,
    tenant: 'org_id',
  },
  elicitation: { enabled: true, persistent: { storage } },
})
class CfElicitationServer {}

export default CfElicitationServer;
