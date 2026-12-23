/**
 * Cancelling a call of `codecall.execute`, `codecall.resume` or `codecall.invoke`: the tool it waits for gets the abort
 * on `this.signal`, the call ends at once with REQUEST_CANCELLED, and a resumed run is kept `cancelled`, or paused when
 * nothing of it ran yet.
 */
import 'reflect-metadata';

import {
  App,
  connect,
  LogLevel,
  Tool,
  ToolContext,
  z,
  type CalledToolError,
  type CallToolResult,
  type DirectClient,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';

function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

/** The state of the test that runs: made anew before each. */
let exportStarted: ReturnType<typeof gate>;
let exportMayEnd: ReturnType<typeof gate>;
let signalOfExport: AbortSignal | undefined;
let drive: (tools: ToolContext) => Promise<unknown>;
let onScriptReview: () => void = () => undefined;
let onQuestion: () => void | Promise<void> = () => undefined;

@Tool({ name: 'orders.export', description: 'Exports the orders', inputSchema: { format: z.enum(['csv', 'json']) } })
class ExportOrdersTool extends ToolContext {
  async execute({ format }: { format: 'csv' | 'json' }) {
    signalOfExport = this.signal;
    exportStarted.open();
    await exportMayEnd.opened;
    return { exported: format };
  }
}

@Tool({
  name: 'orders.refund',
  description: 'Refunds an order',
  inputSchema: { cents: z.number().int().positive() },
  annotations: { destructiveHint: true },
})
class RefundOrderTool extends ToolContext {
  async execute({ cents }: { cents: number }) {
    return { refunded: cents };
  }
}

/** Calls CodeCall's tools in process, with a signal of its own. */
@Tool({ name: 'driver', description: 'Runs the test', inputSchema: {}, codecall: { visibleInListTools: true } })
class DriverTool extends ToolContext {
  async execute() {
    return { answer: await drive(this) };
  }
}

@App({
  id: 'shop',
  name: 'Shop',
  tools: [ExportOrdersTool, DriverTool],
  plugins: [CodeCallPlugin.init({ mode: 'codecall_only', runs: { storage: { type: 'memory' } } })],
})
class ShopApp {}

@App({
  id: 'shop',
  name: 'Shop',
  tools: [RefundOrderTool, DriverTool],
  plugins: [
    CodeCallPlugin.init({
      mode: 'codecall_only',
      review: {
        policy: 'Refunds need a person',
        reviewer: async () => {
          onScriptReview();
          return { decision: 'allow' };
        },
      },
      runs: { storage: { type: 'memory' } },
    }),
  ],
})
class ReviewedShopApp {}

let client: DirectClient;

beforeAll(async () => {
  client = await connect(
    { info: { name: 'codecall-cancel', version: '1.0.0' }, apps: [ShopApp], logging: { level: LogLevel.Off } },
    { session: { id: 'cancel-session', user: { sub: 'ada' } } },
  );
});

afterAll(() => client.close());

beforeEach(() => {
  exportStarted = gate();
  exportMayEnd = gate();
  signalOfExport = undefined;
});

afterEach(() => exportMayEnd.open());

/** What `run` answers when it runs inside a tool of the server. */
async function inTool<T>(run: (tools: ToolContext) => Promise<T>): Promise<T> {
  drive = run;
  const result = (await client.callTool('driver', {})) as CallToolResult;
  const [first] = result.content;
  const text = first.type === 'text' ? first.text : '';
  if (result.isError) throw new Error(text);
  return ((result.structuredContent ?? JSON.parse(text)) as { answer: T }).answer;
}

/** Calls `name`, cancels it once its script's export runs, and returns the code it failed with. */
const cancelWhileExporting = (name: string, args: Record<string, unknown>) =>
  inTool(async (tools) => {
    const cancelled = new AbortController();
    const failure = tools.callTool(name, args, { signal: cancelled.signal }).then(
      () => 'answered',
      (error: CalledToolError) => error.innerCode,
    );
    await exportStarted.opened;
    cancelled.abort();
    return failure;
  });

async function callWith<T>(caller: DirectClient, name: string, args: Record<string, unknown>): Promise<T> {
  const result = (await caller.callTool(name, args)) as CallToolResult;
  if (result.isError) return result._meta as T;
  const [first] = result.content;
  return (result.structuredContent ?? JSON.parse(first.type === 'text' ? first.text : 'null')) as T;
}

const call = <T>(name: string, args: Record<string, unknown>) => callWith<T>(client, name, args);

/** A run paused at its export, whose format was refused. */
async function pausedRunId(): Promise<string> {
  const { runId, paused } = await call<{ runId: string; paused?: unknown }>('codecall.execute', {
    script: "return await callTool('orders.export', { format: 'xml' });",
  });
  expect(paused).toBeDefined();
  return runId;
}

const EXPORT = { format: 'csv' };

describe('CodeCall: a cancelled call', () => {
  it.each([
    ['codecall.execute', { script: `return await callTool('orders.export', ${JSON.stringify(EXPORT)});` }],
    ['codecall.invoke', { tool: 'orders.export', input: EXPORT }],
  ])('of %s aborts the signal of the tool it waits for', async (name, args) => {
    const cancelling = cancelWhileExporting(name, args);
    await exportStarted.opened;
    const aborted = new Promise<string>((resolve) => {
      const onAbort = () => resolve('aborted');
      if (signalOfExport?.aborted) onAbort();
      signalOfExport?.addEventListener('abort', onAbort);
    });
    expect(await aborted).toBe('aborted');
    // codecall.invoke answers with its tool; a script does not wait for it
    if (name === 'codecall.invoke') exportMayEnd.open();
    else expect(await cancelling).toBe('REQUEST_CANCELLED');
    await cancelling;
  });

  it('of codecall.resume ends the run: its status is cancelled, and it is not resumed again', async () => {
    const runId = await pausedRunId();

    const code = await cancelWhileExporting('codecall.resume', { runId, arguments: EXPORT });

    expect(code).toBe('REQUEST_CANCELLED');
    expect(await call('codecall.status', { runId })).toMatchObject({ runId, status: 'cancelled', calls: 1 });
    expect(await call('codecall.resume', { runId, arguments: EXPORT })).toMatchObject({ code: 'RUN_CANCELLED' });
  });

  describe('while CodeCall reviews it or asks a person', () => {
    let reviewed: DirectClient;
    const RESUMED = { cents: 5 };

    beforeAll(async () => {
      reviewed = await connect(
        {
          info: { name: 'codecall-cancel-reviewed', version: '1.0.0' },
          apps: [ReviewedShopApp],
          logging: { level: LogLevel.Off },
          elicitation: { enabled: true },
        },
        {
          session: { id: 'reviewed-session', user: { sub: 'ada' } },
          onElicitation: async () => {
            await onQuestion();
            return { action: 'accept', content: { approve: true } };
          },
        },
      );
    });

    afterAll(() => reviewed.close());

    afterEach(() => {
      onScriptReview = () => undefined;
      onQuestion = () => undefined;
    });

    /** Pauses a run at its refund, resumes it with a signal `cancelWhen` arranges to abort, and reads its status. */
    async function cancelledResume(cancelWhen: (cancel: () => void) => void) {
      const script = "return await callTool('orders.refund', { cents: -5 });";
      const { runId, paused } = await callWith<{ runId: string; paused?: unknown }>(reviewed, 'codecall.execute', {
        script,
      });
      expect(paused).toBeDefined();
      const cancelled = new AbortController();
      cancelWhen(() => cancelled.abort());
      drive = (tools) =>
        tools.callTool('codecall.resume', { runId, arguments: RESUMED }, { signal: cancelled.signal }).then(
          () => 'answered',
          (error: CalledToolError) => error.innerCode,
        );
      const { answer } = await callWith<{ answer: string }>(reviewed, 'driver', {});
      expect(answer).toBe('REQUEST_CANCELLED');
      return { runId, ...(await callWith<{ status: string }>(reviewed, 'codecall.status', { runId })) };
    }

    it('leaves a resumed run paused when its script is still reviewed, to be resumed later', async () => {
      const { runId, status } = await cancelledResume((cancel) => {
        onScriptReview = cancel;
      });
      expect(status).toBe('paused');

      onScriptReview = () => undefined;
      expect(await callWith(reviewed, 'codecall.resume', { runId, arguments: RESUMED })).toMatchObject({
        status: 'ok',
        result: { refunded: 5 },
      });
    });

    it.each(['answers', 'does not answer'])(
      'ends a resumed run when a person is asked to approve its call, who then %s',
      async (how) => {
        const answered = gate();
        const { status } = await cancelledResume((cancel) => {
          onQuestion = () => {
            cancel();
            return how === 'answers' ? undefined : answered.opened;
          };
        });
        answered.open();
        expect(status).toBe('cancelled');
      },
    );

    it('ends a codecall.invoke at once, also when the person does not answer', async () => {
      const answered = gate();
      const cancelled = new AbortController();
      onQuestion = () => {
        cancelled.abort();
        return answered.opened;
      };
      const args = { tool: 'orders.refund', input: RESUMED };
      drive = (tools) =>
        tools.callTool('codecall.invoke', args, { signal: cancelled.signal }).then(
          () => 'answered',
          (error: CalledToolError) => error.innerCode,
        );

      expect(await callWith(reviewed, 'driver', {})).toEqual({ answer: 'REQUEST_CANCELLED' });
      answered.open();
    });
  });
});
