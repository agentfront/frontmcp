/**
 * E2E: `resources/read` finds a resource under every spelling of its URI, and answers a URI that is longer than any
 * spelling of a registered one as not found.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('The spellings of a resource URI', () => {
  test.use({ server: 'apps/e2e/demo-e2e-providers/src/main.ts', project: 'demo-e2e-providers', publicMode: true });

  test('reads a resource whose URI has every letter encoded', async ({ mcp }) => {
    const plain = await mcp.resources.read('config://app');
    const encoded = await mcp.resources.read('CONFIG://%61%70%70');

    expect(plain).toBeSuccessful();
    expect(encoded).toBeSuccessful();
    expect(encoded.json<{ instanceId: string }>().instanceId).toBe(plain.json<{ instanceId: string }>().instanceId);
  });

  test('answers a URI longer than any spelling of a registered one as not found', async ({ mcp }) => {
    const long = await mcp.resources.read(`config://${'app'.repeat(50)}`);

    expect(long).toBeError();
    expect(await mcp.resources.read('config://app')).toBeSuccessful();
  });
});
