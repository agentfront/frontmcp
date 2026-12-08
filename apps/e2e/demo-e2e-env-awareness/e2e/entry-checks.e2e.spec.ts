/**
 * E2E: the startup checks of availableWhen values (BC2-014) and entry names (BC2-015). A server with a value FrontMCP
 * never reports, or with two available tools under one name, refuses to start. Versions of a tool that their runtimes
 * keep apart are allowed.
 */
import { expect, test, TestServer } from '@frontmcp/testing';

const SERVER = 'apps/e2e/demo-e2e-env-awareness/src/main.entry-checks.ts';
const PROJECT = 'demo-e2e-env-awareness';

const countOf = (logs: string, text: string) => logs.split(text).length - 1;

test.describe('Entry startup checks E2E with entries that pass', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true });

  test('serves versions of a tool that their runtimes keep apart, without a warning', async ({ mcp, server }) => {
    expect((await mcp.tools.call('export', {})).json()).toEqual({ to: 'disk' });
    expect((await mcp.tools.call('echo', {})).json()).toEqual({ from: 'first' });
    expect(server.getLogs().join('\n')).not.toContain('is declared');
  });
});

/** Starts the server with entries one check refuses; it must exit, and the error it logs is returned. */
async function refusedStartup(check: 'values' | 'names' | 'surfaces'): Promise<string> {
  let server: TestServer | undefined;
  try {
    server = await TestServer.start({
      command: `npx tsx ${SERVER}`,
      project: PROJECT,
      env: { ENTRY_CHECKS: check },
      startupTimeout: 30_000,
    });
  } catch (error) {
    return String(error);
  } finally {
    await server?.stop();
  }
  throw new Error('The server started');
}

describe('Entry startup checks E2E with entries a check refuses', () => {
  it('refuses an availableWhen value FrontMCP never reports', async () => {
    expect(await refusedStartup('values')).toContain(
      'EntryValidationError: Tool entry validation failed: availableWhen has values FrontMCP never reports: "export_to_disk" (runtime: "nodejs")',
    );
  });

  it('refuses two available tools under one name', async () => {
    expect(await refusedStartup('names')).toContain(
      'EntryValidationError: Tool entry validation failed: Tool "echo" is declared 2 times in app "entry-checks"',
    );
  });

  it('refuses two tools of one name on one surface, though the first of the name is on another', async () => {
    expect(await refusedStartup('surfaces')).toContain(
      'EntryValidationError: Tool entry validation failed: Tool "audit" is declared 2 times in app "entry-checks"',
    );
  });
});
