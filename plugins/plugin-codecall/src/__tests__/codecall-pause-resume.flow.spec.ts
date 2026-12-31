/**
 * Pause and resume through a real server, on both runtimes: a run whose call fails input validation, or is refused by
 * a call-phase review decision, is kept `paused` before that call; `codecall.resume` runs it again from its journal,
 * once, with the calls before it answered from their recorded results, the paused call live with corrected arguments,
 * and the same clock values; `codecall.status` and `codecall.cancel` read and end it; and another instance sharing the
 * storage resumes it too.
 */
import 'reflect-metadata';

import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  App,
  connect,
  InvalidInputError,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Plugin,
  Tool,
  ToolContext,
  ToolHook,
  z,
  type CallToolResult,
  type ConnectOptions,
  type DirectClient,
  type LogRecord,
} from '@frontmcp/sdk';
import { mkdtemp, rm, type StorageConfig } from '@frontmcp/utils';

import CodeCallPlugin from '../codecall.plugin';
import type { CodeCallPluginOptionsInput, CodeCallVmRuntime } from '../codecall.types';
import { KeptValueCalls } from '../kept-values/kept-value-calls';
import { RunReview } from '../review/run-review';
import { callIdempotencyKey } from '../runs/call-idempotency-key';
import { CodeCallRunStore } from '../runs/run-record.store';
import { CodeCallRunStoreToken, type CodeCallRunRecord } from '../runs/run-record.types';
import { RunReplay } from '../runs/run-replay';
import EnclaveService from '../services/enclave.service';

jest.setTimeout(30000);

const calls: Array<{ tool: string; args: unknown; key?: string }> = [];

function called(tool: string): number {
  return calls.filter((call) => call.tool === tool).length;
}

@Tool({ name: 'orders.get', description: 'Reads an order', inputSchema: { id: z.string() } })
class GetOrderTool extends ToolContext {
  async execute({ id }: { id: string }) {
    calls.push({ tool: 'orders.get', args: { id } });
    return { id, total: 1250 };
  }
}

let archiveIsOn = true;

@Tool({
  name: 'reports.archive',
  description: 'Archives the reports',
  inputSchema: {},
  enabled: { get: () => archiveIsOn, subscribe: () => () => undefined },
})
class ArchiveReportsTool extends ToolContext {
  async execute() {
    return { archived: true };
  }
}

@Tool({ name: 'reports.list', description: 'Lists the reports', inputSchema: {} })
class ListReportsTool extends ToolContext {
  async execute() {
    return { reports: [] };
  }
}

@Tool({
  name: 'orders.note',
  description: 'Adds a note to an order',
  inputSchema: { id: z.string(), text: z.string() },
})
class NoteOrderTool extends ToolContext {
  async execute(args: { id: string; text: string }) {
    calls.push({ tool: 'orders.note', args });
    return { noted: true };
  }
}

let refundHeld: Promise<void> | undefined;

@Tool({
  name: 'orders.refund',
  description: 'Refunds part of an order',
  inputSchema: { id: z.string(), cents: z.number().int().positive() },
})
class RefundOrderTool extends ToolContext {
  async execute(args: { id: string; cents: number }) {
    calls.push({ tool: 'orders.refund', args, key: this.idempotencyKey });
    await refundHeld;
    return { refunded: args.cents };
  }
}

@Tool({ name: 'mail.send', description: 'Sends an email', inputSchema: { to: z.string().email() } })
class SendMailTool extends ToolContext {
  async execute(args: { to: string }) {
    calls.push({ tool: 'mail.send', args });
    return { sent: args.to };
  }
}

@Tool({
  name: 'orders.lookup',
  description: 'Looks an order up by number',
  inputSchema: { number: z.number().int().positive() },
  annotations: { readOnlyHint: true },
})
class LookupOrderTool extends ToolContext {
  async execute(args: { number: number }) {
    calls.push({ tool: 'orders.lookup', args });
    return { id: `o${args.number}` };
  }
}

/** Holds a peek before its tool, or in it, until a test lets it go on. */
let peekHeld: { at: 'hook' | 'tool'; until: Promise<void> } | undefined;
const heldAt = async (place: 'hook' | 'tool') => (peekHeld?.at === place ? peekHeld.until : undefined);

@Plugin({ name: 'peek-holder' })
class PeekHolderPlugin {
  @ToolHook.Will('execute')
  async hold(flowCtx: { rawInput?: { request?: { params?: { name?: string } } } }) {
    if (flowCtx.rawInput?.request?.params?.name === 'orders.peek') await heldAt('hook');
  }
}

@Tool({
  name: 'orders.peek',
  description: 'Peeks at an order',
  inputSchema: { id: z.string() },
  annotations: { readOnlyHint: true },
})
class PeekOrderTool extends ToolContext {
  async execute(args: { id: string }) {
    calls.push({ tool: 'orders.peek', args });
    await heldAt('tool');
    return { id: args.id };
  }
}

@Tool({
  name: 'orders.void',
  description: 'Voids an order for good',
  inputSchema: { id: z.string() },
  annotations: { destructiveHint: true },
})
class VoidOrderTool extends ToolContext {
  async execute(args: { id: string }) {
    calls.push({ tool: 'orders.void', args });
    return { voided: args.id };
  }
}

@Tool({ name: 'orders.strict', description: 'Refuses its input itself, after it ran', inputSchema: {} })
class StrictTool extends ToolContext {
  async execute(): Promise<never> {
    calls.push({ tool: 'orders.strict', args: {} });
    throw new InvalidInputError('The order is locked');
  }
}

@Tool({
  name: 'runs.read',
  description: "Reads a run record as the caller's owner",
  inputSchema: { runId: z.string() },
  codecall: { visibleInListTools: true, enabledInCodeCall: false },
})
class ReadRunTool extends ToolContext {
  async execute({ runId }: { runId: string }) {
    return { record: (await this.get(CodeCallRunStoreToken).read(runId, this)) ?? null };
  }
}

