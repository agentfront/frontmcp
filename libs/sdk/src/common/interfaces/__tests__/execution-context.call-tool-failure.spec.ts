/**
 * A failure of a tool called with `this.callTool()` rejects with `CalledToolError` (`CALLED_TOOL_FAILED`): `cause` is
 * the called tool's error, `innerCode` its code, `innerTool` the name called. Uncaught, the caller's result names the
 * called tool and, when its error is public, why; an internal error stays masked in production. A signal the client
 * or the user must handle passes through unwrapped, at any depth of nested calls.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, Tool, ToolContext } from '../..';
import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  CalledToolError,
  MissingClientCapabilityError,
  PublicMcpError,
  ToolCredentialsRequiredError,
  ToolError,
} from '../../../errors';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

const INTERNAL_DETAIL = 'connect ECONNREFUSED 10.0.3.7:5432 (user=orders_rw)';

@Tool({ name: 'get_ticket', inputSchema: { id: z.string(), how: z.string().optional() } })
class GetTicketTool extends ToolContext {
  async execute(input: { id: string; how?: string }): Promise<{ id: string }> {
    if (input.how === 'throw') throw new ToolError(`There's no ticket ${input.id}.`, { code: 'NO_TICKET' });
    if (input.how === 'crash') throw new Error(INTERNAL_DETAIL);
    this.fail(new PublicMcpError(`There's no ticket ${input.id}.`, 'NO_TICKET', 404));
  }
}

@Tool({ name: 'errored_result', inputSchema: {} })
class ErroredResultTool extends ToolContext {
  async execute() {
    return { content: [{ type: 'text' as const, text: 'upstream said no' }], isError: true };
  }
}

/** Calls a tool and reports what its `catch` reads. */
@Tool({ name: 'summarize_ticket', inputSchema: { tool: z.string(), args: z.record(z.string(), z.unknown()) } })
class SummarizeTicketTool extends ToolContext {
  async execute(input: { tool: string; args: Record<string, unknown> }) {
    try {
      const result = await this.callTool(input.tool, input.args);
      return { caught: false, isError: result.isError === true };
    } catch (error) {
      const called = error instanceof CalledToolError ? error : undefined;
      const cause = called?.cause as { code?: string } | undefined;
      return {
        caught: true,
        calledToolError: called !== undefined,
        code: (error as { code?: string }).code,
        message: (error as Error).message,
        innerCode: called?.innerCode,
        innerTool: called?.innerTool,
        causeCode: cause?.code,
      };
    }
  }
}

/** Calls a tool and lets its failure through. */
@Tool({ name: 'relay', inputSchema: { tool: z.string(), args: z.record(z.string(), z.unknown()) } })
class RelayTool extends ToolContext {
  async execute(input: { tool: string; args: Record<string, unknown> }) {
    return this.callTool(input.tool, input.args);
  }
}

/** Needs a signal the client or the user must handle: thrown, or passed to `this.fail()`. */
@Tool({ name: 'needs_user', inputSchema: { what: z.string() } })
class NeedsUserTool extends ToolContext {
  async execute(input: { what: string }) {
    if (input.what === 'credentials') {
      throw new ToolCredentialsRequiredError({ toolId: 'needs_user', providers: ['github'] });
    }
    if (input.what === 'capability') {
      this.fail(new MissingClientCapabilityError({ sampling: {} }, 'This tool needs sampling'));
    }
    const answer = await this.elicit('Deploy?', z.object({ ok: z.boolean() }));
    return { answered: answer.status };
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [GetTicketTool, ErroredResultTool, SummarizeTicketTool, RelayTool, NeedsUserTool],
})
class DeskApp {}

