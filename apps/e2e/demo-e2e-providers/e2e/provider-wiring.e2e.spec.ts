/**
 * E2E: how providers are wired for a client's calls. A factory whose `inject` is an array of tokens receives them,
 * and a CONTEXT factory that injects FRONTMCP_CONTEXT is built from each request of a session, not its first.
 */
import { expect, test } from '@frontmcp/testing';

interface RequestStamp {
  stampRequestId: string;
  requestId: string;
  sessionId: string | null;
}

test.describe('Provider wiring E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-providers/src/main.ts',
    project: 'demo-e2e-providers',
    publicMode: true,
  });

  test('a factory whose inject is an array receives the providers it lists', async ({ mcp }) => {
    const result = await mcp.tools.call('get-sla-policy', {});

    expect(result).toBeSuccessful();
    expect(result.json()).toEqual({ slaHours: 4 });
  });

  test("a CONTEXT factory that injects FRONTMCP_CONTEXT is built from each request's context", async ({ mcp }) => {
    const first = (await mcp.tools.call('get-request-stamp', {})).json<RequestStamp>();
    const second = (await mcp.tools.call('get-request-stamp', {})).json<RequestStamp>();

    expect(second.sessionId).toEqual(expect.any(String));
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.requestId).not.toBe(first.requestId);
    expect([first.stampRequestId, second.stampRequestId]).toEqual([first.requestId, second.requestId]);
  });
});
