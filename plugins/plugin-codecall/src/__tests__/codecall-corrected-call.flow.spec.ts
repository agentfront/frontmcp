/**
 * A run resumed with corrected arguments whose call did not run with them, on both runtimes: the answer names that call,
 * every call that ran, and the values the run kept, so that a new script has only the rest.
 */
import 'reflect-metadata';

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

import CodeCallPlugin from '../codecall.plugin';
import type { CodeCallVmRuntime } from '../codecall.types';

jest.setTimeout(60_000);

/** Whether the printer has colour, which `getTool()` tells a script, and whether it takes the last sheet. */
const printer = { color: true, closed: false };
/** How many copies each call printed. */
let printed: number[] = [];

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

/** Refuses each call to a closed printer before the tool runs, with an error code of its own. */
@Plugin({ name: 'closed-printer' })
class ClosedPrinterPlugin {
  @ToolHook.Will('execute')
  refuse(flowCtx: { rawInput?: { request?: { params?: { name?: string } } } }) {
    if (!printer.closed || flowCtx.rawInput?.request?.params?.name !== 'labels.print') return;
    throw new PublicMcpError('The printer is closed', 'PRINTER_CLOSED', 403);
  }
}

interface Answer {
  status: string;
  runId?: string;
  paused?: object;
  kept?: string[];
  error?: { message: string };
}

const HEAD = "const color = getTool('labels.color') !== undefined;\n";
const print = (copies: string) => `await callTool('labels.print', { id: 'o1', copies: ${copies} });\n`;

describe.each<CodeCallVmRuntime>(['node-vm', 'interpreter'])('a corrected call that did not run, on %s', (runtime) => {
  let client: DirectClient;
  const answerOf = async (name: string, args: object): Promise<Answer> =>
    ((await client.callTool(name, { ...args })) as CallToolResult).structuredContent as unknown as Answer;

  beforeEach(async () => {
    Object.assign(printer, { color: true, closed: false });
    printed = [];
    const codecall = CodeCallPlugin.init({
      mode: 'codecall_only',
      vm: { preset: 'secure', runtime },
      runs: { storage: { type: 'memory' } },
      keep: { enabled: true, storage: { type: 'memory' } },
    });
    @App({
      id: 'shop',
      name: 'Shop',
      tools: [PrintLabelTool, PrintColorTool],
      plugins: [codecall, ClosedPrinterPlugin],
    })
    class ShopApp {}
    client = await connect(
      {
        info: { name: 'codecall-corrected-call', version: '1.0.0' },
        apps: [ShopApp],
        logging: { level: LogLevel.Off },
      },
      { session: { id: `corrected-${runtime}`, user: { sub: 'ada' } } },
    );
  });

  afterEach(async () => {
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
        'corrected arguments. Already ran: call 2 ("labels.print"); send only the calls that did not run, in a new script',
    );
    expect(printed).toEqual([3]);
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
});
