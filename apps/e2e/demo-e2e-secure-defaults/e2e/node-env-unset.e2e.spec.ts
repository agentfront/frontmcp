/**
 * E2E: development is NODE_ENV `development` or `test`, or FRONTMCP_DEV=1; a server with NODE_ENV unset runs as in
 * production. Without MCP_SESSION_SECRET it refuses to start while its fallback is the session pipeline, and starts
 * when every client is served on MCP 2026-07-28 (stateless), which needs no session secret.
 * Started by hand, to read what the server prints before it serves.
 */
import { runServer } from './run-server';

describe('a server with NODE_ENV unset and no MCP_SESSION_SECRET', () => {
  it('refuses to start while clients before MCP 2026-07-28 need a session', async () => {
    const run = await runServer({});

    expect(run.started).toBe(false);
    expect(run.output).toContain('SESSION_SECRET_REQUIRED');
  }, 60_000);

  it('starts when it serves MCP 2026-07-28 to every client that names no revision', async () => {
    const run = await runServer({ STATELESS_ONLY: 'true' });

    expect(run.started).toBe(true);
  }, 60_000);

  it('refuses to start in a distributed deployment, in development too', async () => {
    const run = await runServer({ FRONTMCP_DEV: '1', FRONTMCP_DEPLOYMENT_MODE: 'distributed' });

    expect(run.started).toBe(false);
    expect(run.output).toContain('SESSION_SECRET_REQUIRED');
  }, 60_000);

  it('starts in development with FRONTMCP_DEV=1', async () => {
    const run = await runServer({ FRONTMCP_DEV: '1' });

    expect(run.started).toBe(true);
  }, 60_000);
});
