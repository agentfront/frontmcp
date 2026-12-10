// The `require` variant of `#mcp-streamable-http`: each transport loads its MCP SDK module the first time it is read.
Object.defineProperties(exports, {
  StreamableHTTPServerTransport: {
    enumerable: true,
    get: () => require('./mcp-sdk/node-streamable-http').NodeStreamableHTTPServerTransport,
  },
  WebStandardStreamableHTTPServerTransport: {
    enumerable: true,
    get: () => require('@modelcontextprotocol/server').WebStandardStreamableHTTPServerTransport,
  },
});
