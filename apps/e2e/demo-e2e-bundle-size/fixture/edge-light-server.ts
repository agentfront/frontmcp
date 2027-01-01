import { CodeCallPlugin } from '@frontmcp/plugin-codecall';
import { RememberPlugin } from '@frontmcp/plugin-remember';
import { app, FrontMcp, FrontMcpInstance, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '@frontmcp/sdk';

class RememberColourTool extends ToolContext {
  async execute() {
    await this.remember.set('colour', 'teal', { scope: 'global' });
    return (await this.remember.get('colour', { scope: 'global' })) ?? 'nothing';
  }
}
Tool({ name: 'remember-colour', description: 'Remember a colour and read it back', inputSchema: {} })(
  RememberColourTool,
);

const auth = { public: { mode: 'public' }, local: { mode: 'local', login: { unverified: true } } } as const;
const plugins = { remember: [RememberPlugin.init({ type: 'memory' })], codecall: [CodeCallPlugin.init({})] };

/** The server as a Next.js route of the edge runtime makes it. */
export function serve(mode: keyof typeof auth, plugin: keyof typeof plugins) {
  const tools = plugin === 'remember' ? [RememberColourTool] : [];
  return FrontMcpInstance.createFetchHandler({
    info: { name: 'edge-light', version: '1.0.0' },
    apps: [app({ id: 'desk', name: 'Desk', tools, plugins: plugins[plugin] })],
    auth: auth[mode],
    logging: { level: LogLevel.Warn },
  } as FrontMcpConfigInput);
}

/** The same route with a decorated class, which names no log level. */
export function serveClass() {
  class DeskServer {}
  FrontMcp({
    info: { name: 'edge-light', version: '1.0.0' },
    apps: [app({ id: 'desk', name: 'Desk', tools: [RememberColourTool], plugins: plugins.remember })],
    auth: auth.public,
  })(DeskServer);
  return FrontMcpInstance.createFetchHandler(DeskServer);
}
