module.exports = {
  name: 'cf-events-fixture',
  entry: './src/main.ts',
  deployments: [
    {
      target: 'cloudflare',
      storage: { d1: {}, durableObject: {} },
      clock: { store: { type: 'cloudflare-durable-object' } },
    },
  ],
};
