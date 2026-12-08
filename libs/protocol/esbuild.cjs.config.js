// The esbuild options of the CommonJS build (build-cjs): MCP SDK imports go through #mcp-sdk/* (see esbuild.mcp-sdk.js).
const { mcpSdkImports } = require('./esbuild.mcp-sdk');

module.exports = {
  minifyWhitespace: true,
  lineLimit: 200,
  outExtension: { '.js': '.js' },
  external: [
    '@frontmcp/lazy-zod',
    '@modelcontextprotocol/client',
    '@modelcontextprotocol/core',
    '@modelcontextprotocol/node',
    '@modelcontextprotocol/server',
    '#mcp-sdk/*',
    '#mcp-streamable-http',
    '#mcp-server',
    '#server-types',
    '#stdio-client',
    '#stdio-server',
    '#client',
  ],
  plugins: [mcpSdkImports],
};
