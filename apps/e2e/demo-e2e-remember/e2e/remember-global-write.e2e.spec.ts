/**
 * E2E: global memory is shared by every caller, so the memory tools write it only as `tools.global.write` allows.
 * By default no caller writes it (an anonymous one included) and every caller can still read it; `'any'` opens it.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Remember global memory, by default', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remember/src/main.global.ts',
    project: 'demo-e2e-remember',
    publicMode: true,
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

test.describe("Remember global memory with write: 'any'", () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remember/src/main.global.ts',
    project: 'demo-e2e-remember',
    publicMode: true,
    env: { REMEMBER_GLOBAL_WRITE: 'any' },
  });

  test('every caller stores and forgets global memory', async ({ mcp }) => {
    expect(await mcp.tools.call('remember_this', { key: 'motd', value: 'hello', scope: 'global' })).toBeSuccessful();
    const recalled = await mcp.tools.call('recall', { key: 'motd', scope: 'global' });
    expect(JSON.stringify(recalled.raw)).toContain('hello');
    expect(await mcp.tools.call('forget', { key: 'motd', scope: 'global' })).toBeSuccessful();
  });
});
