// commander 15 is ESM-only, which a CommonJS Jest run cannot load without compiling it
jest.mock('commander', () => {
  throw new Error('commander was loaded');
});

describe('the frontmcp library entry', () => {
  it('loads defineConfig and the config loader without loading commander', async () => {
    const entry = await import('../../index.js');

    const config = { name: 'demo', deployments: [{ target: 'node' as const }] };
    expect(entry.defineConfig(config)).toBe(config);
    expect(typeof entry.loadFrontMcpConfig).toBe('function');
  });

  it('loads commander once createProgram is called', async () => {
    const { createProgram } = await import('../../index.js');

    await expect(createProgram()).rejects.toThrow('commander was loaded');
  });
});
