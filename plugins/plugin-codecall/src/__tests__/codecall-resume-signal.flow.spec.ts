/**
 * A resumed run that a client signal stops (credentials, client input) is kept paused at the call the signal stopped,
 * with the calls that ran before it, never left `resuming`, and the signal goes out unchanged. A later
 * `codecall.resume`, once the client has handled the signal, runs that call and what follows without running the
 * earlier calls again.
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

  it('is kept paused at the stopped call with the calls that ran, and the signal goes out unchanged', async () => {
    const keep = jest.spyOn(CodeCallRunStore.prototype, 'keep');

    const runId = await stoppedAtDeploy();

    expect(await call(client, 'codecall.status', { runId })).toMatchObject({
      status: 'paused',
      calls: 2,
      paused: { call: { position: 3, tool: 'github.deploy' } },
    });
    const [, kept] = keep.mock.calls[keep.mock.calls.length - 1];
    expect(kept).toMatchObject({
      status: 'paused',
      journal: [
        { tool: 'orders.get', outcome: 'success' },
        { tool: 'orders.refund', outcome: 'success', result: { refunded: 5 } },
      ],
      pause: { call: { position: 3, tool: 'github.deploy' }, client: { code: 'TOOL_CREDENTIALS_REQUIRED' } },
    });
    expect(kept.stoppedForClient).toBeUndefined();
    expect(calls).toEqual(['orders.get', 'orders.refund']);
  });

  it('runs only the stopped call and what follows on a later resume, once the client handled the signal', async () => {
    const runId = await stoppedAtDeploy();

    const resumed = await call(client, 'codecall.resume', { runId });

    expect(resumed).toMatchObject({
      status: 'ok',
      runId,
      result: { refund: { refunded: 5 }, deploy: { deployed: 'prod' } },
    });
    expect(calls).toEqual(['orders.get', 'orders.refund', 'github.deploy:prod']);
    expect(await call(client, 'codecall.resume', { runId })).toMatchObject({ error: { code: 'RUN_NOT_PAUSED' } });
  });
});
