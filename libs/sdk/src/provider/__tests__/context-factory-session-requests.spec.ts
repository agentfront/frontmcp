/**
 * A CONTEXT factory that injects `FRONTMCP_CONTEXT` is built from each request's context, also for the requests of
 * one session on an earlier protocol revision (streamable HTTP, the default `providerCaching`): an instance built
 * from the request context is never kept for the session.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { Client, StreamableHTTPClientTransport } from '@frontmcp/protocol/client';

import { App, LogLevel, ProviderScope, Tool, ToolContext, type ProviderType } from '../../common';
import { FRONTMCP_CONTEXT, type FrontMcpContext } from '../../context';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

abstract class AppRequestInfo {
  abstract readonly requestId: string;
}

abstract class ServerRequestInfo {
  abstract readonly requestId: string;
}

function requestInfoFactory(provide: typeof AppRequestInfo | typeof ServerRequestInfo): ProviderType {
  return {
    provide,
    name: provide.name,
    scope: ProviderScope.CONTEXT,
    inject: () => [FRONTMCP_CONTEXT] as const,
    useFactory: (ctx: FrontMcpContext) => ({ requestId: ctx.requestId }),
  };
}

@Tool({ name: 'request_ids', inputSchema: {} })
class RequestIdsTool extends ToolContext {
  async execute() {
    return {
      request: this.context.requestId,
      session: this.context.verifiedSessionId ?? null,
      app: this.get(AppRequestInfo).requestId,
      server: this.get(ServerRequestInfo).requestId,
    };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [RequestIdsTool], providers: [requestInfoFactory(AppRequestInfo)] })
class DeskApp {}

describe('a CONTEXT factory that injects FRONTMCP_CONTEXT, in a streamable HTTP session', () => {
  const savedSessionSecret = process.env['MCP_SESSION_SECRET'];
  let server: http.Server;
  let client: Client;

  beforeAll(async () => {
    process.env['MCP_SESSION_SECRET'] = 'context-factory-session-requests-secret';
    const handler = (await FrontMcpInstance.createHandler({
      info: { name: 'context-factory-session-requests', version: '1.0.0' },
      apps: [DeskApp],
      providers: [requestInfoFactory(ServerRequestInfo)],
      http: { entryPath: '/mcp' },
      logging: { level: LogLevel.Off },
    })) as http.RequestListener;
    server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    client = new Client({ name: 'session-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`)));
  });

  afterAll(async () => {
    await client.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    if (savedSessionSecret === undefined) delete process.env['MCP_SESSION_SECRET'];
    else process.env['MCP_SESSION_SECRET'] = savedSessionSecret;
  });

  it("is built from each request's context, not the session's first", async () => {
    const first = (await client.callTool({ name: 'request_ids', arguments: {} })).structuredContent;
    const second = (await client.callTool({ name: 'request_ids', arguments: {} })).structuredContent;

    expect(second?.['session']).toEqual(expect.any(String));
    expect(second?.['session']).toBe(first?.['session']);
    expect(second?.['request']).not.toBe(first?.['request']);
    expect([second?.['app'], second?.['server']]).toEqual([second?.['request'], second?.['request']]);
  });
});
