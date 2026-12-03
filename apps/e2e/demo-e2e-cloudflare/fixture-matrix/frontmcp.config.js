module.exports = {
  name: 'cf-matrix-fixture',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare' }],
};
