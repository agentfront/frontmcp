/**
 * `this.callTool()` under protocol 2026-07-28 (#1704): a called tool's request for input passes through every level
 * of nested calls unwrapped, so the client answers it and the retried call completes; a missing client capability is
 * `-32021`, not a `CALLED_TOOL_FAILED` result; a called tool's failure is `CALLED_TOOL_FAILED` with `innerCode`.
 */
import { expect, test } from '@frontmcp/testing';

import { mcpStatelessFetch, MISSING_REQUIRED_CLIENT_CAPABILITY } from './helpers/mcp-stateless-client';

/** relay-call → relay-call → confirm: the elicitation is two `this.callTool()` calls deep. */
const NESTED_CONFIRM = {
  name: 'relay-call',
  arguments: { tool: 'relay-call', args: { tool: 'confirm', args: { action: 'deploy to prod' } } },
};

test.describe('protocol 2026-07-28: this.callTool() signals and failures', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-protocol-20260728/src/main.ts',
    project: 'demo-e2e-protocol-20260728',
    publicMode: true,
  });

  test('answers input_required for an elicitation two calls deep, and completes the retried call', async ({
    server,
  }) => {
    const capabilities = { elicitation: { form: {} } };
    const first = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 1,
      params: NESTED_CONFIRM,
      clientCapabilities: capabilities,
    });
    const { result: interim, error } = first.json();

    expect(error).toBeUndefined();
    expect(interim.resultType).toBe('input_required');
    const [key] = Object.keys(interim.inputRequests);

    const second = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 2,
      params: {
        ...NESTED_CONFIRM,
        inputResponses: { [key]: { action: 'accept', content: { confirmed: true } } },
        requestState: interim.requestState,
      },
      clientCapabilities: capabilities,
    });
    const { result } = second.json();

    expect(result.resultType).toBe('complete');
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.structuredContent ?? result.content)).toContain('"confirmed":true');
  });

  test('answers -32021 for a missing elicitation capability two calls deep', async ({ server }) => {
    const res = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 3,
      params: NESTED_CONFIRM,
      clientCapabilities: {},
    });

    expect(res.status).toBe(400);
    const { error } = res.json();
    expect(error.code).toBe(MISSING_REQUIRED_CLIENT_CAPABILITY);
    expect(error.data.code).toBe('MISSING_REQUIRED_CLIENT_CAPABILITY');
  });

  test('answers a called tool refusing its arguments as CALLED_TOOL_FAILED with innerCode INVALID_INPUT', async ({
    server,
  }) => {
    const res = await mcpStatelessFetch(server.info.baseUrl, {
      method: 'tools/call',
      id: 4,
      params: { name: 'relay-call', arguments: { tool: 'confirm', args: { action: 42 } } },
      clientCapabilities: {},
    });
    const { result } = res.json();

    expect(result.isError).toBe(true);
    expect(result._meta).toMatchObject({
      code: 'CALLED_TOOL_FAILED',
      innerCode: 'INVALID_INPUT',
      innerTool: 'confirm',
    });
  });
});
