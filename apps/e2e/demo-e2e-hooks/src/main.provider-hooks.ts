/**
 * An app whose CONTEXT-scoped provider is built by a factory and declares a hook. `STRICT_PROVIDER_HOOKS=1` sets
 * `future.strictProviderHooks`, which runs the hook.
 */
import { App, FrontMcp, LogLevel, ProviderScope, PublicMcpError, Tool, ToolContext, ToolHook } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3123', 10);

class ClosedHours {
  @ToolHook.Will('execute')
  refuse() {
    throw new PublicMcpError('The desk is closed', 'DESK_CLOSED', 403);
  }
}

@Tool({ name: 'open_desk', inputSchema: {} })
class OpenDeskTool extends ToolContext {
  async execute() {
    return { opened: true };
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [OpenDeskTool],
  providers: [
    {
      name: 'closed-hours',
      provide: ClosedHours,
      scope: ProviderScope.CONTEXT,
      inject: () => [] as const,
      useFactory: () => new ClosedHours(),
    },
  ],
})
class DeskApp {}

@FrontMcp({
  info: { name: 'Demo E2E Provider Hooks', version: '0.1.0' },
  apps: [DeskApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  future: { strictProviderHooks: process.env['STRICT_PROVIDER_HOOKS'] === '1' },
})
export default class Server {}
