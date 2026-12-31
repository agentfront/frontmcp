module.exports = {
  name: 'cf-runs-build-fixture',
  entry: './src/main.ts',
  deployments: [
    {
      target: 'cloudflare',
      storage: { d1: {}, durableObject: {} },
      runs: { cpuMs: 60_000 },
      clock: { store: { type: 'cloudflare-d1' } },
    },
  ],
};
