/**
 * What the d.ts of `EntryUnavailableError`, `ToolNotConsentedError` and the authorities refusal say: `tools/call`
 * answers them, like every tool error, with an `isError: true` result carrying `_meta.code`, not a JSON-RPC -32003.
 */
import 'reflect-metadata';

import { Client } from '@frontmcp/protocol/client';

import { App, LogLevel, Tool, ToolContext } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { createInMemoryServer } from '../../transport/in-memory-server';

@Tool({ name: 'edge_only', inputSchema: {}, availableWhen: { runtime: ['edge'] } })
class EdgeOnlyTool extends ToolContext {
  async execute() {
    return 'ran';
  }
}

@App({ id: 'desk', name: 'Desk', tools: [EdgeOnlyTool] })
class DeskApp {}

it("answers a tools/call refused by availableWhen with an isError result, _meta.code 'ENTRY_UNAVAILABLE'", async () => {
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'forbidden-tool-call', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
  });
  const scope = instance.getScopes()[0] as Scope;
  const server = await createInMemoryServer(scope);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(server.clientTransport);
  try {
    const result = await client.callTool({ name: 'edge_only', arguments: {} });

    expect(result.isError).toBe(true);
    expect((result._meta as { code?: string } | undefined)?.code).toBe('ENTRY_UNAVAILABLE');
  } finally {
    await client.close();
    await server.close();
    await scope.dispose();
  }
});
