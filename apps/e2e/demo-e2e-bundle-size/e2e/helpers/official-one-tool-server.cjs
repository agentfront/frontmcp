// The same one-tool server on the official MCP SDK, the baseline of the startup benchmark (#1623): node --expose-gc official-one-tool-server.cjs <port>
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');

const { NodeStreamableHTTPServerTransport } = require('@modelcontextprotocol/node');
const { McpServer } = require('@modelcontextprotocol/server');
const { z } = require('zod');

const { answerMeasureRequests } = require('./measure-on-request.cjs');

const [port] = process.argv.slice(2);
const server = new McpServer({ name: 'server-memory', version: '1.0.0' });
server.registerTool(
  'add',
  { description: 'Add two numbers', inputSchema: z.object({ a: z.number(), b: z.number() }) },
  async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }),
);
const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
server.connect(transport).then(() => {
  createServer((request, response) => transport.handleRequest(request, response)).listen(Number(port), '127.0.0.1');
});

answerMeasureRequests();
