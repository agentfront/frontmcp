/**
 * The global rate limit (`throttle.global`) refuses a request on the MCP endpoint with HTTP 429 and `Retry-After`,
 * and a JSON-RPC `-32603` whose `data.code` is `RATE_LIMIT_EXCEEDED`, with `data.retryAfterMs` (#1704). 1.x answered
 * `-32029`, a code the 2026-07-28 revision reserves. Health keeps its own format.
 */
import { expect, test } from '@frontmcp/testing';

function toolsList(baseUrl: string, id: number): Promise<Response> {
  return fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list', params: {} }),
  });
}

test.describe('Guard global rate limit on the MCP endpoint', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-guard/src/main.ts',
    project: 'demo-e2e-guard',
    publicMode: true,
    env: { GUARD_GLOBAL_MAX_REQUESTS: '3' },
  });

  test('answers 429 with Retry-After and -32603 RATE_LIMIT_EXCEEDED, never -32029', async ({ server }) => {
    const responses: Response[] = [];
    for (let id = 1; id <= 6; id++) responses.push(await toolsList(server.info.baseUrl, id));

    const refused = responses.find((response) => response.status === 429);
    expect(refused).toBeDefined();
    const retryAfter = Number(refused!.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    const body = (await refused!.json()) as {
      id: number;
      error: { code: number; message: string; data: { code: string; retryAfterMs: number; errorId: string } };
    };
    expect(body.id).toBe(responses.indexOf(refused!) + 1);
    expect(body.error).toMatchObject({ code: -32603, data: { code: 'RATE_LIMIT_EXCEEDED' } });
    expect(body.error.data.retryAfterMs).toBe(retryAfter * 1000);
    expect(body.error.data.errorId).toMatch(/^err_/);
    for (const response of responses) {
      if (response.status === 429) continue;
      const text = await response.text();
      expect(text).not.toContain('-32029');
    }

    // Health keeps its own format, the limit spent or not
    const health = await fetch(`${server.info.baseUrl}/health`);
    expect((await health.json()) as Record<string, unknown>).not.toHaveProperty('jsonrpc');
  });
});
