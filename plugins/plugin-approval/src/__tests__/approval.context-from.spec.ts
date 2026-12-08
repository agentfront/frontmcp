/**
 * `contextFrom`: the context a call runs in, mapped from its caller's verified claims, so `preApprovedContexts` and
 * `grantContextApproval()` work with every auth mode. The call's arguments never set it.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import {
  App,
  FrontMcpInstance,
  LogLevel,
  STATELESS_SESSION_ID,
  Tool,
  ToolContext,
  type DirectAuthContext,
  type DirectMcpServer,
} from '@frontmcp/sdk';

import { ApprovalPlugin, type ApprovalContextResolver } from '../index';

const STAGING = { type: 'org', identifier: 'acme-staging' };
const ran: string[] = [];

@Tool({
  name: 'deploy',
  inputSchema: { service: z.string(), context: z.unknown().optional() },
  approval: { required: true, preApprovedContexts: [STAGING] },
})
class DeployTool extends ToolContext {
  async execute({ service }: { service: string }) {
    ran.push(service);
    return { deployed: service };
  }
}

@Tool({ name: 'publish', inputSchema: { service: z.string() }, approval: { required: true } })
class PublishTool extends ToolContext {
  async execute({ service }: { service: string }) {
    ran.push(`publish:${service}`);
    return { published: service };
  }
}

@Tool({ name: 'approve_publish_for_org', inputSchema: { org: z.string() } })
class ApprovePublishForOrgTool extends ToolContext {
  async execute({ org }: { org: string }) {
    await this.approval.grantContextApproval('ops.publish', { type: 'org', identifier: org });
    return { approved: org };
  }
}

const orgOf: ApprovalContextResolver = ({ user }) =>
  typeof user?.['org'] === 'string' ? { type: 'org', identifier: user['org'] } : undefined;

async function createServer(contextFrom: ApprovalContextResolver): Promise<DirectMcpServer> {
  @App({
    id: 'ops',
    name: 'Ops',
    plugins: [ApprovalPlugin.init({ contextFrom })],
    tools: [DeployTool, PublishTool, ApprovePublishForOrgTool],
  })
  class OpsApp {}
  return FrontMcpInstance.createDirect({
    info: { name: 'approval-context-from', version: '1.0.0' },
    apps: [OpsApp],
    logging: { level: LogLevel.Off },
  });
}

const caller = (sub: string, org?: string): DirectAuthContext => ({
  sessionId: STATELESS_SESSION_ID,
  user: { sub, ...(org && { org }) },
});

const call = (server: DirectMcpServer, name: string, args: Record<string, unknown>, authContext: DirectAuthContext) =>
  server.callTool(name, args, { authContext });

/** An in-process call answers as an HTTP client sees it: an `isError` result with the error's code. */
const approvalRequired = expect.objectContaining({
  isError: true,
  _meta: expect.objectContaining({ code: 'APPROVAL_REQUIRED' }),
});

describe('ApprovalPlugin contextFrom', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    ran.length = 0;
    server = await createServer(orgOf);
  });

  afterEach(async () => {
    await server.dispose();
  });

  it('runs a tool without a prompt in a pre-approved context the claims map to', async () => {
    await call(server, 'deploy', { service: 'api' }, caller('alice', 'acme-staging'));

    expect(ran).toEqual(['api']);
  });

  it('asks for approval in another context, and when the arguments name the pre-approved one', async () => {
    const other = await call(server, 'deploy', { service: 'api' }, caller('alice', 'acme-prod'));
    const claimed = await call(server, 'deploy', { service: 'api', context: STAGING }, caller('bob'));

    expect(other).toEqual(approvalRequired);
    expect(claimed).toEqual(approvalRequired);
    expect(ran).toEqual([]);
  });

  it("lets the caller's grantContextApproval() run its calls in that context only", async () => {
    const granted = await call(server, 'approve_publish_for_org', { org: 'acme-prod' }, caller('carol', 'acme-prod'));

    await call(server, 'publish', { service: 'web' }, caller('carol', 'acme-prod'));
    const elsewhere = await call(server, 'publish', { service: 'web' }, caller('carol', 'acme-staging'));

    expect(granted).not.toMatchObject({ isError: true });
    expect(ran).toEqual(['publish:web']);
    expect(elsewhere).toEqual(approvalRequired);
  });

  it('gives no context when the resolver throws, so the call is asked to approve', async () => {
    await server.dispose();
    server = await createServer(() => {
      throw new Error('claims unavailable');
    });

    expect(await call(server, 'deploy', { service: 'api' }, caller('alice', 'acme-staging'))).toEqual(approvalRequired);
    expect(ran).toEqual([]);
  });
});
