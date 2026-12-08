/**
 * #1752: a CodeCall run a call's request for client input (`INPUT_REQUIRED`, protocol 2026-07-28) stops, when the run
 * cannot be kept paused (here: an anonymous caller, whose runs keep no record). The request goes out only when the
 * client's retry, which runs the script again, repeats no call with effects; otherwise the run ends `tool_error`,
 * saying to call the tool on its own, and no call runs twice. A resumed run such a request stops is kept paused at the
 * stopped call, and a later resume runs none of the calls before it again.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';
import {
  App,
  connect,
  createWebFetchHandler,
  FrontMcpInstance,
  InputRequiredSignal,
  LogLevel,
  Tool,
  ToolContext,
  type CallToolResult,
  type DirectClient,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';

jest.setTimeout(30000);

const ran: string[] = [];

@Tool({
  name: 'orders.get',
  description: 'Reads an order',
  inputSchema: { id: z.string() },
  annotations: { readOnlyHint: true },
})
class GetOrderTool extends ToolContext {
  async execute({ id }: { id: string }) {
    ran.push('orders.get');
    return { id, total: 1250 };
  }
}

@Tool({
  name: 'orders.refund',
  description: 'Refunds part of an order',
  inputSchema: { id: z.string(), cents: z.number().int().positive() },
})
class RefundOrderTool extends ToolContext {
  async execute({ cents }: { id: string; cents: number }) {
    ran.push('orders.refund');
    return { refunded: cents };
  }
}

@Tool({ name: 'deploy.confirm', description: 'Asks the user to confirm a deploy', inputSchema: {} })
class ConfirmDeployTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Deploy to prod?', z.object({ ok: z.boolean() }));
    ran.push('deploy.confirm');
    return { confirmed: answer.status === 'accept' && answer.content?.ok === true };
  }
}

/** Asks for input as a 2026-07-28 request does, on any transport: the signal `this.elicit()` raises there. */
@Tool({ name: 'deploy.ask', description: 'Asks the client for input', inputSchema: {} })
class AskDeployTool extends ToolContext {
  async execute(): Promise<never> {
    throw new InputRequiredSignal(
      { 'elicitation-0': { method: 'elicitation/create', params: { message: 'Deploy to prod?' } } },
      'request-state',
    );
  }
}

const askAfter = (ms: number) =>
  new Promise<never>((_resolve, reject) =>
    setTimeout(
      () =>
        reject(
          new InputRequiredSignal(
            { [`elicitation-${ms}`]: { method: 'elicitation/create', params: { message: 'Which one?' } } },
            'request-state',
          ),
        ),
      ms,
    ),
  );

/** Asks for input a moment after it starts, and writes nothing. */
@Tool({ name: 'pick.first', description: 'Asks the client for input', inputSchema: {} })
class PickFirstTool extends ToolContext {
  async execute(): Promise<never> {
    return askAfter(20);
  }
}

/** Writes a note, then asks for input: a retry of the script writes it again. */
@Tool({ name: 'notes.ask', description: 'Writes a note, then asks the client for input', inputSchema: {} })
class WriteThenAskTool extends ToolContext {
  async execute(): Promise<never> {
    ran.push('notes.ask');
    return askAfter(30);
  }
}

@App({
  id: 'ops',
  name: 'Ops',
  tools: [GetOrderTool, RefundOrderTool, ConfirmDeployTool, AskDeployTool, PickFirstTool, WriteThenAskTool],
  plugins: [CodeCallPlugin.init({ mode: 'codecall_only', runs: { storage: { type: 'memory' } } })],
})
class OpsApp {}

interface RunAnswer {
  status: string;
  runId?: string;
  result?: unknown;
  paused?: { call: { position: number; tool: string } };
  error?: { toolName?: string; message?: string };
}

interface WireAnswer {
  result?: {
    resultType?: string;
    inputRequests?: Record<string, unknown>;
    requestState?: string;
    structuredContent?: RunAnswer;
  };
  error?: { message: string };
}

const CONFIRM_AFTER = (first: string) => `${first}\nreturn await callTool('deploy.confirm', {});`;

