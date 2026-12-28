module.exports = {
  name: 'cf-elicitation-fixture',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare', sessions: {}, storage: { d1: {}, durableObject: {} } }],
};
