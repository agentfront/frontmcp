module.exports = {
  name: 'cf-sessions-fixture',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare', sessions: {} }],
};
