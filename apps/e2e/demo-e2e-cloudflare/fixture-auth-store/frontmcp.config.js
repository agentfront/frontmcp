module.exports = {
  name: 'cf-auth-store-fixture',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare', authStore: {} }],
};
