/** `future.storesPerServer`: an approval counts at the server that recorded it, also where servers share a store. */
import 'reflect-metadata';

import { App, FrontMcpInstance, LogLevel, Tool, ToolContext, type DirectMcpServer } from '@frontmcp/sdk';
import { createMemoryStorage, type RootStorage } from '@frontmcp/utils';

import { ApprovalPlugin, type ApprovalPluginOptions } from '../index';

@Tool({ name: 'pay', inputSchema: {}, approval: { required: true } })
class PayTool extends ToolContext {
  async execute() {
    return { paid: true };
  }
}

@Tool({ name: 'always_allow', inputSchema: {} })
class AlwaysAllowTool extends ToolContext {
  async execute() {
    await this.approval.grantUserApproval('desk:pay');
    return { allowed: true };
  }
}

const NOUR = { sessionId: 'session-nour', user: { sub: 'nour' } };
let storage: RootStorage;
const servers: DirectMcpServer[] = [];

beforeEach(async () => {
  storage = createMemoryStorage();
  await storage.connect();
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
  await storage.disconnect();
});

async function startServer(name: string, storesPerServer: boolean, options: ApprovalPluginOptions = {}) {
  @App({
    id: 'desk',
    name: 'Desk',
    tools: [PayTool, AlwaysAllowTool],
    plugins: [ApprovalPlugin.init({ storageInstance: storage, ...options })],
  })
  class DeskApp {}

  const server = await FrontMcpInstance.createDirect({
    info: { name, version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    future: { storesPerServer },
  });
  servers.push(server);
  return server;
}

async function pays(server: DirectMcpServer): Promise<boolean> {
  try {
    const result = await server.callTool('pay', {}, { authContext: NOUR });
    return result.isError !== true;
  } catch {
    return false;
  }
}

it.each([
  ['only at its server with the option', true, {}, false],
  ['at each server of the store without it, as before', false, {}, true],
  ['at each server with the namespace that they set', true, { namespace: 'team-approvals' }, true],
])('counts %s', async (_label, storesPerServer, options, countsAtOther) => {
  const desk = await startServer('desk', storesPerServer, options);
  const billing = await startServer('billing', storesPerServer, options);
  expect(await pays(desk)).toBe(false);
  await desk.callTool('always_allow', {}, { authContext: NOUR });

  expect(await pays(desk)).toBe(true);
  expect(await pays(billing)).toBe(countsAtOther);
});
