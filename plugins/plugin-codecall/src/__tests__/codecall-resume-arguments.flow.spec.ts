/**
 * The `position` of a `codecall:resume`, on both runtimes: it names the call the resume is for, so a resume for another
 * call than the paused one runs nothing, and the run stays paused. The run's record has to have room for the corrected
 * `arguments` a resume sends, and an answer says when the server could not note those of a refused resume.
 */
import 'reflect-metadata';

import {
  App,
  connect,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  z,
  type CallToolResult,
  type DirectClient,
  type LogRecord,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';
import type { CodeCallVmRuntime } from '../codecall.types';
import { argumentsHashOf } from '../runs/run-journal';
import { CodeCallRunStore, type CodeCallRunInput } from '../runs/run-record.store';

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

/** What the server warned of, with what it says about it. */
let warnings: Array<Pick<LogRecord, 'message' | 'args'>> = [];

@LogTransport({ name: 'Warnings', description: 'Keeps the warnings of the server' })
class Warnings extends LogTransportInterface {
  log({ message, args }: LogRecord): void {
    warnings.push({ message, args });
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
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [Warnings] },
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
    warnings = [];
    client = await connect(configOf(runtime, maxRecordBytes), {
      session: { id: `position-${runtime}`, user: { sub: 'ada' } },
    });
    const { runId } = await answerOf('codecall:execute', { script: twoCalls(copies) });
    return { runId, resume: (args: object) => answerOf('codecall:resume', { runId, ...args }) };
  };

  afterEach(async () => {
    jest.restoreAllMocks();
    await client.close();
  });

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

  it('is noted for the arguments a run of an earlier version kept, when the run pauses again', async () => {
    const { resume } = await pausedRun(-1);
    const { claim, readPaused, keep } = CodeCallRunStore.prototype;
    // The arguments are kept, and the run is not resumed
    jest
      .spyOn(CodeCallRunStore.prototype, 'claim')
      .mockImplementationOnce(claim)
      .mockRejectedValueOnce(new Error('the store is down'));
    await resume({ arguments: FIVE_COPIES, position: 1 });
    jest.spyOn(CodeCallRunStore.prototype, 'readPaused').mockImplementation(async function (
      this: CodeCallRunStore,
      ...args: Parameters<typeof readPaused>
    ) {
      const run = await readPaused.apply(this, args);
      return run && { ...run, pause: { ...run.pause, sentArguments: undefined } };
    });
    const kept: Array<CodeCallRunInput['pause']> = [];
    jest.spyOn(CodeCallRunStore.prototype, 'keep').mockImplementation(async function (
      this: CodeCallRunStore,
      ...args: Parameters<typeof keep>
    ) {
      kept.push(args[1].pause);
      return keep.apply(this, args);
    });

    expect(await resume({})).toMatchObject({ status: 'tool_error', paused: { call: { position: 2 } } });

    expect(kept.at(-1)).toMatchObject({
      call: { position: 2 },
      sentArguments: { [argumentsHashOf(FIVE_COPIES)]: 1 },
    });
  });

  describe('when the server cannot note the arguments of a refused resume', () => {
    const HINT =
      'the server could not note its arguments: send them again only with the "position" of the call they are for';
    const failsToNote = (times: number) => {
      const note = jest.spyOn(CodeCallRunStore.prototype, 'noteUnplaced');
      for (let time = 0; time < times; time++) note.mockRejectedValueOnce(new Error('the store is down'));
    };

    it('the answer says that they need it', async () => {
      const { resume } = await pausedRun(100);
      failsToNote(2);

      const refused = await resume({ arguments: FIVE_COPIES, position: 2 });

      expect(refused).toMatchObject({ status: 'denied', paused: { call: { position: 1 } } });
      expect(refused.reason).toContain(`This codecall:resume is for call 2 of the run, and ${HINT}; the run is paused`);
    });

    it('so does the error of a run whose record the store does not give', async () => {
      const { runId, resume } = await pausedRun(100);
      jest.spyOn(CodeCallRunStore.prototype, 'readPaused').mockRejectedValueOnce(new Error('the store is down'));
      failsToNote(2);

      expect(await client.callTool('codecall:resume', { runId, arguments: FIVE_COPIES })).toMatchObject({
        isError: true,
        _meta: { code: 'RUN_LOOKUP_FAILED' },
        content: [{ type: 'text', text: `Run "${runId}" could not be read: nothing was run, and ${HINT}` }],
      });
      expect(await resume({ arguments: FIVE_COPIES, position: 1 })).toMatchObject({ status: 'ok', result: [5, 100] });
    });

    it('the log says what failed, without the arguments', async () => {
      const { resume } = await pausedRun(100);
      const readPaused = jest.spyOn(CodeCallRunStore.prototype, 'readPaused');
      readPaused.mockRejectedValueOnce(new Error('no answer to the read'));
      failsToNote(2);

      await resume({ arguments: { id: 'a-long-order-id', copies: 5 } });

      const logged = JSON.stringify(warnings);
      expect(logged).toContain('codecall: could not read the run of a resume that was refused');
      expect(logged).toContain('no answer to the read');
      expect(logged).toContain('codecall: could not note the arguments of a resume that was refused');
      expect(logged).toContain('the store is down');
      expect(logged).not.toContain('a-long-order-id');
    });

    it('the error of a run that has ended says so, and asks for nothing', async () => {
      const { runId, resume } = await pausedRun(100);
      await resume({ arguments: FIVE_COPIES });
      failsToNote(2);

      const ended = await client.callTool('codecall:resume', { runId, arguments: { id: 'o2', copies: 7 } });

      expect(ended).toMatchObject({
        isError: true,
        _meta: { code: 'RUN_NOT_PAUSED' },
        content: [
          { type: 'text', text: `Run "${runId}" is not paused: it is ok. It has ended, and nothing resumes it` },
        ],
      });
    });

    it('the answer does not when a second attempt notes them', async () => {
      const { resume } = await pausedRun(100);
      failsToNote(1);

      const refused = await resume({ arguments: FIVE_COPIES, position: 2 });

      expect(refused.reason).toContain('This codecall:resume is for call 2 of the run; the run is paused');
      const again = await resume({ arguments: FIVE_COPIES });
      expect(again.reason).toContain('This request may repeat an earlier one that was refused');
    });
  });
});
