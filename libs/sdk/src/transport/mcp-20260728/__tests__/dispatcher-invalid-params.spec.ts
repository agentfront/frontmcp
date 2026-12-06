import 'reflect-metadata';

import { createTestFetchServer, rpc20260728 } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Tool, ToolContext } from '../../../common';

@Tool({ name: 'echo', inputSchema: {} })
class EchoTool extends ToolContext {
  async execute() {
    return 'echo';
  }
}

@App({ id: 'echoes', name: 'Echoes', tools: [EchoTool] })
class EchoesApp {}

describe('dispatch20260728 — a request its method schema refuses', () => {
  it('answers -32602 naming the problem, with data.code, data.errorId and the issues', async () => {
    const server = await createTestFetchServer({
      info: { name: 'invalid-params', version: '1.0.0' },
      apps: [EchoesApp],
    });

    const { status, message } = await rpc20260728(server.handler, 'tools/list', { cursor: 42 });

    expect(status).toBe(200);
    expect(message.error).toMatchObject({
      code: -32602,
      message: expect.stringMatching(/^Invalid params: params.cursor: /),
      data: {
        code: 'INVALID_REQUEST_PARAMS',
        errorId: expect.any(String),
        timestamp: expect.any(String),
        issues: [{ path: 'params.cursor', message: expect.any(String) }],
      },
    });
  });

  it('answers a malformed tools/call the same way, before the tool flow', async () => {
    const server = await createTestFetchServer({
      info: { name: 'invalid-tools-call', version: '1.0.0' },
      apps: [EchoesApp],
    });

    const { message } = await rpc20260728(server.handler, 'tools/call', { name: 'echo', arguments: 'not an object' });

    expect(message.error).toMatchObject({
      code: -32602,
      message: expect.stringMatching(/^Invalid params: params.arguments: /),
      data: { code: 'INVALID_REQUEST_PARAMS', errorId: expect.any(String), issues: [{ path: 'params.arguments' }] },
    });
  });
});
