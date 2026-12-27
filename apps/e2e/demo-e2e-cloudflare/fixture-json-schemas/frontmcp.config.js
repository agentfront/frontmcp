module.exports = {
  name: 'cf-json-schemas-fixture',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare' }],
};
