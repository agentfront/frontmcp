module.exports = {
  name: 'cf-stores-fixture',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare', storage: { kv: {}, d1: {}, durableObject: {} } }],
};
