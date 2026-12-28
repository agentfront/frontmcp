module.exports = {
  name: 'cf-worker-files-fixture',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare' }],
};
