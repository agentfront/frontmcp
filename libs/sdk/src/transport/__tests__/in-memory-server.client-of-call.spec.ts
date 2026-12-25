/** A call of an in-process client goes by what that client declared, also while another one has its session. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { ElicitRequestSchema, type McpServer } from '@frontmcp/protocol';
import { Client } from '@frontmcp/protocol/client';

import { App, LogLevel, Tool, ToolContext } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { createInMemoryServer } from '../in-memory-server';

@Tool({ name: 'confirm', inputSchema: {} })
class ConfirmTool extends ToolContext {
  async execute() {
    const calledBy = this.clientInfo?.name;
    const { status } = await this.elicit('Import the orders?', z.object({ sure: z.boolean() }));
    return { calledBy, status };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ConfirmTool] })
class DeskApp {}

/** What a client says it can do: answer questions, or nothing */
type Declared = { elicitation?: Record<string, never> };

describe('a call of an in-process client while a client over a network has its session', () => {
  it.each<[string, Declared, Declared, number]>([
    ['asks the client that can answer', { elicitation: {} }, {}, 1],
    ['asks no client that declared it cannot', {}, { elicitation: {} }, 0],
  ])('%s', async (_what, declared, declaredOverNetwork, questions) => {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'client-of-call', version: '1.0.0' },
      apps: [DeskApp],
      elicitation: { enabled: true },
      logging: { level: LogLevel.Off },
    });
    const scope = instance.getScopes()[0] as Scope;
    const authInfo = { token: 'token-of-ada', user: { iss: 'https://idp.example', sub: 'ada' } };
    const server = await createInMemoryServer(scope, { sessionId: 'desk-session', authInfo });
    const client = new Client({ name: 'desk', version: '1.0.0' }, { capabilities: declared });
    const asked = jest.fn(async () => ({ action: 'accept' as const, content: { sure: true } }));
    if (declared.elicitation) client.setRequestHandler(ElicitRequestSchema, asked);
    await client.connect(server.clientTransport);
    const network = { notification: jest.fn().mockResolvedValue(undefined), request: jest.fn() };
    scope.notifications.registerServer('desk-session', network as never as McpServer);
    scope.notifications.setClientCapabilities('desk-session', declaredOverNetwork);
    scope.notifications.setClientInfo('desk-session', { name: 'browser', version: '1.0.0' });

    const result = await client.callTool({ name: 'confirm', arguments: {} });

    expect(asked).toHaveBeenCalledTimes(questions);
    expect(network.request).not.toHaveBeenCalled();
    if (questions) expect(result.structuredContent).toEqual({ calledBy: 'desk', status: 'accept' });
    else expect(JSON.stringify(result.content)).toContain('sendElicitationResult');
    await client.close();
    await server.close();
    await scope.dispose();
  });
});
