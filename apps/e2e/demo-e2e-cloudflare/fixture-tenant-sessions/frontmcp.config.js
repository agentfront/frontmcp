module.exports = {
  name: 'cf-tenant-sessions-fixture',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare', sessions: {} }],
};
