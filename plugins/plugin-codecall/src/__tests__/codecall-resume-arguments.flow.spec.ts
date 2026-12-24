/**
 * The `position` of a `codecall:resume`, on both runtimes: it names the call the resume is for, so a resume for another
 * call than the paused one runs nothing, and the run stays paused. The run's record has to have room for the corrected
 * `arguments` a resume sends.
 */
import 'reflect-metadata';

import { App, connect, LogLevel, Tool, ToolContext, z, type CallToolResult, type DirectClient } from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';
import type { CodeCallVmRuntime } from '../codecall.types';

jest.setTimeout(60_000);

@Tool({
  name: 'labels.print',
  description: 'Prints the label of an order',
  inputSchema: { id: z.string(), copies: z.number().int().positive() },
})
class PrintLabelTool extends ToolContext {
  async execute({ copies }: { id: string; copies: number }) {
    return { printed: copies };
  }
}

function configOf(runtime: CodeCallVmRuntime, maxRecordBytes: number) {
  @App({
    id: 'shop',
    name: 'Shop',
    tools: [PrintLabelTool],
    plugins: [
      CodeCallPlugin.init({
        mode: 'codecall_only',
        vm: { preset: 'secure', runtime },
        runs: { storage: { type: 'memory' }, maxRecordBytes },
      }),
    ],
  })
  class ShopApp {}
  return {
    info: { name: 'codecall-resume-arguments', version: '1.0.0' },
    apps: [ShopApp],
    logging: { level: LogLevel.Off },
  };
}

interface Answer {
  status?: string;
  reason?: string;
  runId?: string;
  paused?: { call: { position: number; tool: string } };
}

/** Pauses before the first call, whose input is refused; the second one prints `copies`. */
const twoCalls = (copies: number) =>
  "const first = await callTool('labels.print', { id: 'o1', copies: -1 });\n" +
  `const second = await callTool('labels.print', { id: 'o2', copies: ${copies} });\n` +
  'return [first.printed, second.printed];';
const FIVE_COPIES = { id: 'o1', copies: 5 };

describe.each<CodeCallVmRuntime>(['node-vm', 'interpreter'])('the position of a resume, on %s', (runtime) => {
  let client: DirectClient;

  const answerOf = async (name: string, args: Record<string, unknown>): Promise<Answer> =>
    ((await client.callTool(name, args)) as CallToolResult).structuredContent as Answer;
  /** A run paused before its first call, and how to resume it. */
  const pausedRun = async (copies: number, maxRecordBytes = 256 * 1024) => {
    client = await connect(configOf(runtime, maxRecordBytes), {
      session: { id: `position-${runtime}`, user: { sub: 'ada' } },
    });
    const { runId } = await answerOf('codecall:execute', { script: twoCalls(copies) });
    return { runId, resume: (args: object) => answerOf('codecall:resume', { runId, ...args }) };
  };

  afterEach(() => client.close());

  it('names the call the arguments are for, also when two calls need the same ones', async () => {
    const { resume } = await pausedRun(-1);

    expect(await resume({ arguments: FIVE_COPIES, position: 1 })).toMatchObject({
      status: 'tool_error',
      paused: { call: { position: 2 } },
    });
    expect(await resume({ arguments: FIVE_COPIES, position: 2 })).toMatchObject({ status: 'ok', result: [5, 5] });
  });

  it('runs nothing when it names another call than the paused one, says how to go on, and keeps the run paused', async () => {
    const { runId, resume } = await pausedRun(100);

    expect(await resume({ position: 2 })).toMatchObject({
      status: 'denied',
      runId,
      reason: expect.stringMatching(
        /^This codecall:resume is for call 2 of the run; the run is paused before call 1, "labels\.print"\. It was not resumed, and nothing ran now\. Send codecall:resume with "position": 1 and .*; otherwise cancel this run with codecall:cancel/,
      ),
      paused: { call: { position: 1, tool: 'labels.print' } },
    });

    expect(await resume({ arguments: FIVE_COPIES })).toMatchObject({ status: 'ok', result: [5, 100] });
  });

  it('refuses arguments the record has no room for, and keeps the run paused as it was', async () => {
    const { runId, resume } = await pausedRun(100, 2048);
    const tooLarge = { runId, arguments: { id: 'o'.repeat(3000), copies: 5 }, position: 1 };

    expect(await client.callTool('codecall:resume', tooLarge)).toMatchObject({
      isError: true,
      _meta: { code: 'RUN_CORRECTION_TOO_LARGE' },
    });

    expect(await answerOf('codecall:status', { runId })).toMatchObject({ status: 'paused' });
    expect(await resume({ arguments: FIVE_COPIES, position: 1 })).toMatchObject({ status: 'ok', result: [5, 100] });
  });
});
