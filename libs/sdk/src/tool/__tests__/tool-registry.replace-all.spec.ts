/**
 * `replaceAll(list, owner)` replaces the tools a registry owns. On the scope's registry, the tools FrontMCP registers
 * there itself under owners of their own (the job and workflow tools) stay.
 */
import 'reflect-metadata';

import { App, Job, JobContext, LogLevel, Tool, ToolContext } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

@Tool({ name: 'export_tickets', inputSchema: {} })
class ExportTicketsTool extends ToolContext {
  async execute() {
    return { csv: 'id,title\nT-1,Cannot log in' };
  }
}

@Tool({ name: 'server_status', inputSchema: {} })
class ServerStatusTool extends ToolContext {
  async execute() {
    return { up: true };
  }
}

@Tool({ name: 'enable_exports', inputSchema: {} })
class EnableExportsTool extends ToolContext {
  async execute() {
    this.scope.tools.replaceAll([ExportTicketsTool], this.scope.tools.owner);
    return { enabled: true };
  }
}

@Job({ name: 'nightly_cleanup', inputSchema: {}, outputSchema: {} })
class NightlyCleanupJob extends JobContext {
  async execute() {
    return {};
  }
}

@App({ id: 'desk', name: 'Desk', tools: [EnableExportsTool], jobs: [NightlyCleanupJob] })
class DeskApp {}

describe("replaceAll() on the scope's tools", () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'tool-registry-replace-all', version: '1.0.0' },
      apps: [DeskApp],
      tools: [ServerStatusTool],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  it("adds the tools and keeps FrontMCP's job tools, the apps' tools and the server's", async () => {
    const before = (await server.listTools()).tools.map((tool) => tool.name);
    expect(before).toEqual(expect.arrayContaining(['execute_job', 'server_status', 'enable_exports']));

    await server.callTool('enable_exports', {});
    const after = (await server.listTools()).tools.map((tool) => tool.name);

    expect(after).toEqual(expect.arrayContaining(['export_tickets', 'execute_job', 'enable_exports', 'server_status']));
    const run = await server.callTool('execute_job', { name: 'nightly_cleanup', input: {} });
    expect(run.isError).not.toBe(true);
  });
});

describe('replaceAll() with a name longer than MCP allows', () => {
  @Tool({ name: 'x'.repeat(129), inputSchema: {} })
  class OverlongTool extends ToolContext {
    async execute() {
      return {};
    }
  }

  @Tool({ name: 'swap_in_overlong', inputSchema: {} })
  class SwapInOverlongTool extends ToolContext {
    async execute() {
      const desk = this.scope.apps.getApps().find((app) => app.id === 'swap')!;
      desk.tools.replaceAll([OverlongTool], desk.tools.owner!);
      return {};
    }
  }

  @Tool({ name: 'stays', inputSchema: {} })
  class StaysTool extends ToolContext {
    async execute() {
      return { stayed: true };
    }
  }

  @App({ id: 'swap', name: 'Swap', tools: [StaysTool] })
  class SwapApp {}

  it('refuses the refresh and keeps the tools it would have replaced', async () => {
    const server = await FrontMcpInstance.createDirect({
      info: { name: 'tool-registry-replace-all-overlong', version: '1.0.0' },
      apps: [SwapApp],
      tools: [SwapInOverlongTool],
      logging: { level: LogLevel.Off },
    });
    const refused = await server.callTool('swap_in_overlong', {});
    const stays = await server.callTool('stays', {});
    const names = (await server.listTools()).tools.map((tool) => tool.name);
    await server.dispose();

    expect(refused.isError).toBe(true);
    expect(stays.structuredContent).toEqual({ stayed: true });
    expect(names).toEqual(expect.arrayContaining(['stays', 'swap_in_overlong']));
  });
});
