/**
 * E2E: the protocol errors of tools/call under 2026-07-28 (#1704). An unknown tool is -32602 with data.code; a tool
 * that runs only as a task, called by a client without the tasks extension, is -32021 with HTTP 400 and the
 * capability it needs, as the spec requires for a missing client capability.
 */
import { expect, test } from '@frontmcp/testing';

import { INVALID_PARAMS, mcpStatelessFetch, MISSING_REQUIRED_CLIENT_CAPABILITY } from './helpers/mcp-stateless-client';

const JWT_SECRET = 'protocol-20260728-tool-errors-secret-0123456789';

test.describe('protocol 2026-07-28 — tools/call protocol errors', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-protocol-20260728/src/main-tasks.ts',
    project: 'demo-e2e-protocol-20260728',
    env: { JWT_SECRET },
  });

  test('answers an unknown tool -32602 with data.code TOOL_NOT_FOUND', async ({ server, auth }) => {
    const token = await auth.createToken({ sub: 'user-unknown', scopes: ['anonymous'] });
    const res = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 1,
      params: { name: 'no-such-tool', arguments: {} },
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    expect(res.json().error).toMatchObject({
      code: INVALID_PARAMS,
      data: { code: 'TOOL_NOT_FOUND', tool: 'no-such-tool', errorId: expect.any(String) },
    });
  });

  test('answers a task-only tool without the tasks extension -32021, HTTP 400, naming the extension', async ({
    server,
    auth,
  }) => {
    const token = await auth.createToken({ sub: 'user-no-extension', scopes: ['anonymous'] });
    const res = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 2,
      params: { name: 'nightly-report', arguments: {} },
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(400);
    expect(res.json().error).toMatchObject({
      code: MISSING_REQUIRED_CLIENT_CAPABILITY,
      data: {
        code: 'MISSING_REQUIRED_CLIENT_CAPABILITY',
        requiredCapabilities: { extensions: { 'io.modelcontextprotocol/tasks': {} } },
      },
    });
  });
});
