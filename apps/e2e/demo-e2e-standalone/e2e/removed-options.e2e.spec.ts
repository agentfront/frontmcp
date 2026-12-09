/**
 * 2.0 removals: a server that sets `@FrontMcp({ session })` or `transport.sessionMode` refuses to start (BC2-053),
 * as does one that sets the 1.15 option `auth.reopenEndedSessions` (BC2-157),
 * and the packages no longer export the unthrown error classes (BC2-054) or the `Orchestrated*` aliases (BC2-055).
 */
import { expect, test, TestServer } from '@frontmcp/testing';

const SERVER = 'apps/e2e/demo-e2e-standalone/src/main-removed-options.ts';
const PROJECT = 'demo-e2e-standalone';

async function refusedStartup(removedOption: string): Promise<string> {
  let server: TestServer | undefined;
  try {
    server = await TestServer.start({
      command: `npx tsx ${SERVER}`,
      project: PROJECT,
      env: { REMOVED_OPTION: removedOption },
      startupTimeout: 30_000,
    });
  } catch (error) {
    return String(error);
  } finally {
    await server?.stop();
  }
  throw new Error('The server started');
}

/** The longest line Node printed: the source line of an uncaught error is one line of the built SDK (#1844). */
function longestLine(output: string): number {
  return Math.max(...output.split('\n').map((line) => line.length));
}

describe('Removed session options E2E (BC2-053)', () => {
  it('refuses to start with @FrontMcp({ session })', async () => {
    const output = await refusedStartup('session');

    expect(output).toContain('session is removed (BC2-053)');
    expect(output).toMatch(/\n\s+at /);
    expect(longestLine(output)).toBeLessThan(2_000);
  }, 60_000);

  it('refuses to start with transport.sessionMode', async () => {
    expect(await refusedStartup('sessionMode')).toContain('transport.sessionMode is removed (BC2-053)');
  }, 60_000);
});

describe('Removed auth.reopenEndedSessions E2E (BC2-157)', () => {
  it('refuses to start with auth.reopenEndedSessions, a 1.15 option', async () => {
    expect(await refusedStartup('reopenEndedSessions')).toContain('auth.reopenEndedSessions is removed (BC2-157)');
  }, 60_000);
});

test.describe('A server without the removed options', () => {
  test.use({ server: SERVER, project: PROJECT, publicMode: true });

  test('starts and answers', async ({ mcp }) => {
    expect((await mcp.tools.list()).length).toBeGreaterThan(0);
  });
});

describe('Removed exports E2E (BC2-054, BC2-055)', () => {
  it('no longer exports the error classes nothing throws', async () => {
    const sdk: Record<string, unknown> = await import('@frontmcp/sdk');

    for (const removed of ['InvalidResourceUriError', 'SessionMissingError', 'RemoteTransportError']) {
      expect(sdk).not.toHaveProperty(removed);
    }
    expect(sdk).toHaveProperty('UnauthorizedError');
  });

  it('no longer exports the Orchestrated auth aliases', async () => {
    const auth: Record<string, unknown> = await import('@frontmcp/auth');

    expect(auth).not.toHaveProperty('orchestratedLocalSchema');
    expect(auth).not.toHaveProperty('orchestratedRemoteSchema');
    expect(auth).toHaveProperty('localAuthSchema');
  });
});
