import { CodeCallPlugin, type CodeCallPluginOptionsInput } from '@frontmcp/plugin-codecall';
import { create, Tool, ToolContext, z } from '@frontmcp/sdk';

class GetUserTool extends ToolContext {
  async execute({ id }: { id: number }) {
    return { id, name: `user-${id}` };
  }
}
Tool({ name: 'users.get', description: 'Get a user', inputSchema: { id: z.number() } })(GetUserTool);

class SendMessageTool extends ToolContext {
  async execute({ to }: { to: string }) {
    return { sent: to };
  }
}
Tool({ name: 'messages.send', description: 'Send a message', inputSchema: { to: z.string() } })(SendMessageTool);

class BuildReportTool extends ToolContext {
  async execute() {
    await new Promise((resolve) => setTimeout(resolve, 900));
    return { rows: 3 };
  }
}
Tool({ name: 'reports.build', description: 'Build a report, slowly', inputSchema: {} })(BuildReportTool);

/** Start a page's server with CodeCall on these options and run one script through `codecall.execute`. */
export async function runScript(script: string, options: CodeCallPluginOptionsInput = {}): Promise<unknown> {
  const server = await create({
    info: { name: 'browser-codecall', version: '1.0.0' },
    tools: [GetUserTool, SendMessageTool, BuildReportTool],
    plugins: [CodeCallPlugin.init({ mode: 'codecall_only', ...options })],
  });
  try {
    return await server.callTool('codecall.execute', { script });
  } finally {
    await server.dispose();
  }
}
