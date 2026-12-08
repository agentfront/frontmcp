// A server whose ApprovalPlugin store is left to auto-detection, started in production with only Vercel KV's
// variables set: 1.x kept its approvals in that Vercel KV store, 2.0 refuses to keep them in process memory instead.
require('reflect-metadata');
const { App, FrontMcpInstance, LogLevel } = require('@frontmcp/sdk');
const { ApprovalPlugin } = require('@frontmcp/plugin-approval');

class ApprovalsApp {}
App({ id: 'approvals', name: 'Approvals', plugins: [ApprovalPlugin.init()] })(ApprovalsApp);

FrontMcpInstance.createDirect({
  info: { name: 'vercel-kv-variables', version: '1.0.0' },
  apps: [ApprovalsApp],
  logging: { level: LogLevel.Off },
}).then(
  async (server) => {
    console.log('started');
    await server.dispose();
  },
  (error) => {
    console.log(`failed: ${error.name}: ${error.message}`);
    process.exitCode = 1;
  },
);
