import { RememberPlugin } from '@frontmcp/plugin-remember';
import { app, FrontMcpInstance, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '@frontmcp/sdk';

class RememberColourTool extends ToolContext {
  async execute() {
    await this.remember.set('colour', 'teal', { scope: 'global' });
    return (await this.remember.get('colour', { scope: 'global' })) ?? 'nothing';
  }
}
Tool({ name: 'remember-colour', description: 'Remember a colour and read it back', inputSchema: {} })(
  RememberColourTool,
);

/** The server as a Next.js route of the edge runtime makes it. */
export function serve() {
  const plugins = [RememberPlugin.init({ type: 'memory' })];
  return FrontMcpInstance.createFetchHandler({
    info: { name: 'edge-light', version: '1.0.0' },
    apps: [app({ id: 'desk', name: 'Desk', tools: [RememberColourTool], plugins })],
    auth: { mode: 'public' },
    logging: { level: LogLevel.Warn },
  } as FrontMcpConfigInput);
}
