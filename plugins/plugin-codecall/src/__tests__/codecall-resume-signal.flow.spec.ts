/**
 * A resumed run that a client signal stops (credentials, client input) is kept as `tool_error` with the calls that ran,
 * never left `resuming`, and the signal goes out unchanged. A later `codecall.resume` of it says the script must run
 * again with `codecall.execute` once the client has handled the signal.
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
import { CodeCallRunStore } from '../runs/run-record.store';

jest.setTimeout(30000);

const calls: string[] = [];
/** How many more deploys ask for GitHub credentials. */
let credentialRequestsLeft = 0;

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

@Tool({ name: 'github.deploy', description: 'Deploys with GitHub credentials', inputSchema: { env: z.string() } })
class DeployTool extends ToolContext {
  async execute({ env }: { env: string }) {
    if (credentialRequestsLeft > 0) {
      credentialRequestsLeft -= 1;
      throw new ToolCredentialsRequiredError({ toolId: 'github.deploy', providers: ['github'] });
    }
    calls.push(`github.deploy:${env}`);
    return { deployed: env };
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
  calls?: number;
  error?: { code?: string; message?: string };
}

async function call(client: DirectClient, tool: string, args: Record<string, unknown>): Promise<Answer> {
  try {
    const result = (await client.callTool(tool, args)) as CallToolResult;
    if (!result.isError) return result.structuredContent as unknown as Answer;
    const message = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
    return { status: 'error', error: { code: (result._meta as { code?: string })?.code, message } };
  } catch (error: unknown) {
    const { message, data } = error as { message?: string; data?: { code?: string } };
    return { status: 'error', error: { code: data?.code, message } };
  }
}

const REFUND_THEN =
  "const order = await callTool('orders.get', { id: 'o1' });\n" +
  "const refund = await callTool('orders.refund', { id: 'o1', cents: -order.total });\n";
const SCRIPT =
  REFUND_THEN + "const deploy = await callTool('github.deploy', { env: 'prod' });\nreturn { refund, deploy };";
const CORRECTION = { id: 'o1', cents: 5 };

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

  beforeEach(() => {
    calls.length = 0;
    jest.restoreAllMocks();
  });

  /** A run paused at the refund, whose resume with the corrected refund the deploy's credential request stops. */
  async function stoppedAtDeploy(): Promise<string> {
    credentialRequestsLeft = 1;
    const paused = await call(client, 'codecall.execute', { script: SCRIPT });
    expect(paused).toMatchObject({ paused: { call: { position: 2, tool: 'orders.refund' } } });
    const runId = paused.runId as string;

    const stopped = await call(client, 'codecall.resume', { runId, arguments: CORRECTION });

    expect(stopped).toMatchObject({ status: 'error', error: { code: 'TOOL_CREDENTIALS_REQUIRED' } });
    return runId;
  }

  it('is kept as tool_error with the calls that ran, and the signal goes out unchanged', async () => {
    const keep = jest.spyOn(CodeCallRunStore.prototype, 'keep');

    const runId = await stoppedAtDeploy();

    expect(await call(client, 'codecall.status', { runId })).toMatchObject({ status: 'tool_error', calls: 3 });
    const [, kept] = keep.mock.calls[keep.mock.calls.length - 1];
    expect(kept).toMatchObject({
      status: 'tool_error',
      stoppedForClient: true,
      journal: [
        { tool: 'orders.get', outcome: 'success' },
        { tool: 'orders.refund', outcome: 'success' },
        { tool: 'github.deploy', outcome: 'failure' },
      ],
    });
    expect(kept.pause).toBeUndefined();
    expect(calls).toEqual(['orders.get', 'orders.refund']);
  });

  it('answers a later resume with RUN_NOT_PAUSED, which warns that running the script again repeats its writes', async () => {
    const runId = await stoppedAtDeploy();

    const resumedAgain = await call(client, 'codecall.resume', { runId, arguments: CORRECTION });

    expect(resumedAgain.error?.code).toBe('RUN_NOT_PAUSED');
    expect(resumedAgain.error?.message).toMatch(/needed the client \(credentials or input\)/);
    expect(resumedAgain.error?.message).toMatch(/codecall.execute repeats every call, writes that completed/);
    expect(resumedAgain.error?.message).toMatch(/To fix: .*whose writes are idempotent.*\(call codecall.execute\)/);
    expect(calls).toEqual(['orders.get', 'orders.refund']);
  });
});
