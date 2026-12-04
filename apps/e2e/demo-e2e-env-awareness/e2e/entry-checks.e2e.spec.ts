/**
 * E2E: the startup checks of availableWhen values and entry names. By default a server with a value FrontMCP never
 * reports, and with two available tools under one name, starts as in 1.x and warns once about each. With the 2.0
 * checks turned on (`future.strictAvailableWhen`, `future.uniqueEntryNames`) it refuses to start.
 */
import { expect, test, TestServer } from '@frontmcp/testing';

const SERVER = 'apps/e2e/demo-e2e-env-awareness/src/main.entry-checks.ts';
const PROJECT = 'demo-e2e-env-awareness';

const countOf = (logs: string, text: string) => logs.split(text).length - 1;

test.describe('Entry startup checks E2E with the 1.x defaults', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true });

  test('hides the entry with an unknown value, and warns once', async ({ mcp, server }) => {
    const names = (await mcp.tools.list()).map((tool) => tool.name);

    expect(names).not.toContain('export_to_disk');
    const logs = server.getLogs().join('\n');
    expect(countOf(logs, '"export_to_disk" has availableWhen values FrontMCP never reports (runtime: "nodejs")')).toBe(
      1,
    );
    expect(logs).toContain('strictAvailableWhen');
  });

  test('lists and calls the first of two tools under one name, and warns once', async ({ mcp, server }) => {
    const echoes = (await mcp.tools.list()).filter((tool) => tool.name === 'echo');
    const result = await mcp.tools.call('echo', {});

    expect(echoes).toHaveLength(1);
    expect(result.json()).toEqual({ from: 'first' });
    expect(countOf(server.getLogs().join('\n'), 'Tool "echo" is declared 2 times in app "entry-checks"')).toBe(1);
  });

  test('does not report versions of a tool that their runtimes keep apart', async ({ mcp, server }) => {
    expect((await mcp.tools.call('export', {})).json()).toEqual({ to: 'disk' });
    expect(server.getLogs().join('\n')).not.toContain('Tool "export" is declared');
  });
});

/** Starts the server with one 2.0 check turned on; it must exit, and the error it logs is returned. */
async function refusedStartup(check: 'values' | 'names'): Promise<string> {
  let server: TestServer | undefined;
  try {
    server = await TestServer.start({
      command: `npx tsx ${SERVER}`,
      project: PROJECT,
      env: { ENTRY_CHECKS_FUTURE: check },
      startupTimeout: 30_000,
    });
  } catch (error) {
    return String(error);
  } finally {
    await server?.stop();
  }
  throw new Error('The server started');
}

describe('Entry startup checks E2E with the 2.0 checks turned on', () => {
  it('refuses an availableWhen value FrontMCP never reports, under future.strictAvailableWhen', async () => {
    expect(await refusedStartup('values')).toContain(
      'EntryValidationError: Tool entry validation failed: availableWhen has values FrontMCP never reports: "export_to_disk" (runtime: "nodejs")',
    );
  });

  it('refuses two available tools under one name, under future.uniqueEntryNames', async () => {
    expect(await refusedStartup('names')).toContain(
      'EntryValidationError: Tool entry validation failed: Tool "echo" is declared 2 times in app "entry-checks"',
    );
  });
});
