// The Node.js transport (`IncomingMessage`/`ServerResponse` on top of the web-standard one) is FrontMCP's own, so no
// install needs @modelcontextprotocol/node and hono
export { NodeStreamableHTTPServerTransport as StreamableHTTPServerTransport } from './mcp-sdk/node-streamable-http';
export {
  WebStandardStreamableHTTPServerTransport,
  type EventStore,
  type EventId,
  type StreamId,
} from '@modelcontextprotocol/server';
