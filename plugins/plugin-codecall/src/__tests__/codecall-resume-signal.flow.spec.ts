/**
 * A resumed run that a client signal stops (credentials, client input) is kept paused at the call that raised it, so
 * the client's retry of `codecall:resume`, the same request sent again, runs it again from there: the calls before it
 * are answered from the record, the arguments that corrected an earlier call are not applied to it, however often the
 * signal comes back, a call the stop kept from its tool runs on the retry, and the run is never left `resuming`.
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

@Tool({ name: 'orders.label', description: 'Labels an order', inputSchema: { label: z.string() } })
class LabelOrderTool extends ToolContext {
  async execute({ label }: { label: string }) {
    calls.push('orders.label');
    return { labelled: label };
  }
}

@App({
  id: 'shop',
  name: 'Shop',
  tools: [GetOrderTool, RefundOrderTool, DeployTool, LabelOrderTool],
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

const REFUND_THEN =
  "const order = await callTool('orders.get', { id: 'o1' });\n" +
  "const refund = await callTool('orders.refund', { id: 'o1', cents: -order.total });\n";
const SCRIPT =
  REFUND_THEN + "const deploy = await callTool('github.deploy', { env: 'prod' });\nreturn { refund, deploy };";
/** Catches the deploy's failure and labels the order: the stop keeps the label from its tool. */
const CATCHING_SCRIPT =
  REFUND_THEN +
  "let deploy = 'failed';\n" +
  "try { deploy = await callTool('github.deploy', { env: 'prod' }); } catch {}\n" +
  "const label = await callTool('orders.label', { label: 'refunded' });\n" +
  'return { refund, deploy, label };';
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
  async function stoppedAtDeploy(script: string, credentialRequests: number): Promise<string> {
    credentialRequestsLeft = credentialRequests;
    const paused = await call(client, 'codecall:execute', { script });
    expect(paused).toMatchObject({ paused: { call: { position: 2, tool: 'orders.refund' } } });
    const runId = paused.runId as string;

    const stopped = await call(client, 'codecall:resume', { runId, arguments: CORRECTION });

    expect(stopped).toMatchObject({ status: 'error', error: { code: 'TOOL_CREDENTIALS_REQUIRED' } });
    expect(await call(client, 'codecall:status', { runId })).toMatchObject({ status: 'paused' });
    return runId;
  }

  it('is kept paused at that call, and the retry runs it from there without running the calls before it again', async () => {
    const runId = await stoppedAtDeploy(SCRIPT, 1);

    // The retry sends the request again as it was, with the arguments that corrected the refund
    const retried = await call(client, 'codecall:resume', { runId, arguments: CORRECTION });

    expect(retried).toMatchObject({ status: 'ok', result: { refund: { refunded: 5 }, deploy: { deployed: 'prod' } } });
    expect(calls).toEqual(['orders.get', 'orders.refund', 'github.deploy:prod']);
  });

  it('never applies the arguments that corrected the refund to the deploy, however often its signal comes back', async () => {
    const runId = await stoppedAtDeploy(SCRIPT, 2);

    const stoppedAgain = await call(client, 'codecall:resume', { runId, arguments: CORRECTION });
    expect(stoppedAgain).toMatchObject({ status: 'error', error: { code: 'TOOL_CREDENTIALS_REQUIRED' } });
    const retried = await call(client, 'codecall:resume', { runId, arguments: CORRECTION });

    expect(retried).toMatchObject({ status: 'ok', result: { refund: { refunded: 5 }, deploy: { deployed: 'prod' } } });
    expect(calls).toEqual(['orders.get', 'orders.refund', 'github.deploy:prod']);
  });

  it('keeps the record it judged whole: the paused record kept is the one that was checked to fit', async () => {
    const judged: string[] = [];
    const kept: string[] = [];
    const fitsWhole = CodeCallRunStore.prototype.fitsWhole;
    const keep = CodeCallRunStore.prototype.keep;
    jest.spyOn(CodeCallRunStore.prototype, 'fitsWhole').mockImplementation(function (this: CodeCallRunStore, ...args) {
      judged.push(JSON.stringify(args[1].pause));
      return fitsWhole.apply(this, args);
    });
    jest.spyOn(CodeCallRunStore.prototype, 'keep').mockImplementation(function (this: CodeCallRunStore, ...args) {
      if (args[1].status === 'paused') kept.push(JSON.stringify(args[1].pause));
      return keep.apply(this, args);
    });

    await stoppedAtDeploy(SCRIPT, 1);

    expect(kept).toHaveLength(2);
    expect(kept[1]).toContain('resentArgumentsHash');
    expect(judged).toEqual(kept);
  });

  it('runs a call the stop kept from its tool on the retry, rather than answering it with the stop', async () => {
    const runId = await stoppedAtDeploy(CATCHING_SCRIPT, 1);
    expect(calls).toEqual(['orders.get', 'orders.refund']);

    const retried = await call(client, 'codecall:resume', { runId, arguments: CORRECTION });

    expect(retried).toMatchObject({
      status: 'ok',
      result: { refund: { refunded: 5 }, deploy: { deployed: 'prod' }, label: { labelled: 'refunded' } },
    });
    expect(calls).toEqual(['orders.get', 'orders.refund', 'github.deploy:prod', 'orders.label']);
  });
});
