// A minimal MCP server over stdio: its one tool answers with the FRONTMCP_STDIO flag it was started with.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');

const server = new McpServer({ name: 'stdio-echo', version: '1.0.0' });
server.tool('stdio-flag', async () => ({
  content: [{ type: 'text', text: `FRONTMCP_STDIO=${process.env.FRONTMCP_STDIO}` }],
}));
void server.connect(new StdioServerTransport());
