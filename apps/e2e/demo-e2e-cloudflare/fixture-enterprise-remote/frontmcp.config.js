module.exports = {
  name: 'cf-enterprise-remote-fixture',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare', authStore: {} }],
};
