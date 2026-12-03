/**
 * `ctx.get(token)` in a hook finds the providers of the app that owns the entry the run serves, after the
 * run's own and the server's: a server provider registered under the same token still wins.
 */
import 'reflect-metadata';

import { App, FlowHooksOf, LogLevel, Plugin, Provider, Tool, ToolContext, type FlowCtxOf } from '../../common';
import { type DirectMcpServer } from '../../direct/direct.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const ToolHook = FlowHooksOf('tools:call-tool');

@Provider({ name: 'TicketStore' })
class TicketStore {
  readonly owner: string = 'desk';
}

abstract class Region {
  abstract readonly name: string;
}

const seen: Array<Record<string, unknown>> = [];

@Plugin({ name: 'provider-probe' })
class ProviderProbe {
  @ToolHook.Will('execute')
  readProviders(ctx: FlowCtxOf<'tools:call-tool'>) {
    let store: string | undefined;
    try {
      store = ctx.get(TicketStore).owner;
    } catch {
      store = undefined;
    }
    seen.push({ tool: ctx.toolName, store, region: ctx.get(Region).name });
  }
}

@Tool({ name: 'open_tickets', inputSchema: {} })
class OpenTicketsTool extends ToolContext {
  async execute() {
    return 'none';
  }
}

@Tool({ name: 'server_status', inputSchema: {} })
class ServerStatusTool extends ToolContext {
  async execute() {
    return 'up';
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [OpenTicketsTool],
  providers: [TicketStore, { provide: Region, name: 'Region', useValue: { name: 'app' } }],
})
class DeskApp {}

describe('ctx.get() in a hook', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'flow-get-app-providers', version: '1.0.0' },
      apps: [DeskApp],
      tools: [ServerStatusTool],
      plugins: [ProviderProbe],
      providers: [{ provide: Region, name: 'Region', useValue: { name: 'server' } }],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  beforeEach(() => {
    seen.length = 0;
  });

  it("finds a provider of the app whose tool the call runs, and keeps the server's for a shared token", async () => {
    await server.callTool('open_tickets', {});

    expect(seen).toEqual([{ tool: 'open_tickets', store: 'desk', region: 'server' }]);
  });

  it('does not find an app provider for a tool outside every app', async () => {
    await server.callTool('server_status', {});

    expect(seen).toEqual([{ tool: 'server_status', store: undefined, region: 'server' }]);
  });
});
