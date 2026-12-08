/**
 * Tool-scoped memory a package's tool kept under 1.x, whose full name joined owner, namespace and name with `:`, is
 * read by the same tool in 2.0, and forgetting it forgets the 1.x copy too.
 */
import { expect, test, TestServer } from '@frontmcp/testing';

const ESM_SERVER_PORT = 50402;
const LEGACY_TOOL_NAME = 'notes:notes:note';

let esmServer: TestServer | null = null;

beforeAll(async () => {
  esmServer = await TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-esm/src/esm-package-server/main.ts',
    project: 'esm-package-server',
    port: ESM_SERVER_PORT,
    startupTimeout: 30000,
    healthCheckPath: '/@test/esm-notes',
    env: { ESM_SERVER_PORT: String(ESM_SERVER_PORT) },
  });
  process.env['ESM_SERVER_PORT'] = String(esmServer.info.port);
}, 60000);

afterAll(async () => {
  delete process.env['ESM_SERVER_PORT'];
  await esmServer?.stop();
  esmServer = null;
}, 30000);

test.describe('Remember 1.x memory of an App.esm() tool E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-esm/src/main-remember.ts',
    project: 'demo-e2e-esm',
    publicMode: true,
    startupTimeout: 60000,
  });

  test('reads the note kept under the 1.x name, and forgets it', async ({ mcp }) => {
    expect(
      await mcp.tools.call('seed-legacy-note', { legacyToolName: LEGACY_TOOL_NAME, note: 'from 1.x' }),
    ).toBeSuccessful();

    const read = await mcp.tools.call('notes.note', {});
    expect(read).toBeSuccessful();
    expect(read).toHaveTextContent(JSON.stringify({ note: 'from 1.x' }));

    const forgotten = await mcp.tools.call('notes.note', { forget: true });
    expect(forgotten).toBeSuccessful();
    expect(forgotten).toHaveTextContent(JSON.stringify({ note: null }));
  });
});