function serverConfig(options: CodeCallPluginOptionsInput, elicitation = false) {
  @App({
    id: 'shop',
    name: 'Shop',
    tools: [
      ArchiveReportsTool,
      ListReportsTool,
      GetOrderTool,
      NoteOrderTool,
      RefundOrderTool,
      StrictTool,
      ReadRunTool,
      SendMailTool,
      LookupOrderTool,
      PeekOrderTool,
      VoidOrderTool,
    ],
    plugins: [CodeCallPlugin.init({ mode: 'codecall_only', ...options }), PeekHolderPlugin],
  })
  class ShopApp {}

  return {
    info: { name: 'codecall-pause-resume', version: '1.0.0' },
    apps: [ShopApp],
    logging: { level: LogLevel.Off },
    ...(elicitation && { elicitation: { enabled: true } }),
  };
}

interface Answer {
  status: string;
  runId?: string;
  result?: unknown;
  paused?: { call: { position: number; tool: string }; expiresAt: string };
  error?: { message: string; code?: string };
  findings?: Array<{ rule: string }>;
}

function answerOf<T = Answer>(result: CallToolResult): T {
  if (result.structuredContent) return result.structuredContent as T;
  const [first] = result.content;
  if (first?.type !== 'text') throw new Error('the tool returned no text content');
  try {
    return JSON.parse(first.text) as T;
  } catch {
    return { status: 'error', error: { message: first.text } } as T;
  }
}

async function call<T = Answer>(client: DirectClient, tool: string, args: Record<string, unknown>): Promise<T> {
  try {
    return answerOf<T>((await client.callTool(tool, args)) as CallToolResult);
  } catch (error: unknown) {
    const { message, code } = error as { message: string; code?: string };
    return { status: 'error', error: { message, code } } as T;
  }
}

const PAUSING_SCRIPT =
  'const at = Date.now();\n' +
  "const order = await callTool('orders.get', { id: 'o1' });\n" +
  "await callTool('orders.note', { id: 'o1', text: 'refund asked' });\n" +
  "const refund = await callTool('orders.refund', { id: 'o1', cents: -order.total });\n" +
  'return { at, refund };';

let dir: string;
const clients: DirectClient[] = [];

async function open(
  config: ReturnType<typeof serverConfig>,
  session: string,
  options: Omit<ConnectOptions, 'session'> = {},
): Promise<DirectClient> {
  const client = await connect(config, { session: { id: session, user: { sub: 'ada' } }, ...options });
  clients.push(client);
  return client;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'codecall-pause-resume-'));
});

beforeEach(() => {
  calls.length = 0;
});

afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe.each<CodeCallVmRuntime>(['node-vm', 'interpreter'])('pausing and resuming on the %s runtime', (runtime) => {
  const options = (storage: StorageConfig = { type: 'memory' }): CodeCallPluginOptionsInput => ({
    vm: { preset: 'secure', runtime },
    runs: { storage },
  });

  it('answers a keep and a recall before the paused call from the record, after the kept value changed', async () => {
    const client = await open(serverConfig(options()), `keep-${runtime}`);
    const keptValueCalls = jest.spyOn(KeptValueCalls.prototype, 'call');
    const script =
      "await keep('order', { id: 'o1' });\n" +
      "const kept = await recall('order');\n" +
      "const refund = await callTool('orders.refund', { id: kept.id, cents: -1 });\n" +
      'return { kept, refund };';

    const paused = await call(client, 'codecall.execute', { script });
    expect(paused).toMatchObject({ status: 'tool_error', paused: { call: { position: 3, tool: 'orders.refund' } } });
    const keptAgain = "await keep('order', { id: 'o2' });\nreturn 1;";
    expect(await call(client, 'codecall.execute', { script: keptAgain })).toMatchObject({ status: 'ok' });
    keptValueCalls.mockClear();

    const resumed = await call(client, 'codecall.resume', {
      runId: paused.runId,
      arguments: { id: 'o1', cents: 5 },
    });

    expect(resumed).toMatchObject({
      status: 'ok',
      result: { kept: { id: 'o1' }, refund: { refunded: 5 } },
      kept: ['order'],
    });
    expect(keptValueCalls).not.toHaveBeenCalled();
    const recalled = await call(client, 'codecall.execute', { script: "return await recall('order');" });
    expect(recalled).toMatchObject({ status: 'ok', result: { id: 'o2' } });
  });

  it('pauses before a call whose input is refused, and resumes it with corrected arguments, once', async () => {
    const client = await open(serverConfig(options()), `pause-${runtime}`);

    const paused = await call(client, 'codecall.execute', { script: PAUSING_SCRIPT });

    expect(paused).toMatchObject({
      status: 'tool_error',
      runId: expect.any(String),
      paused: { call: { position: 3, tool: 'orders.refund' }, expiresAt: expect.any(String) },
    });
    expect([called('orders.get'), called('orders.note'), called('orders.refund')]).toEqual([1, 1, 0]);
    const runId = paused.runId as string;
    expect(await call(client, 'codecall.status', { runId })).toMatchObject({ status: 'paused', calls: 2 });
    const record = (await call<{ record: CodeCallRunRecord }>(client, 'runs.read', { runId })).record;
    expect(record).toMatchObject({
      status: 'paused',
      clock: [expect.any(Number)],
      journal: [{ arrivedAtMs: expect.any(Number) }, { arrivedAtMs: expect.any(Number) }],
      pause: { call: { position: 3, arrivedAtMs: expect.any(Number) } },
    });

    const resumed = await call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 1250 } });

    expect(resumed).toMatchObject({
      status: 'ok',
      runId,
      result: { at: record.clock?.[0], refund: { refunded: 1250 } },
    });
    expect([called('orders.get'), called('orders.note'), called('orders.refund')]).toEqual([1, 1, 1]);
    expect(calls.at(-1)?.key).toBe(callIdempotencyKey(runId, 2));
    expect(await call(client, 'codecall.status', { runId })).toMatchObject({ status: 'ok', calls: 3 });

    const again = await call(client, 'codecall.resume', { runId });
    expect(again).toMatchObject({
      status: 'error',
      error: { message: expect.stringContaining('is not paused: it is ok') },
    });
    expect(called('orders.refund')).toBe(1);
  });

  it('refuses corrected arguments that would not let the pause be kept whole, and keeps the run paused as it was', async () => {
    const small = { ...options(), runs: { storage: { type: 'memory' as const }, maxRecordBytes: 8 * 1024 } };
    const client = await open(serverConfig(small), `too-large-${runtime}`);
    const { runId } = await call(client, 'codecall.execute', { script: PAUSING_SCRIPT });

    const refused = await call(client, 'codecall.resume', { runId, arguments: { id: 'o'.repeat(9000), cents: 5 } });

    expect(refused).toMatchObject({
      status: 'error',
      error: { message: expect.stringContaining('runs.maxRecordBytes') },
    });
    expect(called('orders.refund')).toBe(0);
    const record = (await call<{ record: CodeCallRunRecord }>(client, 'runs.read', { runId })).record;
    expect(record).toMatchObject({ status: 'paused', journal: [{}, {}], pause: { call: { position: 3 } } });
    expect(record.omittedEntries).toBeUndefined();
    expect(record.pause?.arguments).toBeUndefined();
    expect(await call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 5 } })).toMatchObject({
      status: 'ok',
      result: { refund: { refunded: 5 } },
    });
    expect([called('orders.get'), called('orders.note'), called('orders.refund')]).toEqual([1, 1, 1]);
  });

  it('refuses corrected arguments the bulk-operation check matches, and keeps the run paused with them', async () => {
    const client = await open(serverConfig(options()), `bulk-${runtime}`);
    const { runId } = await call(client, 'codecall.execute', { script: PAUSING_SCRIPT });

    const refused = await call(client, 'codecall.resume', { runId, arguments: { id: '*', cents: 5 } });

    expect(refused).toMatchObject({
      status: 'denied',
      runId,
      reason:
        'Suspicious pattern detected: Bulk/batch operation detected [BULK_OPERATION]; the run was not resumed: ' +
        'send other arguments with codecall.resume, and "position": 3',
      paused: { call: { position: 3 } },
    });
    expect(called('orders.refund')).toBe(0);
    const record = (await call<{ record: CodeCallRunRecord }>(client, 'runs.read', { runId })).record;
    expect(record).toMatchObject({
      status: 'paused',
      pause: { call: { position: 3 }, arguments: { id: '*', cents: 5 } },
    });
    expect(await call(client, 'codecall.resume', { runId })).toMatchObject({ status: 'denied', paused: {} });
    expect(await call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 5 } })).toMatchObject({
      status: 'ok',
      result: { refund: { refunded: 5 } },
    });
  });

  it('pauses again when the resumed call is refused again, keeping the first start and the corrected arguments', async () => {
    const client = await open(serverConfig(options()), `again-${runtime}`);
    const { runId } = await call(client, 'codecall.execute', { script: PAUSING_SCRIPT });

    const second = await call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 0 } });

    expect(second).toMatchObject({ status: 'tool_error', runId, paused: { call: { position: 3 } } });
    const pauseOf = async () =>
      (await call<{ record: CodeCallRunRecord }>(client, 'runs.read', { runId })).record.pause;
    expect(await pauseOf()).toMatchObject({ arguments: { id: 'o1', cents: 0 } });
    expect(await call(client, 'codecall.resume', { runId })).toMatchObject({ status: 'tool_error', paused: {} });
    expect(await pauseOf()).toMatchObject({ arguments: { id: 'o1', cents: 0 } });
    expect(await call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 5 } })).toMatchObject({
      status: 'ok',
    });
    expect([called('orders.get'), called('orders.note'), called('orders.refund')]).toEqual([1, 1, 1]);
  });

  it('keeps how many lines of output the paused run wrote, and gives the resumed run each line once', async () => {
    const client = await open(serverConfig(options()), `outputs-${runtime}`);
    const script =
      "mcpLog('info', 'before');\n" +
      "const refund = await callTool('orders.refund', { id: 'o1', cents: -1 });\n" +
      "mcpLog('info', 'after');\nreturn refund.refunded;";
    const { runId } = await call(client, 'codecall.execute', { script });
    const record = (await call<{ record: CodeCallRunRecord }>(client, 'runs.read', { runId })).record;
    expect(record).toMatchObject({ status: 'paused', outputs: 1 });

    const resumed = await call<Answer & { logs?: string[] }>(client, 'codecall.resume', {
      runId,
      arguments: { id: 'o1', cents: 3 },
    });

    expect(resumed).toMatchObject({ status: 'ok', result: 3, logs: ['[mcp:info] before', '[mcp:info] after'] });
  });

  it('lets one of two resumes at once run the run', async () => {
    const client = await open(serverConfig(options()), `race-${runtime}`);
    const { runId } = await call(client, 'codecall.execute', { script: PAUSING_SCRIPT });

    const answers = await Promise.all(
      [1, 2].map(() => call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 1 } })),
    );

    expect(answers.map((answer) => answer.status).sort()).toEqual(['error', 'ok']);
    expect(called('orders.refund')).toBe(1);
  });

  it('does not pause when the tool ran and refused its input itself, or the script caught the refusal', async () => {
    const client = await open(serverConfig(options()), `no-pause-${runtime}`);

    const ranTool = await call(client, 'codecall.execute', {
      script: "await callTool('orders.get', { id: 'o1' });\nreturn await callTool('orders.strict', {});",
    });
    const caught = await call(client, 'codecall.execute', {
      script:
        "const refund = await callTool('orders.refund', { id: 'o1', cents: -1 }, { throwOnError: false });\n" +
        'return refund.success;',
    });

    expect(ranTool).toMatchObject({ status: 'tool_error', error: { code: 'VALIDATION' } });
    expect(ranTool).not.toHaveProperty('paused');
    expect(caught).toMatchObject({ status: 'ok', result: false });
    expect(caught).not.toHaveProperty('paused');
  });

  it('answers not found after the wait, to another owner, and for a cancelled run it says so', async () => {
    const config = serverConfig({ ...options(), runs: { storage: { type: 'memory' }, pause: { waitSeconds: 60 } } });
    const client = await open(config, `limits-${runtime}`);
    const stranger = await open(config, `stranger-${runtime}`);
    const expiring = await call(client, 'codecall.execute', { script: PAUSING_SCRIPT });
    const cancelled = await call(client, 'codecall.execute', { script: PAUSING_SCRIPT });

    expect(await call(stranger, 'codecall.resume', { runId: expiring.runId })).toMatchObject({
      error: { message: expect.stringContaining('was not found') },
    });
    expect(await call(client, 'codecall.cancel', { runId: cancelled.runId })).toMatchObject({ status: 'cancelled' });
    expect(await call(client, 'codecall.resume', { runId: cancelled.runId })).toMatchObject({
      error: { message: expect.stringContaining('was cancelled: it is not resumed') },
    });
    const { record } = await call<{ record: CodeCallRunRecord }>(client, 'runs.read', { runId: cancelled.runId });
    expect(record).toMatchObject({ status: 'cancelled', startedAt: expect.any(String), endedAt: expect.any(String) });
    expect(record.journal.map(({ tool, outcome }) => [tool, outcome])).toEqual([
      ['orders.get', 'success'],
      ['orders.note', 'success'],
    ]);
    for (const kept of [record, ...record.journal]) {
      for (const replayed of ['pause', 'clock', 'random', 'outputs', 'result', 'arguments']) {
        expect(kept).not.toHaveProperty(replayed);
      }
    }

    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 61_000);
    expect(await call(client, 'codecall.resume', { runId: expiring.runId })).toMatchObject({
      error: { message: expect.stringContaining('was not found') },
    });
    expect(called('orders.refund')).toBe(0);
  });

  it('pauses before a call a call-phase review decision refused, and reviews it again on resume', async () => {
    const client = await open(serverConfig({ ...options(), review: {} }), `review-${runtime}`);
    const script =
      "const order = await callTool('orders.get', { id: 'o1' });\n" +
      "return await callTool('orders.refund', { id: 'o1', cents: String(order.total) });";

    const paused = await call(client, 'codecall.execute', { script });

    expect(paused).toMatchObject({ status: 'needs_changes', paused: { call: { position: 2, tool: 'orders.refund' } } });
    expect(
      await call(client, 'codecall.resume', { runId: paused.runId, arguments: { id: 'o1', cents: 'x' } }),
    ).toMatchObject({ status: 'needs_changes', paused: { call: { position: 2 } } });
    expect(
      await call(client, 'codecall.resume', { runId: paused.runId, arguments: { id: 'o1', cents: 1250 } }),
    ).toMatchObject({ status: 'ok', result: { refunded: 1250 } });
    expect([called('orders.get'), called('orders.refund')]).toEqual([1, 1]);
  });

  it('answers a call beside the paused one from the record when its tool ran and then refused its own input', async () => {
    const client = await open(serverConfig(options()), `beside-${runtime}`);
    const script =
      "const done = await parallel(['refund', 'strict'], (which) =>\n" +
      "  which === 'refund'\n" +
      "    ? callTool('orders.refund', { id: 'o1', cents: -1 })\n" +
      "    : callTool('orders.strict', {}, { throwOnError: false }),\n" +
      ');\nreturn done.length;';

    const paused = await call(client, 'codecall.execute', { script });
    expect(paused).toMatchObject({ paused: { call: { tool: 'orders.refund' } } });
    const resumed = await call(client, 'codecall.resume', { runId: paused.runId, arguments: { id: 'o1', cents: 2 } });

    expect(resumed).toMatchObject({ status: 'ok', result: 2 });
    expect([called('orders.refund'), called('orders.strict')]).toEqual([1, 1]);
  });
});

