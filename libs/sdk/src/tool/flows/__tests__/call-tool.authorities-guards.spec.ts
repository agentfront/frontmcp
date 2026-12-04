import 'reflect-metadata';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Tool, ToolContext } from '../../../common';

/**
 * A guard admits the caller only by returning `true` (#267). A guard that forgets to
 * `return`, or returns `null`, `0` or an object, refuses: it no longer lets everyone in.
 */

const guardResults: Record<string, unknown> = {
  forgets_to_return: undefined,
  returns_null: null,
  returns_zero: 0,
  returns_an_object: { granted: false },
  returns_true: true,
};

const tools = Object.entries(guardResults).map(([name, value]) => {
  @Tool({
    name,
    inputSchema: {},
    authorities: { guards: [(() => value) as unknown as () => boolean] },
  })
  class GuardedTool extends ToolContext {
    async execute() {
      return { ran: true };
    }
  }
  return GuardedTool;
});

@App({ id: 'desk', name: 'Desk', tools })
class DeskApp {}

describe('authorities guards on tools/call and tools/list', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'call-tool-authorities-guards', version: '1.0.0' },
      apps: [DeskApp],
      authorities: {},
    });
  });

  it('refuses a call unless the guard returns true, as an unknown tool: the guard hides it (#1704)', async () => {
    const outcomes: Record<string, unknown> = {};
    for (const name of Object.keys(guardResults)) {
      const { message } = await rpc20260728(server.handler, 'tools/call', { name, arguments: {} });
      const error = message.error as { code: number; data?: Record<string, unknown> } | undefined;
      const result = message.result as { isError?: boolean; _meta?: Record<string, unknown> } | undefined;
      outcomes[name] = error
        ? `${error.code} ${String(error.data?.['code'])}`
        : result?.isError
          ? result._meta?.['code']
          : 'ran';
    }

    expect(outcomes).toEqual({
      forgets_to_return: '-32602 TOOL_NOT_FOUND',
      returns_null: '-32602 TOOL_NOT_FOUND',
      returns_zero: '-32602 TOOL_NOT_FOUND',
      returns_an_object: '-32602 TOOL_NOT_FOUND',
      returns_true: 'ran',
    });
  });

  it('lists only the tools whose guard returns true', async () => {
    const { message } = await rpc20260728(server.handler, 'tools/list', {});

    expect((message.result?.['tools'] as Array<{ name: string }>).map((tool) => tool.name)).toEqual(['returns_true']);
  });
});
