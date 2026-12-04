/**
 * 2.0 (BC2-045): a tool name longer than the 128 characters MCP allows stops startup.
 */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

describe('tool name length', () => {
  function serverWithToolNamed(name: string): FrontMcpConfigInput {
    @Tool({ name, inputSchema: {} })
    class LongTool extends ToolContext {
      async execute() {
        return {};
      }
    }
    @App({ id: 'long', name: 'Long', tools: [LongTool] })
    class LongApp {}
    return { info: { name: 'tool-name-length', version: '1.0.0' }, apps: [LongApp], logging: { level: LogLevel.Off } };
  }

  it('serves a tool name of 128 characters', async () => {
    const server = await FrontMcpInstance.createDirect(serverWithToolNamed('t'.repeat(128)));
    const { tools } = await server.listTools();
    await server.dispose();

    expect(tools.map((tool) => tool.name)).toEqual(['t'.repeat(128)]);
  });

  it('stops startup for a tool name of 129 characters, naming the limit and the fix', async () => {
    await expect(FrontMcpInstance.createDirect(serverWithToolNamed('t'.repeat(129)))).rejects.toThrow(
      /is 129 characters long; MCP allows at most 128\. Shorten the tool's name, or give its App\.esm\(\) \/ App\.remote\(\) app a shorter `namespace`/,
    );
  });
});
