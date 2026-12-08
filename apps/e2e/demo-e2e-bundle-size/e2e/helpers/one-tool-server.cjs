// A one-tool FrontMCP server over Streamable HTTP, measured over IPC (#948): node --expose-gc one-tool-server.cjs <sdkEntry> <port>
const { answerMeasureRequests } = require('./measure-on-request.cjs');

const [sdkEntry, port] = process.argv.slice(2);
const { App, FrontMcp, LogLevel, Tool, ToolContext, z } = require(sdkEntry);

class AddTool extends ToolContext {
  async execute({ a, b }) {
    return { content: [{ type: 'text', text: String(a + b) }] };
  }
}
Tool({ name: 'add', description: 'Add two numbers', inputSchema: { a: z.number(), b: z.number() } })(AddTool);
class MemoryApp {}
App({ name: 'memory', tools: [AddTool] })(MemoryApp);
class Server {}
FrontMcp({
  info: { name: 'server-memory', version: '1.0.0' },
  apps: [MemoryApp],
  logging: { level: LogLevel.Warn },
  http: { port: Number(port) },
  auth: { mode: 'public' },
})(Server);

answerMeasureRequests();
