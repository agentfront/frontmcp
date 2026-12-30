/**
 * Without a `namespace` of the host, each server keeps its approvals in one that names it. A tool that was denied in the
 * shared namespace of 1.x is asked about again, also in a pre-approved context.
 */
import 'reflect-metadata';

import {
  App,
  FrontMcpInstance,
  LogLevel,
  STATELESS_SESSION_ID,
  Tool,
  ToolContext,
  type DirectMcpServer,
} from '@frontmcp/sdk';
import { createRootStorage, MemoryStorageAdapter } from '@frontmcp/utils';

import { ApprovalPlugin, ApprovalScope, ApprovalState, type ApprovalPluginOptions } from '../index';

const STAGING = { type: 'org', identifier: 'staging' };

@Tool({ name: 'wipe', inputSchema: {}, approval: { required: true } })
class WipeTool extends ToolContext {
  async execute() {
    return { ran: 'wipe' };
  }
}

@Tool({ name: 'deploy', inputSchema: {}, approval: { required: true, preApprovedContexts: [STAGING] } })
class DeployTool extends ToolContext {
  async execute() {
    return { ran: 'deploy' };
  }
}

@Tool({ name: 'approve', inputSchema: {} })
class ApproveTool extends ToolContext {
  async execute() {
    await this.approval.grantUserApproval('ops.wipe');
    await this.approval.grantUserApproval('ops.deploy');
    return { approved: true };
  }
}

const ALICE = { authContext: { sessionId: STATELESS_SESSION_ID, user: { sub: 'alice' } } };
const asked = expect.objectContaining({
  isError: true,
  _meta: expect.objectContaining({ code: 'APPROVAL_REQUIRED' }),
});

describe('ApprovalPlugin for servers on one store', () => {
  let adapter: MemoryStorageAdapter;
  let servers: DirectMcpServer[];

  beforeEach(async () => {
    adapter = new MemoryStorageAdapter();
    await adapter.connect();
    servers = [];
  });

  afterEach(async () => {
    for (const server of servers) await server.dispose();
    await adapter.disconnect();
  });

  async function serve(name: string, options: Partial<ApprovalPluginOptions> = {}): Promise<DirectMcpServer> {
    @App({
      id: 'ops',
      name: 'Ops',
      plugins: [
        ApprovalPlugin.init({ storageInstance: createRootStorage(adapter), contextFrom: () => STAGING, ...options }),
      ],
      tools: [WipeTool, DeployTool, ApproveTool],
    })
    class OpsApp {}
    const server = await FrontMcpInstance.createDirect({
      info: { name, version: '1.0.0' },
      apps: [OpsApp],
      logging: { level: LogLevel.Off },
    });
    servers.push(server);
    return server;
  }

  /** A denial of `deploy` for alice, where 1.x kept it. */
  const storeEarlierDenial = (expiresAt?: number) =>
    adapter.set(
      'approval:ops.deploy:user:alice',
      JSON.stringify({
        toolId: 'ops.deploy',
        scope: ApprovalScope.USER,
        state: ApprovalState.DENIED,
        userId: 'alice',
        grantedAt: Date.now(),
        grantedBy: { source: 'user' },
        ...(expiresAt !== undefined && { expiresAt }),
      }),
    );

  it('counts an approval at the server it was given at, on each of its instances', async () => {
    const desk = await serve('desk');
    await desk.callTool('approve', {}, ALICE);

    await expect(desk.callTool('wipe', {}, ALICE)).resolves.toMatchObject({ structuredContent: { ran: 'wipe' } });
    await expect((await serve('desk')).callTool('wipe', {}, ALICE)).resolves.not.toEqual(asked);
    await expect((await serve('support')).callTool('wipe', {}, ALICE)).resolves.toEqual(asked);
  });

  it('shares approvals under a namespace of the host, exactly as it is written', async () => {
    const desk = await serve('desk', { namespace: 'approval' });
    await desk.callTool('approve', {}, ALICE);

    await expect((await serve('support', { namespace: 'approval' })).callTool('wipe', {}, ALICE)).resolves.not.toEqual(
      asked,
    );
    expect((await adapter.keys('*')).every((key) => /^approval:ops\./.test(key))).toBe(true);
  });

  it('asks about a tool denied before, in a pre-approved context too, until it is approved', async () => {
    await storeEarlierDenial();
    const desk = await serve('desk');

    await expect(desk.callTool('deploy', {}, ALICE)).resolves.toEqual(asked);
    await desk.callTool('approve', {}, ALICE);
    await expect(desk.callTool('deploy', {}, ALICE)).resolves.toMatchObject({ structuredContent: { ran: 'deploy' } });
  });

  it('runs a tool in a pre-approved context without a denial, or with an expired one', async () => {
    const desk = await serve('desk');
    await expect(desk.callTool('deploy', {}, ALICE)).resolves.not.toEqual(asked);

    await storeEarlierDenial(Date.now() - 1000);
    await expect(desk.callTool('deploy', {}, ALICE)).resolves.not.toEqual(asked);
  });
});
