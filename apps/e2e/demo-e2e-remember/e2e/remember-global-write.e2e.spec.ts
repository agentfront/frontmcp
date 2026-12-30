/**
 * E2E: global memory is shared by every caller, so the memory tools write it only as `tools.global.write` allows.
 * With `'none'` no caller writes it and every caller can still read it; unset, every caller writes it.
 */
import { expect, test } from '@frontmcp/testing';

test.describe("Remember global memory with write: 'none'", () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remember/src/main.global.ts',
    project: 'demo-e2e-remember',
    publicMode: true,
    env: { REMEMBER_GLOBAL_WRITE: 'none' },
  });

  test('an anonymous caller can neither store nor forget global memory through the tools', async ({ mcp }) => {
    const stored = await mcp.tools.call('remember_this', { key: 'motd', value: 'planted', scope: 'global' });
    const forgot = await mcp.tools.call('forget', { key: 'motd', scope: 'global' });

    expect(stored).toBeError('REMEMBER_SCOPE_NOT_ALLOWED');
    expect(forgot).toBeError('REMEMBER_SCOPE_NOT_ALLOWED');
  });

  test('an anonymous caller still reads global memory and keeps its session memory', async ({ mcp }) => {
    expect(await mcp.tools.call('recall', { key: 'motd', scope: 'global' })).toBeSuccessful();
    expect(await mcp.tools.call('remember_this', { key: 'draft', value: 'v1' })).toBeSuccessful();
    expect(await mcp.tools.call('recall', { key: 'draft' })).toBeSuccessful();
  });
});

test.describe('Remember global memory without the option', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remember/src/main.global.ts',
    project: 'demo-e2e-remember',
    publicMode: true,
  });

  test('every caller stores and forgets global memory', async ({ mcp }) => {
    expect(await mcp.tools.call('remember_this', { key: 'motd', value: 'hello', scope: 'global' })).toBeSuccessful();
    const recalled = await mcp.tools.call('recall', { key: 'motd', scope: 'global' });
    expect(JSON.stringify(recalled.raw)).toContain('hello');
    expect(await mcp.tools.call('forget', { key: 'motd', scope: 'global' })).toBeSuccessful();
  });
});
