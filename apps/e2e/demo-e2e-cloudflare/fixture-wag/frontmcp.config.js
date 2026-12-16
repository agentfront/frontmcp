module.exports = {
  name: 'cf-wag-fixture',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare', authStore: {} }],
};
