/**
 * E2E: one error contract (#1704). An error answers with the same code whether a tool or resource throws it or passes
 * it to `this.fail()`; a message passed to `this.fail()` and a `ToolError` reach the client as they are; every
 * answer carries `code`, `errorId` and `timestamp` in `_meta` (a tool result) or `data` (a JSON-RPC error).
 */
import { expect, test } from '@frontmcp/testing';

test.describe('One error contract E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-errors/src/main.ts',
    project: 'demo-e2e-errors',
    publicMode: true,
  });

  test('answers a plain Error thrown or passed to this.fail() the same: TOOL_EXECUTION_ERROR', async ({ mcp }) => {
    const thrown = await mcp.tools.call('report-failure', { how: 'throw-plain' });
    const failed = await mcp.tools.call('report-failure', { how: 'fail-plain' });

    for (const result of [thrown, failed]) {
      expect(result).toBeError('TOOL_EXECUTION_ERROR');
      expect(result.raw._meta).toMatchObject({ errorId: expect.any(String), timestamp: expect.any(String) });
      // Outside production the message is shown, with the hint that production masks it
      expect(result.text()).toContain('the orders database refused the connection');
      expect(result.text()).toContain('production masks this message');
    }
  });

  test("shows the model this.fail('message') and a ToolError as they are", async ({ mcp }) => {
    const message = await mcp.tools.call('report-failure', { how: 'fail-message' });
    const toolError = await mcp.tools.call('report-failure', { how: 'throw-tool-error' });

    expect(message).toBeError('TOOL_ERROR');
    expect(message.text()).toBe('City "Pariss" not found; did you mean Paris?');
    expect(toolError).toBeError('CITY_QUOTA');
    expect(toolError.text()).toBe('Quota for this city is used up');
    expect(toolError.raw._meta).toMatchObject({ city: 'Paris' });
  });

  test("keeps a guard error's code whether the tool throws it or passes it to this.fail()", async ({ mcp }) => {
    for (const how of ['throw-guard', 'fail-guard']) {
      const result = await mcp.tools.call('report-failure', { how });

      expect(result).toBeError('CONCURRENCY_LIMIT');
      expect(result.raw._meta).toMatchObject({ maxConcurrent: 1 });
    }
  });

  test("answers a resource's this.fail(new Error()) as RESOURCE_READ_ERROR, and its this.fail('message') as it is", async ({
    mcp,
  }) => {
    const broken = await mcp.resources.read('errors://broken-report');
    const archived = await mcp.resources.read('errors://archived-report');

    expect(broken).toBeError(-32603);
    expect(broken).toBeError('RESOURCE_READ_ERROR');
    expect(archived).toBeError(-32603);
    expect(archived).toBeError('RESOURCE_ERROR');
    expect(archived.error?.message).toContain('This report is archived; read errors://codes instead.');
    expect(archived.error?.data).toMatchObject({ errorId: expect.any(String), timestamp: expect.any(String) });
  });

  test('answers a malformed request to any method -32602 naming the problem, not -32603', async ({ mcp }) => {
    const response = await mcp.raw.request({
      jsonrpc: '2.0',
      id: 'complete-1',
      method: 'completion/complete',
      params: { ref: { type: 'ref/prompt', name: 'confirm-action' }, argument: { name: 'path' } },
    });

    // 1.x sent -32603 with the raw validation issues as its message
    const error = (response as { error?: { code: number; message: string } }).error;
    expect(error?.code).toBe(-32602);
    expect(error?.message).toContain('Invalid params: params.argument.value:');
  });
});
