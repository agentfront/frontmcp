export default {
  name: 'demo-e2e-discovery',
  entry: './src/main.ts',
  deployments: [{ target: 'node' }],
  discover: true,
};
