/**
 * A `tools/call` an authorities rule refuses answers with an error result, not a JSON-RPC error. Its `_meta`
 * carries the scopes `authorities.scopeMapping` says would grant the call, as a refused `resources/read` or
 * `prompts/get` carries them in its error's `data`.
 */
import 'reflect-metadata';

import { createTestFetchServer, rpc20260728 } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';

@Tool({ name: 'close_ticket', inputSchema: {}, authorities: { roles: { any: ['admin'] } } })
class CloseTicketTool extends ToolContext {
  async execute() {
    return { closed: true };
  }
}

@Tool({ name: 'archive_ticket', inputSchema: {}, authorities: { roles: { any: ['archivist'] } } })
class ArchiveTicketTool extends ToolContext {
  async execute() {
    return { archived: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [CloseTicketTool, ArchiveTicketTool] })
class DeskApp {}

const config: FrontMcpConfigInput = {
  info: { name: 'required-scopes', version: '1.0.0' },
  apps: [DeskApp],
  authorities: { claimsMapping: { roles: 'roles' }, scopeMapping: { roles: { admin: ['tickets:admin'] } } },
};

describe('a tools/call an authorities rule refuses', () => {
  const servers: Array<Awaited<ReturnType<typeof createTestFetchServer>>> = [];

  afterAll(async () => {
    await disposeServers(servers);
  });

  it('carries the scopes scopeMapping names in its result _meta', async () => {
    const server = await createTestFetchServer(config);
    servers.push(server);

    const { message } = await rpc20260728(server.handler, 'tools/call', { name: 'close_ticket', arguments: {} });
    const result = message.result as { isError?: boolean; _meta?: Record<string, unknown> };

    expect(result.isError).toBe(true);
    expect(result._meta).toMatchObject({ code: 'AUTHORITY_DENIED', requiredScopes: ['tickets:admin'] });
  });

  it('answers a refusal scopeMapping maps nothing for as an unknown tool: the caller cannot act on it (#1704)', async () => {
    const server = await createTestFetchServer(config);
    servers.push(server);

    const { message } = await rpc20260728(server.handler, 'tools/call', { name: 'archive_ticket', arguments: {} });

    expect(message.result).toBeUndefined();
    expect(message.error).toMatchObject({ code: -32602, data: { code: 'TOOL_NOT_FOUND' } });
    expect(message.error?.['data']).not.toHaveProperty('requiredScopes');
  });
});
