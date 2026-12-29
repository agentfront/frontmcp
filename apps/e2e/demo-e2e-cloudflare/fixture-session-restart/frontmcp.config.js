module.exports = {
  name: 'cf-session-restart-fixture',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare', sessions: {} }],
};
