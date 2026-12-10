/**
 * `McpClientConnection.client` is typed `McpRemoteClient`, declared in the SDK, so that the SDK's types resolve without
 * `@modelcontextprotocol/client`, an optional peer (BC2-163). The type assertions below fail the `typecheck` target
 * when the MCP client stops being one.
 */
import { Client } from '@frontmcp/protocol/client';

import { type McpClientConnection, type McpRemoteClient } from '../mcp-client.types';
import { McpStatelessClientAdapter, type RemoteClientLike } from '../mcp-stateless-client.adapter';

type AssertTrue<T extends true> = T;
type Assignable<From, To> = [From] extends [To] ? true : false;

type _ClientIsRemoteClient = AssertTrue<Assignable<Client, McpRemoteClient>>;
type _ConnectionHoldsIt = AssertTrue<Assignable<McpClientConnection['client'], McpRemoteClient>>;
// The client of a 2026-07-28 remote has every method, with its results typed `unknown`
type _AdapterHasEveryMethod = AssertTrue<Assignable<keyof McpRemoteClient, keyof RemoteClientLike>>;

describe('McpRemoteClient', () => {
  it('is what the MCP client and the client of a 2026-07-28 remote both implement', () => {
    const client: McpRemoteClient = new Client({ name: 'remote-client-types', version: '1.0.0' });
    const adapter = new McpStatelessClientAdapter({ url: 'https://remote.example.com/mcp' });

    const methods: Array<keyof McpRemoteClient> = [
      'listTools',
      'callTool',
      'listResources',
      'readResource',
      'listResourceTemplates',
      'listPrompts',
      'getPrompt',
      'getServerCapabilities',
      'close',
    ];
    for (const method of methods) {
      expect(typeof client[method]).toBe('function');
      expect(typeof adapter[method]).toBe('function');
    }
  });
});
