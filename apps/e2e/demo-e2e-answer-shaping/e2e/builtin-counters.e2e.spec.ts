/**
 * E2E: the counters FrontMCP keeps itself on `/metrics`: MCP endpoint requests by transport and status, sessions
 * opened, and tool calls by tool, client and outcome, with tool errors by code. Labels never carry a session or user id.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('built-in counters', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-answer-shaping/src/main.ts',
    project: 'demo-e2e-answer-shaping',
    publicMode: true,
  });

  test('serves request, session, tool call and tool error counters', async ({ mcp, server }) => {
    expect(await mcp.tools.call('big-report', { rows: 1 })).toBeSuccessful();
    expect(await mcp.tools.call('big-report', { rows: 'many' })).toBeError();

    const body = await (await fetch(`${server.info.baseUrl}/metrics`)).text();

    expect(body).toMatch(/^frontmcp_http_requests_total\{status="200",transport="[a-z-]+"\} [1-9]\d*$/m);
    expect(body).toMatch(/^frontmcp_session_opened_total\{transport="[a-z-]+"\} [1-9]\d*$/m);
    expect(body).toMatch(
      /^frontmcp_tool_calls_total\{client="[a-z-]+",outcome="ok",tool="reports\.big-report"\} [1-9]\d*$/m,
    );
    expect(body).toMatch(
      /^frontmcp_tool_calls_total\{client="[a-z-]+",outcome="error",tool="reports\.big-report"\} [1-9]\d*$/m,
    );
    expect(body).toMatch(/^frontmcp_tool_errors_total\{code="INVALID_INPUT",tool="reports\.big-report"\} 1$/m);
    expect(body).not.toMatch(/session_?id|anon:/i);
  });

  test('counts a call whose output misses its outputSchema as an INVALID_OUTPUT error', async ({ mcp, server }) => {
    expect(await mcp.tools.call('report-total', { broken: false })).toBeSuccessful();
    expect(await mcp.tools.call('report-total', { broken: true })).toBeError('INVALID_OUTPUT');

    const body = await (await fetch(`${server.info.baseUrl}/metrics`)).text();

    expect(body).toMatch(
      /^frontmcp_tool_calls_total\{client="[a-z-]+",outcome="ok",tool="reports\.report-total"\} 1$/m,
    );
    expect(body).toMatch(
      /^frontmcp_tool_calls_total\{client="[a-z-]+",outcome="error",tool="reports\.report-total"\} 1$/m,
    );
    expect(body).toMatch(/^frontmcp_tool_errors_total\{code="INVALID_OUTPUT",tool="reports\.report-total"\} 1$/m);
  });
});
