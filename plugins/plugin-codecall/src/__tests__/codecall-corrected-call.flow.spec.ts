/**
 * A run resumed with corrected arguments whose call did not run with them, on both runtimes: the answer names that call,
 * every call that ran, and the values the run kept, so that a new script has only the rest.
 */
import 'reflect-metadata';

import { ApprovalPlugin } from '@frontmcp/plugin-approval';
import {
  App,
  connect,
  LogLevel,
  Plugin,
  PublicMcpError,
  Tool,
  ToolContext,
  ToolHook,
  z,
  type CallToolResult,
  type DirectClient,
} from '@frontmcp/sdk';

import { CodeCallBudgetStore } from '../budgets/budget-store';
import CodeCallPlugin from '../codecall.plugin';
import type { CodeCallPluginOptionsInput, CodeCallVmRuntime } from '../codecall.types';

jest.setTimeout(60_000);

/** Whether the printer has colour, which `getTool()` tells a script, and whether it takes the last sheet. */
const printer = { color: true, closed: false };
/** How many copies each call printed. */
let printed: number[] = [];
/** How many labels were voided. */
let voided = 0;

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
};
type Place = 'hook' | 'budget' | 'tool';
/**
 * Where a call waits until the test releases it: `labels.mail` before its tool or in it, `labels.void` before its tool,
 * any call at its budget. And how many copies went out by mail.
 */
let mail: { heldAt?: Place; waits: ReturnType<typeof gate>; released: ReturnType<typeof gate>; sent: number };

@Tool({
  name: 'labels.print',
  description: 'Prints the label of an order',
  inputSchema: { id: z.string(), copies: z.number().int().positive() },
})
class PrintLabelTool extends ToolContext {
  async execute({ copies }: { id: string; copies: number }) {
    printed.push(copies);
    return { printed: copies };
  }
}

@Tool({
  name: 'labels.color',
  description: 'Prints a label in colour',
  inputSchema: {},
  enabled: { get: () => printer.color, subscribe: () => () => undefined },
})
class PrintColorTool extends ToolContext {
  async execute() {
    return { printed: 1 };
  }
}

async function heldAt(place: Place): Promise<void> {
  if (mail.heldAt !== place) return;
  mail.waits.open();
  await mail.released.opened;
}

@Tool({
  name: 'labels.mail',
  description: 'Sends the label of an order by mail',
  inputSchema: { id: z.string(), copies: z.number().int().positive() },
})
class MailLabelTool extends ToolContext {
  async execute({ copies }: { id: string; copies: number }) {
    await heldAt('tool');
    mail.sent += copies;
    return { sent: copies };
  }
}

@Tool({
  name: 'labels.approve',
  description: 'Records the approval of a call',
  inputSchema: { id: z.string() },
  codecall: { visibleInListTools: true, enabledInCodeCall: false },
})
class ApproveCallTool extends ToolContext {
  async execute({ id }: { id: string }) {
    await this.approval.grantSessionApproval(id);
    return { approved: id };
  }
}

@Tool({
  name: 'labels.void',
  description: 'Voids the label of an order',
  inputSchema: { id: z.string() },
  annotations: { destructiveHint: true },
})
class VoidLabelTool extends ToolContext {
  async execute(_input: { id: string }) {
    voided += 1;
    return { voided: true };
  }
}

/** Refuses each call to a closed printer before the tool runs, with an error code of its own, once a held call waits. */
@Plugin({ name: 'closed-printer' })
class ClosedPrinterPlugin {
  @ToolHook.Will('execute')
  async refuse(flowCtx: { rawInput?: { request?: { params?: { name?: string } } } }) {
    const name = flowCtx.rawInput?.request?.params?.name;
    if ((name === 'labels.mail' || name === 'labels.void') && mail.heldAt) return heldAt('hook');
    if (!printer.closed || !name?.startsWith('labels.')) return;
    if (mail.heldAt) await mail.waits.opened;
    throw new PublicMcpError('The printer is closed', 'PRINTER_CLOSED', 403);
  }
}

interface Answer {
  status: string;
  runId?: string;
  approval?: { id: string };
  paused?: object;
  kept?: string[];
  error?: { message: string };
}

const HEAD = "const color = getTool('labels.color') !== undefined;\n";
const print = (copies: string) => `await callTool('labels.print', { id: 'o1', copies: ${copies} });\n`;