describe('CodeCall: a codecall.execute run a request for client input stops, on 2026-07-28', () => {
  let instance: FrontMcpInstance;
  let handler: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    instance = await FrontMcpInstance.createForGraph({
      info: { name: 'codecall-input-required-stop', version: '1.0.0' },
      apps: [OpsApp],
      logging: { level: LogLevel.Off },
      elicitation: { enabled: true },
    });
    handler = createWebFetchHandler(instance.getScopes()[0] as Parameters<typeof createWebFetchHandler>[0]);
  });

  beforeEach(() => {
    ran.length = 0;
  });

  async function execute(script: string, retry?: Record<string, unknown>): Promise<WireAnswer> {
    const response = await handler(
      new Request('http://localhost/', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'mcp-protocol-version': PROTOCOL_2026_07_28,
          'mcp-method': 'tools/call',
          'mcp-name': 'codecall.execute',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'codecall.execute',
            arguments: { script },
            ...retry,
            _meta: {
              [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
              [MCP_20260728_META.clientInfo]: { name: 'spec-client', version: '1.0.0' },
              [MCP_20260728_META.clientCapabilities]: { elicitation: { form: {} } },
            },
          },
        }),
      }),
    );
    return (await response.json()) as WireAnswer;
  }

  it('asks the client when only read-only calls ran before the stop, and the retry with its answer completes', async () => {
    const script = CONFIRM_AFTER(`await callTool('orders.get', { id: 'o1' });`);

    const asked = await execute(script);

    expect(asked.result?.resultType).toBe('input_required');
    const [key] = Object.keys(asked.result?.inputRequests ?? {});
    const answered = await execute(script, {
      inputResponses: { [key]: { action: 'accept', content: { ok: true } } },
      requestState: asked.result?.requestState,
    });

    expect(answered.result?.structuredContent).toMatchObject({ status: 'ok', result: { confirmed: true } });
    expect(ran).toEqual(['orders.get', 'orders.get', 'deploy.confirm']);
  });

  it('ends the run tool_error without asking when a call with effects ran before the stop', async () => {
    const asked = await execute(CONFIRM_AFTER(`await callTool('orders.refund', { id: 'o1', cents: 5 });`));

    expect(asked.result?.resultType).not.toBe('input_required');
    expect(asked.result?.structuredContent).toMatchObject({
      status: 'tool_error',
      error: { toolName: 'deploy.confirm' },
    });
    expect(asked.result?.structuredContent?.error?.message).toBe(
      'Tool "deploy.confirm" needs input from the client, which this run cannot wait for: "orders.refund" already ran, ' +
        'and a retry would run the script again. Call "deploy.confirm" on its own with codecall.invoke, then run what ' +
        'is left of the script.',
    );
    expect(ran).toEqual(['orders.refund']);
  });

  it('ends the run tool_error without asking when a parallel call that also asked wrote before it asked', async () => {
    const asked = await execute(
      "return await parallel(['pick', 'note'], (what) =>\n" +
        "  what === 'pick'\n" +
        "    ? callTool('pick.first', {}, { throwOnError: false })\n" +
        "    : callTool('notes.ask', {}, { throwOnError: false }),\n" +
        ');',
    );

    expect(asked.result?.resultType).not.toBe('input_required');
    expect(asked.result?.structuredContent).toMatchObject({ status: 'tool_error', error: { toolName: 'pick.first' } });
    expect(asked.result?.structuredContent?.error?.message).toContain('"notes.ask" already ran');
    expect(ran).toEqual(['notes.ask']);
  });

  it('asks the client when the script caught the request and the stop kept a call with effects from its tool', async () => {
    const asked = await execute(
      "await callTool('deploy.confirm', {}, { throwOnError: false });\n" +
        "return await callTool('orders.refund', { id: 'o1', cents: 5 });",
    );

    expect(asked.result?.resultType).toBe('input_required');
    expect(ran).toEqual([]);
  });
});

describe('CodeCall: a resumed run a request for client input stops', () => {
  let client: DirectClient;

  beforeAll(async () => {
    client = await connect(
      {
        info: { name: 'codecall-resumed-input-stop', version: '1.0.0' },
        apps: [OpsApp],
        logging: { level: LogLevel.Off },
      },
      { session: { id: 'resumed-input-stop-session', user: { sub: 'ada' } } },
    );
  });

  afterAll(async () => {
    await client.close();
  });

  beforeEach(() => {
    ran.length = 0;
  });

  const answerOf = async (tool: string, args: Record<string, unknown>): Promise<RunAnswer> =>
    ((await client.callTool(tool, args)) as CallToolResult).structuredContent as unknown as RunAnswer;

  it('is kept paused at the call that asks, and a later resume runs none of the calls before it again', async () => {
    const paused = await answerOf('codecall.execute', {
      script:
        "const order = await callTool('orders.get', { id: 'o1' });\n" +
        "await callTool('orders.refund', { id: 'o1', cents: -order.total });\n" +
        "return await callTool('deploy.ask', {});",
    });
    expect(paused).toMatchObject({ paused: { call: { position: 2, tool: 'orders.refund' } } });

    await expect(
      answerOf('codecall.resume', { runId: paused.runId, arguments: { id: 'o1', cents: 5 } }),
    ).rejects.toThrow('Additional input required');

    expect(await answerOf('codecall.status', { runId: paused.runId })).toMatchObject({
      status: 'paused',
      paused: { call: { position: 3, tool: 'deploy.ask' } },
    });
    await expect(answerOf('codecall.resume', { runId: paused.runId })).rejects.toThrow('Additional input required');
    expect(ran).toEqual(['orders.get', 'orders.refund']);
  });
});
