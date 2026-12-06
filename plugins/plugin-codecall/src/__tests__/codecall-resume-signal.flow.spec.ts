/**
 * A resumed run that a client signal stops (credentials, client input) is kept paused at the call that raised it, so
 * the client's retry of `codecall:resume`, the same request sent again, runs it again from there: the calls before it
 * are answered from the record, the arguments that corrected an earlier call are not applied to it, and the run is
 * never left `resuming`.
 */
import 'reflect-metadata';

import {
  App,
  connect,
  LogLevel,
  Tool,
  ToolContext,
  ToolCredentialsRequiredError,
  z,
  type CallToolResult,
  type DirectClient,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';

jest.setTimeout(30000);

const calls: string[] = [];
let githubConnected = false;

@Tool({ name: 'orders.get', description: 'Reads an order', inputSchema: { id: z.string() } })
class GetOrderTool extends ToolContext {
  async execute({ id }: { id: string }) {
    calls.push('orders.get');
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
    calls.push('orders.refund');
    return { refunded: cents };
  }
}

@Tool({ name: 'github.deploy', description: 'Deploys with GitHub credentials', inputSchema: {} })
class DeployTool extends ToolContext {
  async execute() {
    if (!githubConnected) throw new ToolCredentialsRequiredError({ toolId: 'github.deploy', providers: ['github'] });
    calls.push('github.deploy');
    return { deployed: true };
  }
}

@App({
  id: 'shop',
  name: 'Shop',
  tools: [GetOrderTool, RefundOrderTool, DeployTool],
  plugins: [CodeCallPlugin.init({ mode: 'codecall_only', runs: { storage: { type: 'memory' } } })],
})
class ShopApp {}

interface Answer {
  status: string;
  runId?: string;
  result?: unknown;
  paused?: { call: { position: number; tool: string } };
  error?: { code?: string };
}

async function call(client: DirectClient, tool: string, args: Record<string, unknown>): Promise<Answer> {
  try {
    const result = (await client.callTool(tool, args)) as CallToolResult;
    if (result.isError) return { status: 'error', error: { code: (result._meta as { code?: string })?.code } };
    return result.structuredContent as unknown as Answer;
  } catch (error: unknown) {
    return { status: 'error', error: { code: (error as { data?: { code?: string } }).data?.code } };
  }
}

const SCRIPT =
  "const order = await callTool('orders.get', { id: 'o1' });\n" +
  "const refund = await callTool('orders.refund', { id: 'o1', cents: -order.total });\n" +
  "const deploy = await callTool('github.deploy', {});\n" +
  'return { refund, deploy };';

describe('CodeCall: a resumed run a client signal stops', () => {
  let client: DirectClient;

  beforeAll(async () => {
    client = await connect(
      { info: { name: 'codecall-resume-signal', version: '1.0.0' }, apps: [ShopApp], logging: { level: LogLevel.Off } },
      { session: { id: 'resume-signal-session', user: { sub: 'ada' } } },
    );
  });

  afterAll(async () => {
    await client.close();
  });

  it('is kept paused at that call, and the retry runs it from there without running the calls before it again', async () => {
    const paused = await call(client, 'codecall:execute', { script: SCRIPT });
    expect(paused).toMatchObject({ paused: { call: { position: 2, tool: 'orders.refund' } } });
    const runId = paused.runId as string;

    const stopped = await call(client, 'codecall:resume', { runId, arguments: { id: 'o1', cents: 5 } });

    expect(stopped).toMatchObject({ status: 'error', error: { code: 'TOOL_CREDENTIALS_REQUIRED' } });
    expect(await call(client, 'codecall:status', { runId })).toMatchObject({ status: 'paused' });

    githubConnected = true;
    // The retry sends the request again as it was, with the arguments that corrected the refund
    const retried = await call(client, 'codecall:resume', { runId, arguments: { id: 'o1', cents: 5 } });

    expect(retried).toMatchObject({ status: 'ok', result: { refund: { refunded: 5 }, deploy: { deployed: true } } });
    expect(calls).toEqual(['orders.get', 'orders.refund', 'github.deploy']);
  });
});
