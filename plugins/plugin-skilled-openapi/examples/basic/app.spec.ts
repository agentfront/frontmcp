import 'reflect-metadata';

import { FrontMcpInstance, LogLevel, type DirectMcpServer } from '@frontmcp/sdk';

import { billingApp } from './app';
import { startBillingApi } from './billing-api';

function caller(sub: string, roles: string[]) {
  return { authContext: { sessionId: `session-${sub}`, user: { sub, roles } } };
}

describe('the basic example', () => {
  const token = crypto.randomUUID();
  let api: Awaited<ReturnType<typeof startBillingApi>>;
  let server: DirectMcpServer;

  beforeAll(async () => {
    api = await startBillingApi(token);
    // The example's app on a server in this process, without a port
    server = await FrontMcpInstance.createDirect({
      info: { name: 'skilled-openapi-example', version: '1.0.0' },
      apps: [billingApp(api.url, token)],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await server.dispose();
    await api.close();
  });

  it('lists four tools, whatever the API has', async () => {
    const names = (await server.listTools()).tools.map(({ name }) => name).sort();

    expect(names).toEqual(['execute_action', 'load_skill', 'run_workflow', 'search_skill']);
  });

  it('runs an action with the credential of the server', async () => {
    const plans = await server.callTool('execute_action', { actionId: 'listPlans' }, caller('bob', []));

    expect(plans.structuredContent).toEqual({ plans: ['free', 'pro'] });
    expect(JSON.stringify(plans)).not.toContain(token);
  });

  it('runs a protected action only for a caller with its role', async () => {
    const action = { actionId: 'getInvoice', input: { id: 'INV-1' } };
    const alice = await server.callTool('execute_action', action, caller('alice', ['billing']));
    const bob = await server.callTool('execute_action', action, caller('bob', []));

    expect(alice.structuredContent).toEqual({ id: 'INV-1', status: 'paid' });
    expect(bob).toMatchObject({ isError: true, structuredContent: { ok: false, status: 0 } });
  });

  it('does not start without a token', () => {
    expect(() => billingApp(api.url, undefined)).toThrow('Set BILLING_API_TOKEN');
  });
});