describe.each<CodeCallVmRuntime>(['node-vm', 'interpreter'])('a corrected call that did not run, on %s', (runtime) => {
  let client: DirectClient;
  /** Called when a call gives its count back to the budgets. */
  const givenBack = jest.fn();
  const answerOf = async (name: string, args: object): Promise<Answer> =>
    ((await client.callTool(name, { ...args })) as CallToolResult).structuredContent as unknown as Answer;

  beforeEach(async () => {
    Object.assign(printer, { color: true, closed: false });
    printed = [];
    voided = 0;
    mail = { waits: gate(), released: gate(), sent: 0 };
    givenBack.mockClear();
    const { reserveCall } = CodeCallBudgetStore.prototype;
    jest.spyOn(CodeCallBudgetStore.prototype, 'reserveCall').mockImplementation(async function (
      this: CodeCallBudgetStore,
      caller,
    ) {
      const reservation = await reserveCall.call(this, caller);
      await heldAt('budget');
      return { ...reservation, release: async () => givenBack(await reservation.release()) };
    });
    client = await open();
  });

  const open = (options: CodeCallPluginOptionsInput = {}) => {
    const codecall = CodeCallPlugin.init({
      mode: 'codecall_only',
      vm: { preset: 'secure', runtime },
      runs: { storage: { type: 'memory' } },
      keep: { enabled: true, storage: { type: 'memory' } },
      budgets: {
        limits: [{ name: 'calls', counts: 'toolCalls', limit: 100, windowSeconds: 3600, onExceeded: 'denied' }],
        storage: { type: 'memory' },
      },
      ...options,
    });
    @App({
      id: 'shop',
      name: 'Shop',
      tools: [PrintLabelTool, PrintColorTool, MailLabelTool, VoidLabelTool, ApproveCallTool],
      plugins: [codecall, ApprovalPlugin.init({ storage: { type: 'memory' } }), ClosedPrinterPlugin],
    })
    class ShopApp {}
    return connect(
      {
        info: { name: 'codecall-corrected-call', version: '1.0.0' },
        apps: [ShopApp],
        logging: { level: LogLevel.Off },
      },
      { session: { id: `corrected-${runtime}`, user: { sub: 'ada' } } },
    );
  };

  afterEach(async () => {
    jest.restoreAllMocks();
    await client.close();
  });

  /** A run that kept a value and printed one label, paused before the next one, and its resume with corrected arguments. */
  const pausedRun = async (calls: string) => {
    const { runId, paused } = await answerOf('codecall.execute', { script: `${HEAD}${calls}return 'done';` });
    expect(paused).toMatchObject({ call: { position: 3 } });
    return () => answerOf('codecall.resume', { runId, arguments: { id: 'o1', copies: 5 } });
  };

  it('names it, the calls that ran and the kept values when a hook refused it', async () => {
    const resume = await pausedRun(`await keep('total', 3);\n${print('3')}${print('0')}`);
    printer.closed = true;

    const answer = await resume();

    expect(answer).toMatchObject({ status: 'tool_error', kept: ['total'] });
    expect(answer.paused).toBeUndefined();
    expect(answer.error?.message).toBe(
      'The printer is closed. The run is over, and nothing resumes it: call 3 ("labels.print") did not run with the ' +
        'corrected arguments. Already ran: call 2 ("labels.print"); send only the calls that did not run, in a new ' +
        'script. A value that "kept" names can expire or be replaced: recall(name) then gives undefined or the newer value',
    );
    expect(printed).toEqual([3]);
    expect(await answerOf('codecall.execute', { script: "return await recall('total');" })).toMatchObject({
      result: 3,
    });
  });

  it.each([
    ['in its place', `await keep('total', 3);\n${print('3')}${print('color ? 0 : -1')}`],
    ['before it', `await keep('total', color ? 3 : 4);\n${print('3')}${print('0')}`],
  ])('keeps the run paused when the script made another call %s, and makes it once it can', async (_where, calls) => {
    const resume = await pausedRun(calls);
    printer.color = false;

    expect(await resume()).toMatchObject({ status: 'runtime_error', paused: { call: { position: 3 } } });
    expect(printed).toEqual([3]);

    printer.color = true;
    expect(await resume()).toMatchObject({ status: 'ok', kept: ['total'] });
    expect(printed).toEqual([3, 5]);
  });

  it('makes a call beside it again that a hook refused before its tool, once the hook lets it through', async () => {
    printer.closed = true;
    const script = "return await parallel([0, 4], (copies) => callTool('labels.print', { id: 'o1', copies }));";
    const { runId, paused } = await answerOf('codecall.execute', { script });
    expect(paused).toMatchObject({ call: { position: 1 } });
    printer.closed = false;

    const answer = await answerOf('codecall.resume', { runId, arguments: { id: 'o1', copies: 5 } });

    expect(answer).toMatchObject({ status: 'ok', result: [{ printed: 5 }, { printed: 4 }] });
    expect(printed.sort()).toEqual([4, 5]);
  });

  it.each<[Place, string, number]>([
    ['hook', '. Did not run, as the run ended first: call 2 ("labels.mail")', 0],
    ['budget', '. Did not run, as the run ended first: call 2 ("labels.mail")', 0],
    [
      'tool',
      '. Still under way when the run ended: call 2 ("labels.mail"); check the effect of each before you send it again',
      1,
    ],
  ])(
    'tells of a call beside it that waits at its %s only what still holds after the answer',
    async (place, note, sent) => {
      printer.closed = true;
      const script = `return await parallel([0, 1], (copies) => copies === 0
        ? callTool('labels.print', { id: 'o1', copies })
        : callTool('labels.mail', { id: 'o1', copies }));`;
      const { runId, paused } = await answerOf('codecall.execute', { script });
      expect(paused).toMatchObject({ call: { position: 1, tool: 'labels.print' } });
      mail.heldAt = place;

      const answer = await answerOf('codecall.resume', { runId, arguments: { id: 'o1', copies: 5 } });
      mail.released.open();
      await new Promise((resolve) => setTimeout(resolve, 100));

      // What comes before it is the refusal, or the time limit where the script waits for both calls
      expect(answer.error?.message?.split('. The run is over')[1]).toBe(
        ', and nothing resumes it: call 1 ("labels.print") did not run with the corrected arguments. ' +
          `Already ran: none of its calls; send only the calls that did not run, in a new script${note}`,
      );
      expect(mail.sent).toBe(sent);
    },
  );

  it('leaves a call beside it that used an approval to go on after the answer, and names it as under way', async () => {
    await client.close();
    client = await open({ review: {} });
    const script = `${HEAD}return await parallel(color ? [0] : [0, 1], (copies) => copies === 0
      ? callTool('labels.print', { id: 'o1', copies })
      : callTool('labels.void', { id: 'o' + copies }));`;
    printer.color = false;
    const { approval } = await answerOf('codecall.execute', { script });
    await client.callTool('labels.approve', { id: approval?.id });
    printer.color = true;
    const { runId, paused } = await answerOf('codecall.execute', { script });
    expect(paused).toMatchObject({ call: { position: 1, tool: 'labels.print' } });
    Object.assign(printer, { color: false, closed: true });
    mail.heldAt = 'hook';

    const answer = await answerOf('codecall.resume', { runId, arguments: { id: 'o1', copies: 5 } });

    expect(answer.error?.message?.split('. The run is over')[1]).toBe(
      ', and nothing resumes it: call 1 ("labels.print") did not run with the corrected arguments. ' +
        'Already ran: none of its calls; send only the calls that did not run, in a new script. ' +
        'Still under way when the run ended: call 2 ("labels.void"); check the effect of each before you send it again',
    );
    expect(voided).toBe(0);
    mail.released.open();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(voided).toBe(1);
  });

  it('does not make it after the answer when the run ended while it waited for its budget', async () => {
    const { runId, paused } = await answerOf('codecall.execute', { script: print('0') });
    expect(paused).toMatchObject({ call: { position: 1 } });
    mail.heldAt = 'budget';

    const answer = await answerOf('codecall.resume', { runId, arguments: { id: 'o1', copies: 5 } });
    mail.released.open();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(answer.status).toBe('timeout');
    expect(answer.error?.message).toMatch(
      /timed out after \d+ms\. The run is over, and nothing resumes it: call 1 \("labels\.print"\) did not run with the corrected arguments\./,
    );
    expect(printed).toEqual([]);
    expect(givenBack).toHaveBeenCalledTimes(1);
  });
});
