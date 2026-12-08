/**
 * E2E: a keyPrefix whose escaped glob fills the stores' 500-character pattern limit still lists its keys.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Remember long keyPrefix E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remember/src/main.long-prefix.ts',
    project: 'demo-e2e-remember',
    publicMode: true,
  });

  test('lists global memory under a prefix that escapes to 500 characters', async ({ mcp }) => {
    expect(await mcp.tools.call('remember-value', { key: 'motd', value: 'hello', scope: 'global' })).toBeSuccessful();

    const listed = await mcp.tools.call('list-memories', { scope: 'global' });

    expect(listed).toBeSuccessful();
    expect(listed.json<{ keys: string[] }>().keys).toEqual(['motd']);
  });
});
