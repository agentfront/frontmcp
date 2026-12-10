// A server without @modelcontextprotocol/client still serves; connect() needs it. Loaded from the built @frontmcp/sdk.
require('reflect-metadata');
const { App, connect, create, Tool, ToolContext, z } = require('@frontmcp/sdk');

class AddTool extends ToolContext {
  async execute({ a, b }) {
    return { content: [{ type: 'text', text: String(a + b) }] };
  }
}
Tool({ name: 'add', description: 'Add two numbers', inputSchema: { a: z.number(), b: z.number() } })(AddTool);

class CalcApp {}
App({ id: 'calc', name: 'Calculator', tools: [AddTool] })(CalcApp);

const info = { name: 'optional-peers-client', version: '1.0.0' };
const run =
  process.argv[2] === 'connect'
    ? () => connect({ info, apps: [CalcApp], auth: { mode: 'public' } })
    : () => create({ info, tools: [AddTool] });

run()
  .then((server) => server.callTool('add', { a: 2, b: 3 }))
  .then(
    (result) => console.log(`called: ${result.content[0].text}`),
    (error) => console.log(`failed: ${error.constructor.name}: ${error.message}`),
  );
