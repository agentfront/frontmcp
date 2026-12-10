// One-tool FrontMCP server of the footprint benchmark: node frontmcp-server.cjs stdio | http <port>
const { App, FrontMcp, FrontMcpInstance, LogLevel, Tool, ToolContext, z } = require('@frontmcp/sdk');

class AddTool extends ToolContext {
  async execute({ a, b }) {
    return { content: [{ type: 'text', text: String(a + b) }] };
  }
}
Tool({ name: 'add', description: 'Add two numbers', inputSchema: { a: z.number(), b: z.number() } })(AddTool);
class CalcApp {}
App({ id: 'calc', name: 'Calculator', tools: [AddTool] })(CalcApp);

const [transport, port] = process.argv.slice(2);
const config = {
  info: { name: 'footprint', version: '1.0.0' },
  apps: [CalcApp],
  logging: { level: LogLevel.Warn },
  auth: { mode: 'public' },
};
if (transport === 'stdio') {
  FrontMcpInstance.runStdio(config);
} else {
  class Server {}
  FrontMcp({ ...config, http: { port: Number(port) } })(Server);
}
