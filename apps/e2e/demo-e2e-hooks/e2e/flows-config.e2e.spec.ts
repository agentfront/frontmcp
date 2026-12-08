/** E2E: custom flows registered in the config, `@FrontMcp({ flows })` and `@App({ flows })`, on a real server. */
import { expect, test } from '@frontmcp/testing';

test.describe('Flows in the config E2E', () => {
  test.use({ server: 'apps/e2e/demo-e2e-hooks/src/main.flows-config.ts', project: 'demo-e2e-hooks', publicMode: true });

  test('serves the HTTP route of a flow @FrontMcp registered', async ({ server }) => {
    const response = await fetch(`${server.info.baseUrl}/flows-config/status`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'up', registeredBy: 'FrontMcp.flows' });
  });

  test("runs a flow @App registered, with the app's providers, a per-request one included, the server's global ones first", async ({
    mcp,
  }) => {
    const result = await mcp.tools.call('ticket_owner', {});

    expect(result).toBeSuccessful();
    expect(result.json()).toEqual({
      ticket: 'T-7',
      owner: 'desk-team',
      visit: expect.any(Number),
      directory: 'server',
    });
  });
});
