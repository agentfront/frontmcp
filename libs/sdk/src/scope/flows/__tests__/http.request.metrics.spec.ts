/**
 * `/metrics` counts each MCP endpoint request by the HTTP status the client receives: a refusal a stage throws by the
 * status its error answers (a 401 also as an auth rejection), and a Web `Response` a stage answers with by its own.
 */
import 'reflect-metadata';

import { createTestFetchServer, type TestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, FlowHooksOf, Plugin, Tool, ToolContext, type FlowCtxOf } from '../../../common';
import { BUILTIN_COUNTERS } from '../../../common/utils/builtin-counters';
import { UnauthorizedError } from '../../../errors';

const counted: Array<{ name: string; attributes: Record<string, string> }> = [];

jest.mock('@frontmcp/observability', () => ({
  createCounter: (name: string) => ({
    inc: (_by: number, attributes: Record<string, string>) => counted.push({ name, attributes }),
  }),
}));

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

const HttpHook = FlowHooksOf('http:request');

/** Refuses a request that asks to be refused, as an auth plugin would, by throwing. */
@Plugin({ name: 'deny-marked' })
class DenyMarkedPlugin {
  @HttpHook.Will('checkAuthorization')
  async deny(flowCtx: FlowCtxOf<'http:request'>) {
    const headers = (flowCtx.rawInput.request as { headers?: Record<string, unknown> }).headers ?? {};
    if (headers['x-deny'] === '1') throw new UnauthorizedError('Sign in first');
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool], plugins: [DenyMarkedPlugin] })
class DeskApp {}

const countsOf = (name: string) => counted.filter((entry) => entry.name === name).map((entry) => entry.attributes);

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'spec', version: '1.0.0' } },
};

describe('http:request metrics', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'http-request-metrics', version: '1.0.0' },
      apps: [DeskApp],
      metrics: { enabled: true, auth: 'public' },
    });
  });

  beforeEach(() => {
    counted.length = 0;
  });

  function post(headers: Record<string, string> = {}): Promise<Response> {
    return server.handler(
      new Request('http://localhost/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify(initialize),
      }),
    );
  }

  it('counts a refusal a hook throws by the status it answers, and a 401 as an auth rejection', async () => {
    const response = await post({ 'x-deny': '1' });

    expect(response.status).toBe(401);
    expect(countsOf(BUILTIN_COUNTERS.httpRequests)).toEqual([expect.objectContaining({ status: '401' })]);
    expect(countsOf(BUILTIN_COUNTERS.authRejections)).toEqual([{ status: '401' }]);
  });

  it('counts a Web Response a stage answers with by its own status', async () => {
    const response = await server.handler(new Request('http://localhost/', { method: 'PUT' }));

    expect(countsOf(BUILTIN_COUNTERS.httpRequests)).toEqual([
      expect.objectContaining({ status: String(response.status) }),
    ]);
    expect(response.status).not.toBe(200);
  });
});
