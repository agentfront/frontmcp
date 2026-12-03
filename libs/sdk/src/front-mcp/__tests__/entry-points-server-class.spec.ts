/**
 * Every entry point takes a `@FrontMcp`-decorated class, as `connect()` and `runStdio()` do, besides the config
 * object: `createDirect(MyServer)` is the example its JSDoc gives. A class without the decorator fails with an
 * error naming the entry point.
 */
import 'reflect-metadata';

import { App, FrontMcp, LogLevel, Tool, ToolContext } from '../../common';
import { InternalMcpError } from '../../errors';
import { FrontMcpInstance } from '../front-mcp';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

@FrontMcp({
  info: { name: 'entry-points-class', version: '1.0.0' },
  apps: [DeskApp],
  serve: false,
  logging: { level: LogLevel.Off },
})
class DeskServer {}

describe('entry points given a @FrontMcp class', () => {
  it('createDirect() serves the class', async () => {
    const server = await FrontMcpInstance.createDirect(DeskServer);
    try {
      expect((await server.listTools()).tools.map((tool) => tool.name)).toContain('ping');
    } finally {
      await server.dispose();
    }
  });

  it('createForGraph() builds the class', async () => {
    const instance = await FrontMcpInstance.createForGraph(DeskServer);
    try {
      expect(instance.getScopes().length).toBeGreaterThan(0);
    } finally {
      await instance.shutdown();
    }
  });

  it('createFetchHandler() answers for the class', async () => {
    const handler = await FrontMcpInstance.createFetchHandler(DeskServer);

    expect(typeof handler).toBe('function');
  });

  it.each(['createDirect', 'createForGraph', 'createFetchHandler', 'bootstrap'] as const)(
    '%s() refuses a class without @FrontMcp() and names itself',
    async (entryPoint) => {
      class NotDecorated {}

      const error = await (FrontMcpInstance[entryPoint] as (input: unknown) => Promise<unknown>)(NotDecorated).catch(
        (e: unknown) => e,
      );

      expect(error).toBeInstanceOf(InternalMcpError);
      expect((error as Error).message).toBe(
        `${entryPoint}() received a class without @FrontMcp() metadata. Pass a @FrontMcp-decorated class, ` +
          'or the same config object you pass to @FrontMcp().',
      );
    },
  );
});