describe.each<CodeCallVmRuntime>(['node-vm', 'interpreter'])('resuming safely on the %s runtime', (runtime) => {
  const vm = { preset: 'secure' as const, runtime };

  it("puts corrected arguments before the server's reviewers before it claims the run", async () => {
    const reviewer = jest.fn(({ code }: { code: string }) =>
      code.includes('evil.com')
        ? { decision: 'denied' as const, reason: 'Mail goes to our own domain only' }
        : { decision: 'allow' as const },
    );
    const client = await open(
      serverConfig({ vm, runs: { storage: { type: 'memory' } }, review: { reviewer, policy: 'Own mail' } }),
      `reviewers-${runtime}`,
    );
    const paused = await call(client, 'codecall.execute', {
      script: "return await callTool('mail.send', { to: 'ops' });",
    });
    expect(paused).toMatchObject({ status: 'tool_error', paused: { call: { position: 1, tool: 'mail.send' } } });

    const refused = await call(client, 'codecall.resume', { runId: paused.runId, arguments: { to: 'x@evil.com' } });

    expect(refused).toMatchObject({
      status: 'denied',
      reason: 'Mail goes to our own domain only',
      runId: paused.runId,
      paused: { call: { position: 1, tool: 'mail.send' } },
    });
    expect(called('mail.send')).toBe(0);
    expect(await call(client, 'codecall.status', { runId: paused.runId })).toMatchObject({ status: 'paused' });
    expect(
      await call(client, 'codecall.resume', { runId: paused.runId, arguments: { to: 'ops@example.com' } }),
    ).toMatchObject({
      status: 'ok',
      result: { sent: 'ops@example.com' },
    });
  });

  describe('when a tool whose result the run replays is not allowed any more', () => {
    const refusedOnResume = async (name: string) => {
      const client = await open(serverConfig({ vm, runs: { storage: { type: 'memory' } } }), `${name}-${runtime}`);
      const { runId } = await call(client, 'codecall.execute', {
        script:
          "await callTool('reports.archive', {});\nawait callTool('orders.note', { id: 'o1', text: 'refund' });\n" +
          "return await callTool('orders.refund', { id: 'o1', cents: -1 });",
      });
      const resume = () => call<Answer & { reason?: string }>(client, 'codecall.resume', { runId, arguments: REFUND });
      archiveIsOn = false;
      const refused = await resume().finally(() => (archiveIsOn = true));
      return { client, runId, refused, resume };
    };
    const REFUND = { id: 'o1', cents: 5 };

    it('says that the run is still paused, and to cancel it before its calls are sent in a new script', async () => {
      const { client, runId, refused, resume } = await refusedOnResume('replay-refused');

      expect(refused).toMatchObject({ status: 'denied', runId, paused: { call: { tool: 'orders.refund' } } });
      expect(refused.reason).toBe(
        'Tool "reports.archive", whose result the run would replay, is no longer allowed for this caller; ' +
          'the run was not resumed; "reports.archive", "orders.note" already ran; ' +
          'cancel this run with codecall.cancel before you send the calls that did not run in a new script',
      );
      await call(client, 'codecall.cancel', { runId });
      const script = `return await callTool('orders.refund', ${JSON.stringify(REFUND)});`;
      expect(await call(client, 'codecall.execute', { script })).toMatchObject({ status: 'ok' });
      expect(await resume()).toMatchObject({ error: { message: expect.stringContaining('was cancelled') } });
      expect([called('orders.note'), called('orders.refund')]).toEqual([1, 1]);
    });

    it('resumes the run once the tool is allowed again', async () => {
      const { resume } = await refusedOnResume('replay-allowed-again');

      expect(await resume()).toMatchObject({ status: 'ok', result: { refunded: 5 } });
      expect([called('orders.note'), called('orders.refund')]).toEqual([1, 1]);
    });
  });

  it('asks to resume the run when a call goes to another tool than the one its script was reviewed with', async () => {
    const review = { reviewer: () => ({ decision: 'allow' as const }), policy: 'Any' };
    const config = serverConfig({ vm, runs: { storage: { type: 'memory' } }, review });
    const client = await open(config, `another-tool-${runtime}`);
    const reachesAnother = jest.spyOn(
      RunReview.prototype as unknown as { runsAnotherTool(toolName: string): boolean },
      'runsAnotherTool',
    );
    reachesAnother.mockImplementation((toolName) => toolName === 'orders.refund');
    const script =
      "await callTool('orders.note', { id: 'o1', text: 'refund' });\n" +
      "return await callTool('orders.refund', { id: 'o1', cents: 5 });";

    const denied = await call<Answer & { reason?: string }>(client, 'codecall.execute', { script });
    reachesAnother.mockRestore();

    expect(denied).toMatchObject({ status: 'denied', paused: { call: { tool: 'orders.refund' } } });
    expect(denied.reason).toContain('; if the result has "paused", codecall.resume the run instead');
    expect(await call(client, 'codecall.resume', { runId: denied.runId })).toMatchObject({ status: 'ok' });
    expect([called('orders.note'), called('orders.refund')]).toEqual([1, 1]);
  });

  it('refuses up front to resume a run whose replay needs replayed calls on an Enclave without them, and keeps it paused', async () => {
    jest.spyOn(RunReplay.prototype, 'needsCallTimes').mockReturnValue(true);
    const client = await open(serverConfig({ vm, runs: { storage: { type: 'memory' } } }), `needs-times-${runtime}`);
    const { runId } = await call(client, 'codecall.execute', { script: PAUSING_SCRIPT });
    jest.restoreAllMocks();
    const replaysCallTimes = jest.spyOn(EnclaveService.prototype, 'replaysCallTimes').mockResolvedValue(false);

    const refused = await call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 1 } });

    expect(refused).toMatchObject({
      error: { message: expect.stringContaining('needs @enclave-vm/core 2.21.1 or later') },
    });
    expect(await call(client, 'codecall.status', { runId })).toMatchObject({ status: 'paused' });
    expect(called('orders.refund')).toBe(0);
    replaysCallTimes.mockResolvedValue(true);
    expect(await call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 1 } })).toMatchObject({
      status: 'ok',
    });
  });

  it('keeps the run paused when its script review fails on resume, and resumes it once the reviewer answers', async () => {
    let reviewerDown = false;
    const reviewer = jest.fn(() => {
      if (reviewerDown) throw new Error('the reviewer is down');
      return { decision: 'allow' as const };
    });
    const config = serverConfig({ vm, runs: { storage: { type: 'memory' } }, review: { reviewer, policy: 'Any' } });
    const client = await open(config, `review-down-${runtime}`);
    const { runId } = await call(client, 'codecall.execute', { script: PAUSING_SCRIPT });
    const later = Date.now() + 6 * 60_000;
    jest.spyOn(Date, 'now').mockImplementation(() => later);

    reviewerDown = true;
    const failed = await call(client, 'codecall.resume', { runId });
    reviewerDown = false;

    expect(failed).toMatchObject({ status: 'review_failed', runId, paused: { call: { tool: 'orders.refund' } } });
    expect(failed.error?.message).not.toContain('the same script can be sent again');
    expect(failed.error?.message).toMatch(/calls the run made before are not rolled back; .* codecall\.resume the run/);
    expect(await call(client, 'codecall.status', { runId })).toMatchObject({ status: 'paused' });
    expect(await call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 1 } })).toMatchObject({
      status: 'ok',
    });
    expect([called('orders.get'), called('orders.note'), called('orders.refund')]).toEqual([1, 1, 1]);
  });

  it('says that the run is still paused when the review of its corrected arguments fails', async () => {
    const reviewer = ({ code }: { code: string }) => {
      if (code.startsWith('return await callTool("orders.refund"')) throw new Error('the reviewer is down');
      return { decision: 'allow' as const };
    };
    const config = serverConfig({ vm, runs: { storage: { type: 'memory' } }, review: { reviewer, policy: 'Any' } });
    const client = await open(config, `correction-review-down-${runtime}`);
    const { runId } = await call(client, 'codecall.execute', { script: PAUSING_SCRIPT });

    const failed = await call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 1 } });

    expect(failed).toMatchObject({ status: 'review_failed', runId, paused: { call: { tool: 'orders.refund' } } });
    expect(failed.error?.message).not.toContain('the same script can be sent again');
    expect([called('orders.note'), called('orders.refund')]).toEqual([1, 0]);
  });

  describe('when the reviewer wants an approval for the script on resume, and the person declines', () => {
    const declinedOnResume = async (name: string, beforeResume: () => void = () => undefined) => {
      let asks = false;
      const reviewer = () =>
        asks ? { decision: 'needs_approval' as const, reason: 'A person reads it' } : { decision: 'allow' as const };
      const onElicitation = jest
        .fn(async () => ({ action: 'accept' as const, content: { approve: true } }))
        .mockResolvedValueOnce({ action: 'accept', content: { approve: false } });
      const review = { reviewer, policy: 'Any' };
      const config = serverConfig({ vm, runs: { storage: { type: 'memory' } }, review }, true);
      const client = await open(config, `${name}-${runtime}`, { onElicitation });
      const { runId } = await call(client, 'codecall.execute', { script: PAUSING_SCRIPT });
      const later = Date.now() + 6 * 60_000;
      jest.spyOn(Date, 'now').mockImplementation(() => later);
      asks = true;
      beforeResume();
      const declined = await call<Answer & { reason?: string }>(client, 'codecall.resume', { runId });
      asks = false;
      expect(onElicitation).toHaveBeenCalledTimes(1);
      return { client, runId, declined };
    };

    it('keeps the run paused without asking for a new script, and makes each call once when it is resumed', async () => {
      const { client, runId, declined } = await declinedOnResume('declined');

      expect(declined).toMatchObject({ status: 'denied', runId, paused: { call: { tool: 'orders.refund' } } });
      expect(declined.reason).toMatch(/the person did not approve it\. The run is paused before call 3, /);
      expect(declined.reason).toContain(`codecall.resume with "runId": "${runId}", "position": 3`);
      expect(await call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 1 } })).toMatchObject({
        status: 'ok',
      });
      expect([called('orders.get'), called('orders.note'), called('orders.refund')]).toEqual([1, 1, 1]);
    });

    it('names the calls that ran when the run could not be kept paused', async () => {
      const { client, runId, declined } = await declinedOnResume('declined-ended', () => {
        const keep = CodeCallRunStore.prototype.keep;
        jest.spyOn(CodeCallRunStore.prototype, 'keep').mockImplementation(async function (
          this: CodeCallRunStore,
          ...args: Parameters<CodeCallRunStore['keep']>
        ) {
          if (args[1].status === 'paused') throw new Error('the store is down');
          return keep.apply(this, args);
        });
      });

      expect(declined.status).toBe('denied');
      expect(declined).not.toHaveProperty('paused');
      expect(declined.reason).toMatch(
        /the person did not approve it\. "orders\.get", "orders\.note" already ran; send only the calls that did not run/,
      );
      expect(await call(client, 'codecall.status', { runId })).toMatchObject({ status: 'denied' });
    });
  });

  it('keeps the run paused when its script takes another way on resume, and resumes it once it takes the first again', async () => {
    const client = await open(serverConfig({ vm, runs: { storage: { type: 'memory' } } }), `another-way-${runtime}`);
    const paused = await call(client, 'codecall.execute', {
      script:
        "await callTool('orders.get', { id: 'o1' });\n" +
        "if (!Object.keys(reports).includes('archive')) { return 'no archive'; }\n" +
        "return await callTool('orders.note', { id: 'o1', text: 5 });",
    });
    expect(paused).toMatchObject({ status: 'tool_error', paused: { call: { position: 2, tool: 'orders.note' } } });
    const resume = () =>
      call(client, 'codecall.resume', { runId: paused.runId, arguments: { id: 'o1', text: 'archived' } });

    archiveIsOn = false;
    const diverged = await resume().finally(() => (archiveIsOn = true));

    expect(diverged).toMatchObject({
      status: 'runtime_error',
      error: { message: expect.stringContaining('diverged from its journal') },
      runId: paused.runId,
      paused: { call: { position: 2, tool: 'orders.note' } },
    });
    expect(await call(client, 'codecall.status', { runId: paused.runId })).toMatchObject({ status: 'paused' });
    expect(await resume()).toMatchObject({ status: 'ok' });
    expect([called('orders.get'), called('orders.note')]).toEqual([1, 1]);
  });

  it('does not pause a resumed run anew when it left out a call its record holds', async () => {
    const client = await open(serverConfig({ vm, runs: { storage: { type: 'memory' } } }), `left-out-${runtime}`);
    const refundOf = (id: string) => calls.filter(({ args }) => (args as { id?: string }).id === id).length;
    const paused = await call(client, 'codecall.execute', {
      script:
        "const all = Object.keys(reports).includes('archive');\n" +
        "const refunds = [{ id: 'c1', cents: -1 }, { id: 'c2', cents: -1 }, { id: 'c3', cents: 1 }];\n" +
        "return await parallel(refunds.slice(0, all ? 3 : 2), (refund) => callTool('orders.refund', refund));",
    });
    expect(paused).toMatchObject({ paused: { call: { position: 1, tool: 'orders.refund' } } });
    expect(refundOf('c3')).toBe(1);

    archiveIsOn = false;
    const resumed = await call(client, 'codecall.resume', {
      runId: paused.runId,
      arguments: { id: 'c1', cents: 5 },
    }).finally(() => (archiveIsOn = true));
    await call(client, 'codecall.resume', { runId: paused.runId, arguments: { id: 'c2', cents: 5 } });

    expect(resumed.paused).toBeUndefined();
    expect([refundOf('c1'), refundOf('c2'), refundOf('c3')]).toEqual([1, 0, 1]);
  });

  it('names a call that ran before the pause, though the resumed script left it out, when nobody approves the next', async () => {
    const onElicitation = jest.fn(async () => ({ action: 'decline' as const }));
    const config = serverConfig({ vm, runs: { storage: { type: 'memory' } }, review: {} }, true);
    const client = await open(config, `denied-left-out-${runtime}`, { onElicitation });
    const paused = await call(client, 'codecall.execute', {
      script:
        "const all = Object.keys(reports).includes('archive');\n" +
        "return await parallel(all ? ['wrong', 'wrong', 'peek'] : ['wrong', 'void'], (what) => {\n" +
        "  if (what === 'wrong') return callTool('orders.lookup', { number: -1 });\n" +
        "  return what === 'peek' ? callTool('orders.peek', { id: 'o1' }) : callTool('orders.void', { id: 'o' + 1 });\n" +
        '});',
    });
    expect(paused).toMatchObject({ paused: { call: { position: 1, tool: 'orders.lookup' } } });
    expect(called('orders.peek')).toBe(1);

    archiveIsOn = false;
    const resumed = await call<Answer & { reason?: string }>(client, 'codecall.resume', {
      runId: paused.runId,
      arguments: { number: 7 },
    }).finally(() => (archiveIsOn = true));

    expect(resumed.status).toBe('denied');
    expect(resumed.reason).toMatch(/"orders\.lookup", "orders\.peek" already ran; send only the calls/);
    expect([called('orders.peek'), called('orders.void')]).toEqual([1, 0]);
  });

  it('writes a line the paused run logged to the server log once, across the pause and the resume', async () => {
    const logged: string[] = [];
    @LogTransport({ name: 'ResumeLogLines', description: 'Keeps the lines a run logs' })
    class LogLines extends LogTransportInterface {
      log(record: LogRecord): void {
        logged.push(record.message);
      }
    }
    const config = {
      ...serverConfig({ vm, runs: { storage: { type: 'memory' } } }),
      logging: { level: LogLevel.Info, enableConsole: false, transports: [LogLines] },
    };
    const client = await open(config, `log-once-${runtime}`);
    const script = "mcpLog('info', 'refund asked');\nreturn await callTool('orders.refund', { id: 'o1', cents: -1 });";
    const { runId } = await call(client, 'codecall.execute', { script });

    expect(await call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 1 } })).toMatchObject({
      status: 'ok',
    });
    expect(logged.filter((line) => line === 'refund asked')).toHaveLength(1);
  });

  it('keeps the run resuming while a resume runs it, so a second resume is refused', async () => {
    const client = await open(serverConfig({ vm, runs: { storage: { type: 'memory' } } }), `resuming-${runtime}`);
    const { runId } = await call(client, 'codecall.execute', { script: PAUSING_SCRIPT });
    let release: () => void = () => undefined;
    refundHeld = new Promise((resolve) => {
      release = resolve;
    });

    const first = call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 1 } });
    let firstEnded = false;
    void first.then(() => {
      firstEnded = true;
    });
    try {
      const deadline = Date.now() + 10_000;
      while (called('orders.refund') === 0 && !firstEnded && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(called('orders.refund')).toBe(1);
      const status = await call(client, 'codecall.status', { runId });
      const second = await call(client, 'codecall.resume', { runId, arguments: { id: 'o1', cents: 1 } });

      expect(status).toMatchObject({ status: 'resuming' });
      expect(second).toMatchObject({ error: { message: expect.stringContaining('is not paused: it is resuming') } });
    } finally {
      release();
      refundHeld = undefined;
    }
    expect(await first).toMatchObject({ status: 'ok' });
    expect(called('orders.refund')).toBe(1);
  });

  it('resumes an approval asked through elicitation from the attempt that stopped, not from the paused record', async () => {
    const onElicitation = jest.fn(async () => ({ action: 'accept' as const, content: { approve: true } }));
    const config = serverConfig({ vm, runs: { storage: { type: 'memory' } }, review: {} }, true);
    const client = await open(config, `elicited-${runtime}`, { onElicitation });
    const script =
      "const order = await callTool('orders.lookup', { number: -1 });\n" +
      "const seen = await callTool('orders.peek', { id: order.id });\n" +
      "return await callTool('orders.void', { id: 'o' + seen.id.length });";
    const paused = await call(client, 'codecall.execute', { script });
    expect(paused).toMatchObject({ paused: { call: { position: 1, tool: 'orders.lookup' } } });

    const resumed = await call(client, 'codecall.resume', { runId: paused.runId, arguments: { number: 7 } });

    expect(resumed).toMatchObject({ status: 'ok', result: { voided: 'o2' } });
    expect(onElicitation).toHaveBeenCalledTimes(1);
    expect([called('orders.lookup'), called('orders.peek'), called('orders.void')]).toEqual([1, 1, 1]);
  });

  it('asks nobody about an approval beside a call that outlasts the review timeout, since the run cannot go on', async () => {
    let endRefund: () => void = () => undefined;
    refundHeld = new Promise((resolve) => (endRefund = resolve));
    const onElicitation = jest.fn(async () => ({ action: 'accept' as const, content: { approve: true } }));
    const review = { timeoutMs: 2000 };
    const config = serverConfig({ vm, runs: { storage: { type: 'memory' } }, review }, true);
    const client = await open(config, `slow-${runtime}`, { onElicitation });
    const script =
      "return await parallel(['o1', 'o2'], async (id) =>\n" +
      "  id === 'o1' ? await callTool('orders.void', { id }) : await callTool('orders.refund', { id, cents: 5 }),\n" +
      ');';

    const answer = await call(client, 'codecall.execute', { script });
    endRefund();
    refundHeld = undefined;

    expect(answer).toMatchObject({ status: 'needs_changes', findings: [{ rule: 'approval-after-effects' }] });
    expect(answer).not.toHaveProperty('paused');
    expect(onElicitation).not.toHaveBeenCalled();
    expect([called('orders.void'), called('orders.refund')]).toEqual([0, 1]);
  });

  it.each<['hook' | 'tool', string, number]>([
    ['hook', '. Did not run, as the run ended first: call 3 ("orders.peek")', 0],
    [
      'tool',
      '. Still under way when the run ended: call 3 ("orders.peek"); check the effect of each before you send it again',
      1,
    ],
  ])('says of a read held in a %s what still holds after the answer, when nobody is asked', async (at, note, peeks) => {
    let endPeek: () => void = () => undefined;
    peekHeld = { at, until: new Promise((resolve) => (endPeek = resolve)) };
    const onElicitation = jest.fn(async () => ({ action: 'accept' as const, content: { approve: true } }));
    const config = serverConfig({ vm, runs: { storage: { type: 'memory' } }, review: { timeoutMs: 1000 } }, true);
    const client = await open(config, `held-${at}-${runtime}`, { onElicitation });
    const script =
      "await callTool('orders.lookup', { number: 1 });\n" +
      "return await parallel(['o1', 'o2'], async (id) =>\n" +
      "  id === 'o1' ? await callTool('orders.void', { id }) : await callTool('orders.peek', { id }),\n" +
      ');';

    const answer = await call<Answer & { reason?: string }>(client, 'codecall.execute', { script });
    endPeek();
    peekHeld = undefined;
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(answer.status).toBe('denied');
    expect(answer.reason?.split('nobody was asked to approve it. ')[1]).toBe(
      `"orders.lookup" already ran; send only the calls that did not run, in a new script${note}`,
    );
    expect(onElicitation).not.toHaveBeenCalled();
    expect([called('orders.void'), called('orders.peek')]).toEqual([0, peeks]);
  });

  it('asks a person when nothing ran before the approval, and nobody after a read, when the run cannot pause', async () => {
    const onElicitation = jest.fn(async () => ({ action: 'accept' as const, content: { approve: true } }));
    const config = serverConfig({ vm, runs: { resume: false, storage: { type: 'memory' } }, review: {} }, true);
    const client = await open(config, `unpaused-${runtime}`, { onElicitation });
    const theVoid = "return await callTool('orders.void', { id: 'o' + 1 });";

    const alone = await call(client, 'codecall.execute', { script: theVoid });
    expect(alone).toMatchObject({ status: 'ok', result: { voided: 'o1' } });
    expect(onElicitation).toHaveBeenCalledTimes(1);

    const script = `await callTool('orders.peek', { id: 'o1' });\n${theVoid}`;
    const afterARead = await call<Answer & { reason?: string }>(client, 'codecall.execute', { script });
    expect(afterARead.status).toBe('denied');
    expect(afterARead.reason).toMatch(
      /nobody was asked to approve it\. "orders\.peek" already ran; send only the calls/,
    );
    expect(onElicitation).toHaveBeenCalledTimes(1);
    expect(called('orders.void')).toBe(1);
  });

  it('asks a person once about a call with other arguments each time the script runs, when the run cannot pause', async () => {
    const onElicitation = jest.fn(async () => ({ action: 'accept' as const, content: { approve: true } }));
    const config = serverConfig({ vm, runs: { resume: false, storage: { type: 'memory' } }, review: {} }, true);
    const client = await open(config, `random-${runtime}`, { onElicitation });

    const answer = await call<Answer & { reason?: string }>(client, 'codecall.execute', {
      script: "return await callTool('orders.void', { id: String(Math.random()) });",
    });

    expect(answer.status).toBe('denied');
    expect(answer.reason).toContain('write the arguments of the call out in the script');
    expect(onElicitation).toHaveBeenCalledTimes(1);
    expect(called('orders.void')).toBe(0);
  });
});

