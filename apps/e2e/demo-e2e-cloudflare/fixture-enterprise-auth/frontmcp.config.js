module.exports = {
  name: 'cf-enterprise-auth-fixture',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare', authStore: {} }],
};
