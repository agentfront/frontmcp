import 'reflect-metadata';

import { FrontMcpInstance, LogLevel, type DirectMcpServer } from '@frontmcp/sdk';

import { HelpDeskApp } from './app';

function caller(sub: string) {
  return { authContext: { sessionId: `session-${sub}`, user: { sub } } };
}

describe('the basic example', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    // The example's app on a server in this process, without a port
    server = await FrontMcpInstance.createDirect({
      info: { name: 'codecall-example', version: '1.0.0' },
      apps: [HelpDeskApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  it("lists CodeCall's tools in place of the app's", async () => {
    const names = (await server.listTools()).tools.map(({ name }) => name);

    expect(names).toEqual(expect.arrayContaining(['codecall.search', 'codecall.execute', 'delete_customer']));
    expect(names).not.toContain('list_my_tickets');
  });

  it('runs a script that joins the answers of two tools, as its caller', async () => {
    const script = `
      const { assignee, tickets } = await callTool('list_my_tickets', {});
      const customers = [];
      for (const { customerId } of tickets) customers.push((await callTool('get_customer', { id: customerId })).name);
      return { assignee, customers };
    `;
    const { structuredContent } = await server.callTool('codecall.execute', { script }, caller('alice'));

    expect(structuredContent).toMatchObject({
      status: 'ok',
      result: { assignee: 'alice', customers: ['Ada', 'Grace'] },
    });
  });

  it('keeps a script from the tool that is not enabled for CodeCall', async () => {
    const script = `return await callTool('delete_customer', { id: 'C-1' });`;
    const { structuredContent } = await server.callTool('codecall.execute', { script }, caller('alice'));

    expect(structuredContent).toMatchObject({ status: 'tool_error' });
  });
});
