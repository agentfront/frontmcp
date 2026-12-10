// The `require` variant of `#client`: each export loads its MCP SDK module the first time it is read, so a server never loads the client.
const CLIENT_PACKAGE = '@modelcontextprotocol/client';

// @modelcontextprotocol/client is an optional peer: a missing one fails where the client is first used, naming it
function loadClient<T>(load: () => T): T {
  try {
    return load();
  } catch (error) {
    const { code, message } = Object(error) as { code?: unknown; message?: unknown };
    const missing = code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND';
    if (missing && String(message).includes(`'${CLIENT_PACKAGE}'`)) {
      throw new Error(`The MCP client needs the ${CLIENT_PACKAGE} package: install it with npm i ${CLIENT_PACKAGE}`, {
        cause: error,
      });
    }
    throw error;
  }
}

Object.defineProperties(exports, {
  Client: {
    enumerable: true,
    get: () => loadClient(() => require('./compat-client').Client),
  },
  StreamableHTTPClientTransport: {
    enumerable: true,
    get: () => loadClient(() => require('./compat-client').StreamableHTTPClientTransport),
  },
  SSEClientTransport: {
    enumerable: true,
    get: () => loadClient(() => require('@modelcontextprotocol/client').SSEClientTransport),
  },
  StdioClientTransport: {
    enumerable: true,
    get: () => loadClient(() => require('#stdio-client').StdioClientTransport),
  },
});
