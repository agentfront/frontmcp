module.exports = {
  name: 'cf-provider-fixture',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare' }],
};
