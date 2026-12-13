/**
 * E2E: a `completion/complete` for a prompt the caller's authorities refuse completes nothing, like a hidden prompt.
 * On a production server the answer names no policy path, expected or actual values, or scopes (#1751). The app's
 * `ticket-hint` plugin offers a value from a `complete` hook; that hook does not run for the refused prompt.
 */
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

const COMPLETE_TICKET_ID = {
  jsonrpc: '2.0' as const,
  id: 'complete-ticket-id',
  method: 'completion/complete',
  params: { ref: { type: 'ref/prompt', name: 'escalation-brief' }, argument: { name: 'ticketId', value: 'T' } },
};

describe('Authorities completion refusal E2E', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-authorities/src/main.ts',
      project: 'demo-e2e-authorities',
      env: {
        AUTH_MODE: 'public',
        NODE_ENV: 'production',
        MCP_SESSION_SECRET: 'authorities-completion-e2e-session-secret-0123456789',
      },
      startupTimeout: 60000,
      debug: false,
    });
  }, 90000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('completes nothing for an anonymous caller, and names no policy, values or scopes', async () => {
    const anonymous = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
    }).buildAndConnect();
    try {
      const response = await anonymous.raw.request(COMPLETE_TICKET_ID);

      expect(response.error).toBeUndefined();
      expect(response.result).toEqual({ completion: { values: [] } });
      expect(JSON.stringify(response)).not.toMatch(
        /T-restricted|T-hinted|superadmin|admin:all|roles|denial|requiredScopes/,
      );
    } finally {
      await anonymous.disconnect();
    }
  });
});
