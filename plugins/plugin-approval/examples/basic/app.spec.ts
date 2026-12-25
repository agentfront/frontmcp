import 'reflect-metadata';

import { FrontMcpInstance, LogLevel, type DirectMcpServer } from '@frontmcp/sdk';

import { HelpDeskApp } from './app';

describe('the basic example', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    // The example's app on a server in this process, without a port
    server = await FrontMcpInstance.createDirect({
      info: { name: 'approval-example', version: '1.0.0' },
      apps: [HelpDeskApp],
      elicitation: { enabled: true },
      logging: { level: LogLevel.Off },
    });
  });

  afterEach(async () => {
    await server.dispose();
  });

  /** A client of `sub`, whose user answers every question with `allow`. */
  function client(sub: string, allow: boolean) {
    return server.connect({
      session: { id: `session-${sub}`, user: { sub } },
      capabilities: { elicitation: {} },
      onElicitation: () => ({ action: 'accept', content: { allow } }),
    });
  }

  it('refuses the tool until the user approves it', async () => {
    const alice = await client('alice', true);

    await expect(alice.callTool('delete_ticket', { id: 'T-1' })).resolves.toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('Call approve_delete first') }],
    });

    await alice.callTool('approve_delete');
    await expect(alice.callTool('delete_ticket', { id: 'T-1' })).resolves.toMatchObject({
      structuredContent: { id: 'T-1', deleted: true },
    });
  });

  it('records nothing when the user says no', async () => {
    const alice = await client('alice', false);

    await expect(alice.callTool('approve_delete')).resolves.toMatchObject({ structuredContent: { approved: false } });
    await expect(alice.callTool('delete_ticket', { id: 'T-1' })).resolves.toMatchObject({ isError: true });
  });

  it('gives no caller the approval of another', async () => {
    const alice = await client('alice', true);
    const bob = await client('bob', true);
    await alice.callTool('approve_delete');

    await expect(bob.callTool('delete_ticket', { id: 'T-1' })).resolves.toMatchObject({ isError: true });
  });
});
