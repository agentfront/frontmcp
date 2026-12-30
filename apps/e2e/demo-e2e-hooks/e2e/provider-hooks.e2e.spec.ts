/** E2E: the hook of a CONTEXT-scoped provider built by a factory, with and without `future.strictProviderHooks`. */
import { expect, test } from '@frontmcp/testing';

const SERVER = 'apps/e2e/demo-e2e-hooks/src/main.provider-hooks.ts';
const PROJECT = 'demo-e2e-hooks';

test.describe('Provider hooks E2E with the 1.x default', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true });

  test('the hook does not run, and a warning at startup names it', async ({ mcp, server }) => {
    expect((await mcp.tools.call('open_desk', {})).json()).toEqual({ opened: true });

    const logs = server.getLogs().join('\n');
    expect(logs).toContain('The provider "ClosedHours" declares hooks that never run: refuse()');
    expect(logs).toContain('strictProviderHooks');
  });
});

test.describe('Provider hooks E2E with strictProviderHooks', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true, env: { STRICT_PROVIDER_HOOKS: '1' } });

  test('the hook runs before the tool', async ({ mcp }) => {
    const result = await mcp.tools.call('open_desk', {});

    expect(result).toBeError();
    expect(result.text()).toContain('The desk is closed');
  });
});
