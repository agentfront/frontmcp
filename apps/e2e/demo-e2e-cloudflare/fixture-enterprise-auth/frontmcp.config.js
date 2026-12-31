module.exports = {
  name: 'cf-enterprise-auth-fixture',
  // The build takes the folder of the entry as the root of its sources
  entry: '../../demo-e2e-enterprise-auth/src/mcp-server/worker.ts',
  deployments: [{ target: 'cloudflare', authStore: {} }],
};