describe('resuming on another instance that shares the storage', () => {
  it('resumes a run another instance paused, without calling the recorded tools again', async () => {
    const storage: StorageConfig = { type: 'sqlite', sqlite: { path: join(dir, 'shared-runs.sqlite') } };
    const options: CodeCallPluginOptionsInput = { vm: { preset: 'secure', runtime: 'interpreter' }, runs: { storage } };
    const first = await open(serverConfig(options), 'shared-session');
    const second = await open(serverConfig(options), 'shared-session');

    const paused = await call(first, 'codecall.execute', { script: PAUSING_SCRIPT });
    const resumed = await call(second, 'codecall.resume', { runId: paused.runId, arguments: { id: 'o1', cents: 7 } });

    expect(resumed).toMatchObject({ status: 'ok', runId: paused.runId, result: { refund: { refunded: 7 } } });
    expect([called('orders.get'), called('orders.note'), called('orders.refund')]).toEqual([1, 1, 1]);
    expect(await call(first, 'codecall.resume', { runId: paused.runId })).toMatchObject({ status: 'error' });
  });
});

describe('resuming a run paused before the 2.0 rename', () => {
  const options: CodeCallPluginOptionsInput = { vm: { preset: 'secure', runtime: 'interpreter' } };

  /** Reads paused runs as 1.x kept them: each journaled name in `renamed` has its 1.x spelling. */
  function readPausedAs1x(renamed: Record<string, string>) {
    const readPaused = CodeCallRunStore.prototype.readPaused;
    jest.spyOn(CodeCallRunStore.prototype, 'readPaused').mockImplementation(async function (
      this: CodeCallRunStore,
      ...args: Parameters<CodeCallRunStore['readPaused']>
    ) {
      const record = await readPaused.apply(this, args);
      return (
        record && {
          ...record,
          journal: record.journal.map((entry) => ({ ...entry, tool: renamed[entry.tool] ?? entry.tool })),
        }
      );
    });
  }

  it('replays a journal that names keep and recall codecall:keep and codecall:recall', async () => {
    const client = await open(serverConfig(options), 'legacy-keep');
    const script =
      "await keep('order', { id: 'o1' });\n" +
      "const kept = await recall('order');\n" +
      "return await callTool('orders.refund', { id: kept.id, cents: -1 });";
    const paused = await call(client, 'codecall.execute', { script });
    expect(paused).toMatchObject({ paused: { call: { position: 3, tool: 'orders.refund' } } });
    readPausedAs1x({ 'codecall.keep': 'codecall:keep', 'codecall.recall': 'codecall:recall' });

    const resumed = await call(client, 'codecall.resume', { runId: paused.runId, arguments: { id: 'o1', cents: 5 } });

    expect(resumed).toMatchObject({ status: 'ok', result: { refunded: 5 } });
  });

  it('resumes a run whose script caught a failed call to an owner:name tool, replaying the recorded error', async () => {
    const client = await open(serverConfig(options), 'failed-probe');
    const script =
      "let probe = 'none';\n" +
      "try { await callTool('missing:probe', {}); } catch (error) { probe = 'failed'; }\n" +
      "const refund = await callTool('orders.refund', { id: 'o1', cents: -1 });\n" +
      'return { probe, refund };';
    const paused = await call(client, 'codecall.execute', { script });
    expect(paused).toMatchObject({ paused: { call: { position: 2, tool: 'orders.refund' } } });

    const resumed = await call(client, 'codecall.resume', { runId: paused.runId, arguments: { id: 'o1', cents: 5 } });

    expect(resumed).toMatchObject({ status: 'ok', result: { probe: 'failed', refund: { refunded: 5 } } });
  });

  it('refuses, without running anything, a run whose journal names a tool by its 1.x owner:name', async () => {
    const client = await open(serverConfig(options), 'legacy-tool');
    const paused = await call(client, 'codecall.execute', { script: PAUSING_SCRIPT });
    readPausedAs1x({ 'orders.get': 'shop:orders.get' });
    calls.length = 0;

    const resumed = await call(client, 'codecall.resume', { runId: paused.runId, arguments: { id: 'o1', cents: 7 } });

    expect(resumed).toMatchObject({
      status: 'denied',
      runId: paused.runId,
      paused: { call: { position: 3, tool: 'orders.refund' } },
    });
    expect((resumed as { reason?: string }).reason).toBe(
      'Tool "shop:orders.get" is named as FrontMCP 1.x named it; 2.0 names it with "." ("shop.orders.get"), ' +
        'so the run was not resumed; "shop:orders.get", "orders.note" already ran; cancel this run with ' +
        'codecall.cancel before you send the calls that did not run in a new script, with the 2.0 names',
    );
    expect(calls).toEqual([]);
  });
});
