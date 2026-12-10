// The same one-tool server on the official MCP SDK: node official-server.cjs stdio | http <port>
const { createServer } = require('node:http');

const { McpServer } = require('@modelcontextprotocol/server');
const { z } = require('zod');

const server = new McpServer({ name: 'footprint', version: '1.0.0' });
server.registerTool(
  'add',
  { description: 'Add two numbers', inputSchema: z.object({ a: z.number(), b: z.number() }) },
  async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }),
);

const [transport, port] = process.argv.slice(2);
if (transport === 'stdio') {
  const { StdioServerTransport } = require('@modelcontextprotocol/server/stdio');
  server.connect(new StdioServerTransport());
} else {
  const { NodeStreamableHTTPServerTransport } = require('@modelcontextprotocol/node');
  const http = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() });
  server.connect(http).then(() => {
    createServer((request, response) => http.handleRequest(request, response)).listen(Number(port), '127.0.0.1');
  });
}
