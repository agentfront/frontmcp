/** What plain-object tools of a package declare about their use, with `applyDeclaredFields` and without it. */
import { expect, test, TestServer } from '@frontmcp/testing';

const ESM_SERVER_PORT = 50405;

let esmServer: TestServer | null = null;

beforeAll(async () => {
  esmServer = await TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-esm/src/esm-package-server/main.ts',
    project: 'esm-package-server',
    port: ESM_SERVER_PORT,
    startupTimeout: 30000,
    healthCheckPath: '/@test/esm-tools',
    env: { ESM_SERVER_PORT: String(ESM_SERVER_PORT) },
  });
  process.env['ESM_SERVER_PORT'] = String(esmServer.info.port);
}, 60000);

afterAll(async () => {
  delete process.env['ESM_SERVER_PORT'];
  await esmServer?.stop();
  esmServer = null;
}, 30000);

test.describe('Plain-object tools of a package that limit their use', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-esm/src/main-limited.ts',
    project: 'demo-e2e-esm',
    publicMode: true,
    startupTimeout: 60000,
  });

  test('a tool that is switched off is listed only without applyDeclaredFields', async ({ mcp }) => {
    const names = (await mcp.tools.list()).map((tool) => tool.name).sort();
    expect(names).toEqual(['applied:pay', 'plain:pay', 'plain:refund']);
  });

  test('a whole schema checks the arguments', async ({ mcp }) => {
    expect(await mcp.tools.call('plain:pay', { amount: 3 })).toHaveTextContent('paid 3');
    expect(await mcp.tools.call('plain:pay', { amount: 'all' })).toBeError();
  });
});