describe('this.callTool() of a tool that fails', () => {
  let direct: Awaited<ReturnType<typeof FrontMcpInstance.createDirect>>;

  beforeAll(async () => {
    direct = await FrontMcpInstance.createDirect({
      info: { name: 'call-tool-failure', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await direct.dispose();
  });

  const summarize = async (tool: string, args: Record<string, unknown>) =>
    (await direct.callTool('summarize_ticket', { tool, args })).structuredContent;

  it("rejects with CalledToolError after the called tool's this.fail(error), with the error as cause", async () => {
    expect(await summarize('get_ticket', { id: 'T-9' })).toEqual({
      caught: true,
      calledToolError: true,
      code: 'CALLED_TOOL_FAILED',
      message: `Tool "get_ticket" failed: There's no ticket T-9.`,
      innerCode: 'NO_TICKET',
      innerTool: 'get_ticket',
      causeCode: 'NO_TICKET',
    });
  });

  it('rejects the same when the called tool throws the error', async () => {
    expect(await summarize('get_ticket', { id: 'T-9', how: 'throw' })).toMatchObject({
      code: 'CALLED_TOOL_FAILED',
      message: `Tool "get_ticket" failed: There's no ticket T-9.`,
      innerCode: 'NO_TICKET',
      causeCode: 'NO_TICKET',
    });
  });

  it('wraps a plain Error the called tool throws as its TOOL_EXECUTION_ERROR', async () => {
    expect(await summarize('get_ticket', { id: 'T-9', how: 'crash' })).toMatchObject({
      code: 'CALLED_TOOL_FAILED',
      innerCode: 'TOOL_EXECUTION_ERROR',
      causeCode: 'TOOL_EXECUTION_ERROR',
    });
  });

  it("wraps the flow's refusals: arguments the called tool's schema refuses, and an unknown tool", async () => {
    expect(await summarize('get_ticket', { id: 7 })).toMatchObject({
      code: 'CALLED_TOOL_FAILED',
      innerCode: 'INVALID_INPUT',
      innerTool: 'get_ticket',
    });
    expect(await summarize('no_such_tool', {})).toMatchObject({
      code: 'CALLED_TOOL_FAILED',
      innerCode: 'TOOL_NOT_FOUND',
      innerTool: 'no_such_tool',
    });
  });

  it('resolves with an isError result the called tool answers', async () => {
    expect(await summarize('errored_result', {})).toEqual({ caught: false, isError: true });
  });

  it('passes a credentials signal through two levels of this.callTool() unwrapped', async () => {
    const outer = await summarize('relay', { tool: 'needs_user', args: { what: 'credentials' } });

    expect(outer).toMatchObject({ caught: true, calledToolError: false, code: 'TOOL_CREDENTIALS_REQUIRED' });
  });

  it('passes a signal through unwrapped when the called tool passes it to this.fail()', async () => {
    const outer = await summarize('relay', { tool: 'needs_user', args: { what: 'capability' } });

    expect(outer).toMatchObject({ caught: true, calledToolError: false, code: 'MISSING_REQUIRED_CLIENT_CAPABILITY' });
  });
});

describe('this.callTool() under protocol 2026-07-28', () => {
  const originalNodeEnv = process.env['NODE_ENV'];
  let server: TestFetchServer;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'production';
    server = await createTestFetchServer({
      info: { name: 'call-tool-failure', version: '1.0.0' },
      apps: [DeskApp],
      elicitation: { enabled: true },
    });
  });

  afterAll(() => {
    if (originalNodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = originalNodeEnv;
  });

  const callRelay = (tool: string, args: Record<string, unknown>, capabilities: Record<string, unknown> = {}) =>
    rpc20260728(server.handler, 'tools/call', { name: 'relay', arguments: { tool, args } }, { capabilities });

  it('answers an uncaught failure as CALLED_TOOL_FAILED, naming the called tool and why', async () => {
    const { message } = await callRelay('get_ticket', { id: 'T-9' });

    expect(message.result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: `Tool "get_ticket" failed: There's no ticket T-9.` }],
      _meta: {
        code: 'CALLED_TOOL_FAILED',
        innerCode: 'NO_TICKET',
        innerTool: 'get_ticket',
        errorId: expect.any(String),
      },
    });
  });

  it("masks the called tool's internal error in production, and still names the tool", async () => {
    const { message } = await callRelay('get_ticket', { id: 'T-9', how: 'crash' });
    const result = message.result as { isError?: boolean; content: Array<{ text: string }>; _meta: unknown };

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^Tool "get_ticket" failed\. Please contact support with error ID: err_/);
    expect(JSON.stringify(result)).not.toContain('ECONNREFUSED');
    expect(result._meta).toMatchObject({
      code: 'CALLED_TOOL_FAILED',
      innerCode: 'TOOL_EXECUTION_ERROR',
      innerTool: 'get_ticket',
    });
    expect(result._meta).not.toHaveProperty('stack');
  });

  it('answers input_required for an elicitation two calls deep, and completes the call on retry', async () => {
    const elicitation = { elicitation: { form: {} } };
    const first = await callRelay('relay', { tool: 'needs_user', args: { what: 'elicit' } }, elicitation);
    const interim = first.message.result as { resultType: string; inputRequests: object; requestState: string };

    expect(first.message.error).toBeUndefined();
    expect(interim.resultType).toBe('input_required');

    const [key] = Object.keys(interim.inputRequests);
    const second = await rpc20260728(
      server.handler,
      'tools/call',
      {
        name: 'relay',
        arguments: { tool: 'relay', args: { tool: 'needs_user', args: { what: 'elicit' } } },
        inputResponses: { [key]: { action: 'accept', content: { ok: true } } },
        requestState: interim.requestState,
      },
      { capabilities: elicitation },
    );

    expect(second.message.result).toMatchObject({ resultType: 'complete', structuredContent: { answered: 'accept' } });
  });

  it('answers -32021 for a missing capability two calls deep, not a CALLED_TOOL_FAILED result', async () => {
    const { status, message } = await callRelay('relay', { tool: 'needs_user', args: { what: 'elicit' } });

    expect(status).toBe(400);
    expect(message.error).toMatchObject({ code: -32021, data: { code: 'MISSING_REQUIRED_CLIENT_CAPABILITY' } });
  });
});
