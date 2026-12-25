/**
 * Which call a `codecall.resume` with corrected `arguments` is for, on both runtimes: the one its `position` names, else
 * the one the same arguments were first sent for, else the one the run is paused before. A resume for another call runs
 * nothing, and the run stays paused. The run keeps the corrected arguments, also when the resume that sent them was
 * refused.
 */
import 'reflect-metadata';

import { ApprovalPlugin } from '@frontmcp/plugin-approval';
import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';
import {
  App,
  connect,
  createWebFetchHandler,
  FrontMcpInstance,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  ToolCredentialsRequiredError,
  z,
  type CallToolResult,
  type DirectClient,
  type LogRecord,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';
import type { CodeCallPluginOptionsInput, CodeCallVmRuntime } from '../codecall.types';
import { argumentsHashOf } from '../runs/run-journal';
import { CodeCallRunStore, type CodeCallRunInput } from '../runs/run-record.store';

jest.setTimeout(60_000);

const ADA = 'sk-resume-arguments-ada';
const EVE = 'sk-resume-arguments-eve';

/** How many more times the next call of a tool for an id asks the client to sign in to the printer. */
let signIns = new Map<string, number>();

function signInOnce(tool: string, id: string): void {
  const left = signIns.get(id) ?? 0;
  if (left === 0) return;
  signIns.set(id, left - 1);
  throw new ToolCredentialsRequiredError({ toolId: tool, providers: ['printer'] });
}

const inputSchema = { id: z.string(), copies: z.number().int().positive() };

@Tool({ name: 'labels.print', description: 'Prints the label of an order', inputSchema })
class PrintLabelTool extends ToolContext {
  async execute({ id, copies }: { id: string; copies: number }) {
    signInOnce('labels.print', id);
    return { printed: copies };
  }
}

@Tool({ name: 'lists.print', description: 'Prints a list', inputSchema, annotations: { destructiveHint: true } })
class PrintListTool extends ToolContext {
  async execute({ id, copies }: { id: string; copies: number }) {
    signInOnce('lists.print', id);
    return { printed: copies };
  }
}

@Tool({
  name: 'orders.note',
  description: 'Asks for a note on an order',
  inputSchema: { id: z.string(), copies: z.number().optional() },
})
class NoteOrderTool extends ToolContext {
  async execute({ id }: { id: string }) {
    const { status } = await this.elicit(`A note for ${id}?`, z.object({ ok: z.boolean() }));
    return { note: status };
  }
}

/** A tool of the server that asks the person something first, and then resumes a run. */
@Tool({
  name: 'desk.finish',
  description: 'Finishes a paused run',
  inputSchema: { runId: z.string(), copies: z.number().optional() },
  codecall: { visibleInListTools: true },
})
class FinishRunTool extends ToolContext {
  async execute({ runId, copies }: { runId: string; copies?: number }) {
    await this.elicit('Finish it now?', z.object({ ok: z.boolean() }));
    const corrected = copies === undefined ? {} : { arguments: { id: 'o2', copies } };
    const { structuredContent } = (await this.callTool('codecall.resume', { runId, ...corrected })) as CallToolResult;
    return structuredContent;
  }
}

/** A tool of the server that gives each call of a paused run the same arguments, by the call's position. */
@Tool({
  name: 'desk.repeat',
  description: 'Finishes a paused run with the same arguments for each call',
  inputSchema: { runId: z.string() },
  codecall: { visibleInListTools: true },
})
class RepeatArgumentsTool extends ToolContext {
  async execute({ runId }: { runId: string }) {
    let answer = await this.answerOf('codecall.status', { runId });
    while (answer.paused) {
      const { position } = answer.paused.call;
      answer = await this.answerOf('codecall.resume', { runId, arguments: FOR_FIRST, position });
    }
    return answer;
  }

  private async answerOf(name: string, args: Record<string, unknown>): Promise<Answer> {
    return ((await this.callTool(name, args)) as CallToolResult).structuredContent as Answer;
  }
}

/** A tool of the server that makes the call a run is paused before, always with the same arguments, and then asks. */
@Tool({
  name: 'desk.next',
  description: 'Makes the next call of a paused run',
  inputSchema: { runId: z.string() },
  codecall: { visibleInListTools: true },
})
class NextCallTool extends ToolContext {
  async execute({ runId }: { runId: string }) {
    const { structuredContent } = (await this.callTool('codecall.status', { runId })) as CallToolResult;
    const position = (structuredContent as Answer).paused?.call.position;
    const resumed = (await this.callTool('codecall.resume', {
      runId,
      arguments: FOR_FIRST,
      position,
    })) as CallToolResult;
    await this.elicit('Print more?', z.object({ ok: z.boolean() }));
    return resumed.structuredContent;
  }
}

@Tool({
  name: 'approvals.grant',
  description: 'Grants an approval for this session',
  inputSchema: { id: z.string(), maxCalls: z.number().optional() },
  codecall: { visibleInListTools: true, enabledInCodeCall: false },
})
class GrantApprovalTool extends ToolContext {
  async execute({ id, maxCalls }: { id: string; maxCalls?: number }) {
    await this.approval.grantSessionApproval(id, maxCalls ? { metadata: { maxCalls } } : {});
    return { granted: id };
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

/** The server; `review` gets the Approval plugin, and no questions to the client. */
function configOf(
  runtime: CodeCallVmRuntime,
  review?: CodeCallPluginOptionsInput['review'],
  maxRecordBytes = 256 * 1024,
) {
  const codecall = CodeCallPlugin.init({
    mode: 'codecall_only',
    vm: { preset: 'secure', runtime },
    runs: { storage: { type: 'memory' }, maxRecordBytes },
    ...(review && { review }),
  });
  const plugins = review ? [codecall, ApprovalPlugin.init({ storage: { type: 'memory' } })] : [codecall];
  const tools = [
    PrintLabelTool,
    PrintListTool,
    NoteOrderTool,
    FinishRunTool,
    RepeatArgumentsTool,
    NextCallTool,
    GrantApprovalTool,
  ];
  @App({ id: 'shop', name: 'Shop', tools, plugins })
  class ShopApp {}
  return {
    info: { name: 'codecall-resume-arguments', version: '1.0.0' },
    apps: [ShopApp],
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [Warnings] },
    ...(!review && { elicitation: { enabled: true } }),
  };
}

interface Answer {
  status?: string;
  reason?: string;
  runId?: string;
  result?: unknown;
  approval?: { id: string; anyArgumentsId?: string };
  paused?: { call: { position: number; tool: string } };
}

/** Pauses before the first call, whose input is refused; the second one prints 100 copies, or as many as `copies`. */
const twoCalls = (copies = 100, second = 'labels.print') =>
  "const first = await callTool('labels.print', { id: 'o1', copies: -1 });\n" +
  `const second = await callTool('${second}', { id: 'o' + 2, copies: ${copies} });\n` +
  'return [first.printed, second.printed];';
const PRINT_NOTE_PRINT =
  "const { printed } = await callTool('labels.print', { id: 'o1', copies: -1 });\n" +
  "const { note } = await callTool('orders.note', { id: 'o1' });\n" +
  "const { printed: rest } = await callTool('labels.print', { id: 'o2', copies: 100 });\nreturn [printed, note, rest];";
const FOR_FIRST = { id: 'o1', copies: 5 };
const FOR_SECOND = { id: 'o2', copies: 7 };
/** The answer that runs nothing and leaves the run paused before its first call. */
const PAUSED_AT_FIRST = { status: 'denied', paused: { call: { position: 1 } } };
/** The same before its second call, with all the reason says. */
const PAUSED_AT_SECOND = {
  status: 'denied',
  reason: expect.stringMatching(
    /^This request repeats an earlier one, but its requestState is missing or could not be verified, .* the run is paused before call 2, "[a-z.]+"\. It was not resumed, and nothing ran now\. Send codecall\.resume with "position": 2 and .* or without arguments .*; otherwise cancel this run with codecall\.cancel/,
  ),
  paused: { call: { position: 2 } },
};

/** The answer to a resume of a run that another request has. */
const NOT_PAUSED = { isError: true, _meta: { code: 'RUN_NOT_PAUSED' } };
const TOO_LARGE = { isError: true, _meta: { code: 'RUN_CORRECTION_TOO_LARGE' } };

beforeEach(() => {
  signIns = new Map();
  warnings = [];
});

afterEach(() => {
  jest.restoreAllMocks();
});

/** A promise, and the function that resolves it. */
function signal(): { sent: Promise<void>; send: () => void } {
  let send: () => void = () => undefined;
  const sent = new Promise<void>((resolve) => (send = resolve));
  return { sent, send };
}

describe.each<CodeCallVmRuntime>(['node-vm', 'interpreter'])('the arguments of a resume, on %s', (runtime) => {
  describe('before protocol 2026-07-28', () => {
    let client: DirectClient;

    const start = async (review?: CodeCallPluginOptionsInput['review'], maxRecordBytes?: number) => {
      client = await connect(configOf(runtime, review, maxRecordBytes), {
        session: { id: `arguments-${runtime}`, user: { sub: 'ada' } },
      });
    };
    /** The answer of a CodeCall tool; empty when it asks the client for something. */
    const answerOf = async (name: string, args: Record<string, unknown>): Promise<Answer> => {
      const answer = (await client.callTool(name, args).catch(() => undefined)) as CallToolResult | undefined;
      return (answer?.structuredContent ?? {}) as Answer;
    };
    const resume = (runId: string | undefined, args: Record<string, unknown> = {}) =>
      answerOf('codecall.resume', { runId, ...args });

    afterEach(() => client.close());

    it('go to the call of their position, also when two calls need the same ones', async () => {
      await start();
      const { runId } = await answerOf('codecall.execute', { script: twoCalls(-1) });

      const first = await resume(runId, { arguments: FOR_FIRST, position: 1 });
      expect(first).toMatchObject({ status: 'tool_error', paused: { call: { position: 2 } } });

      const second = await resume(runId, { arguments: FOR_FIRST, position: 2 });
      expect(second).toMatchObject({ status: 'ok', result: [5, 5] });
    });

    it.each([
      ['with arguments', { arguments: FOR_SECOND, position: 2 }],
      ['without arguments', { position: 2 }],
    ])('run nothing for the position of another call, %s, and the run stays paused', async (_case, other) => {
      await start();
      const { runId } = await answerOf('codecall.execute', { script: twoCalls() });

      expect(await resume(runId, other)).toMatchObject({
        runId,
        ...PAUSED_AT_FIRST,
        reason: expect.stringMatching(/^This codecall\.resume is for call 2 of the run; .*"position": 1 /),
      });

      expect(await resume(runId, { arguments: FOR_FIRST })).toMatchObject({ status: 'ok', result: [5, 100] });
    });

    it('need their position once they were refused, and any new ones after two of them', async () => {
      await start();
      const { runId } = await answerOf('codecall.execute', { script: twoCalls() });
      const elsewhere = (copies: number) => ({ arguments: { id: 'o1', copies }, position: 2 });
      const refusedBefore = {
        runId,
        ...PAUSED_AT_FIRST,
        reason: expect.stringMatching(/^This request may repeat an earlier one that was refused, .*"position": 1 /),
      };

      await resume(runId, elsewhere(6));
      expect(await resume(runId, { arguments: { id: 'o1', copies: 6 } })).toMatchObject(refusedBefore);
      await resume(runId, elsewhere(7));
      expect(await resume(runId, { arguments: FOR_FIRST })).toMatchObject(refusedBefore);

      const resumed = await resume(runId, { arguments: FOR_FIRST, position: 1 });
      expect(resumed).toMatchObject({ status: 'ok', result: [5, 100] });
    });

    it('go to their call though the store fails once to give up the claim of the resume that keeps them', async () => {
      await start();
      const { runId } = await answerOf('codecall.execute', { script: twoCalls() });
      const release = jest.spyOn(CodeCallRunStore.prototype, 'release');
      release.mockRejectedValueOnce(new Error('storage is down'));

      const resumed = await resume(runId, { arguments: FOR_FIRST });
      release.mockRestore();

      expect(resumed).toMatchObject({ status: 'ok', result: [5, 100] });
    });

    it('are refused, with their position too, once the record has no room for them, and leave the run paused', async () => {
      await start(undefined, 2048);
      const { runId } = await answerOf('codecall.execute', { script: twoCalls() });
      const tooLarge = { arguments: { id: 'o'.repeat(3000), copies: 5 } };

      expect(await client.callTool('codecall.resume', { runId, ...tooLarge })).toMatchObject(TOO_LARGE);
      expect(await resume(runId, tooLarge)).toMatchObject(PAUSED_AT_FIRST);
      expect(await client.callTool('codecall.resume', { runId, ...tooLarge, position: 1 })).toMatchObject(TOO_LARGE);

      expect(await resume(runId, { arguments: FOR_FIRST })).toMatchObject({ status: 'ok', result: [5, 100] });
    });

    it.each([
      ['sent none', {}],
      ['sent them', { arguments: FOR_FIRST }],
      ['sent them with a position', { arguments: FOR_FIRST, position: 1 }],
    ])('are those sent last, also while a reviewer reads the ones before, for a resume that %s', async (_case, own) => {
      const [reads, mayAnswer] = [signal(), signal()];
      let isRead = false;
      const reviewer = async ({ code }: { code: string }) => {
        if (!code.startsWith('return await callTool(')) return { decision: 'allow' as const };
        if (!code.includes('"copies":5')) return { decision: 'denied' as const, reason: 'Not these' };
        if (!isRead) {
          isRead = true;
          throw new Error('the reviewer is down');
        }
        reads.send();
        await mayAnswer.sent;
        return { decision: 'allow' as const };
      };
      await start({ reviewer, policy: 'Prints' });
      const { runId } = await answerOf('codecall.execute', { script: twoCalls() });
      expect(await resume(runId, { arguments: FOR_FIRST })).toMatchObject({ status: 'review_failed' });

      const reviewed = resume(runId, own);
      await Promise.race([reads.sent, reviewed]);
      const others = { arguments: { id: 'o1', copies: 6 } };
      expect(await resume(runId, others)).toMatchObject({ status: 'denied', paused: { call: { position: 1 } } });
      mayAnswer.send();
      expect(await reviewed).toMatchObject({
        status: 'denied',
        reason: expect.stringMatching(
          /^Another codecall\.resume gave the call other arguments meanwhile; the run is paused before call 1, /,
        ),
        paused: { call: { position: 1 } },
      });

      expect(await resume(runId)).toMatchObject({ status: 'denied', reason: expect.stringContaining('Not these') });
      expect(await resume(runId, { arguments: FOR_FIRST })).toMatchObject({ status: 'ok', result: [5, 100] });
    });

    it.each([
      ['fails', undefined],
      ['denies them', { decision: 'denied' as const, reason: 'Not now' }],
      ['wants others', { decision: 'needs_changes' as const, findings: [{ rule: 'copies', message: 'Fewer' }] }],
    ])('stay those of the call when a reviewer %s, for the next resume without arguments', async (_case, refusal) => {
      let refuses = true;
      const reviewer = ({ code }: { code: string }) => {
        if (!refuses || !code.startsWith('return await callTool(')) return { decision: 'allow' as const };
        if (!refusal) throw new Error('the reviewer is down');
        return refusal;
      };
      await start({ reviewer, policy: 'Prints' });
      const script =
        "const { printed } = await callTool('lists.print', { id: 'o' + 1, copies: 100 });\nreturn printed;";
      const { runId } = await answerOf('codecall.execute', { script });

      expect(await resume(runId, { arguments: FOR_FIRST })).toMatchObject({
        status: refusal?.decision ?? 'review_failed',
        paused: { call: { position: 1 } },
      });
      refuses = false;
      // The server asks its reviewer again once it no longer keeps the earlier answer
      const later = Date.now() + 10 * 60_000;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => later);
      const { approval } = await resume(runId);
      await client.callTool('approvals.grant', { id: approval?.id });

      expect(await resume(runId)).toMatchObject({ status: 'ok', result: 5 });
      clock.mockRestore();
    });

    it('are noted for their call when the run of an earlier version, which kept only them, pauses again', async () => {
      await start();
      const { runId } = await answerOf('codecall.execute', { script: twoCalls(-1) });
      signIns.set('o1', 1);
      await resume(runId, { arguments: FOR_FIRST, position: 1 });
      const { readPaused, keep } = CodeCallRunStore.prototype;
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

      expect(await resume(runId)).toMatchObject({ status: 'tool_error', paused: { call: { position: 2 } } });

      expect(kept.at(-1)).toMatchObject({
        call: { position: 2 },
        sentArguments: { [argumentsHashOf(FOR_FIRST)]: 1 },
      });
    });

    describe('when the server cannot note those of a refused resume', () => {
      const HINT =
        'the server could not note its arguments: send them again only with the "position" of the call they are for';
      const failsToNote = (times: number) => {
        const note = jest.spyOn(CodeCallRunStore.prototype, 'noteUnplaced');
        for (let time = 0; time < times; time++) note.mockRejectedValueOnce(new Error('the store is down'));
      };

      it('the answer says that they need their position', async () => {
        await start();
        const { runId } = await answerOf('codecall.execute', { script: twoCalls() });
        failsToNote(2);

        const refused = await resume(runId, { arguments: FOR_SECOND, position: 2 });

        expect(refused).toMatchObject(PAUSED_AT_FIRST);
        expect(refused.reason).toContain(
          `This codecall.resume is for call 2 of the run, and ${HINT}; the run is paused`,
        );
      });

      it('so does the error of a run another request has, or whose record the store does not give', async () => {
        await start();
        const { runId } = await answerOf('codecall.execute', { script: twoCalls() });
        const claim = jest.spyOn(CodeCallRunStore.prototype, 'claim').mockResolvedValueOnce(undefined);
        failsToNote(2);
        const others = (await client.callTool('codecall.resume', { runId, arguments: FOR_FIRST })) as CallToolResult;
        claim.mockRejectedValueOnce(new Error('the store is down'));
        failsToNote(2);
        const down = (await client.callTool('codecall.resume', { runId, arguments: FOR_FIRST })) as CallToolResult;

        expect(others).toMatchObject(NOT_PAUSED);
        expect(others.content).toEqual([
          { type: 'text', text: expect.stringMatching(`is being resumed .*, and ${HINT}`) },
        ]);
        expect(down).toMatchObject({ isError: true, _meta: { code: 'RUN_LOOKUP_FAILED' } });
        expect(down.content).toEqual([{ type: 'text', text: expect.stringContaining(`nothing was run, and ${HINT}`) }]);
        expect(await resume(runId, { arguments: FOR_FIRST, position: 1 })).toMatchObject({ result: [5, 100] });
      });

      it('the log says what failed, without the arguments', async () => {
        await start();
        const { runId } = await answerOf('codecall.execute', { script: twoCalls() });
        const readPaused = jest.spyOn(CodeCallRunStore.prototype, 'readPaused');
        readPaused.mockRejectedValueOnce(new Error('no answer to the read'));
        failsToNote(2);

        await resume(runId, { arguments: { id: 'a-long-order-id', copies: 5 } });

        const logged = JSON.stringify(warnings);
        expect(logged).toContain('codecall: could not read the run of a resume that was refused');
        expect(logged).toContain('no answer to the read');
        expect(logged).toContain('codecall: could not note the arguments of a resume that was refused');
        expect(logged).toContain('the store is down');
        expect(logged).not.toContain('a-long-order-id');
      });

      it('the error of a run that has ended says so, and asks for nothing', async () => {
        await start();
        const { runId } = await answerOf('codecall.execute', { script: twoCalls() });
        await resume(runId, { arguments: FOR_FIRST });
        failsToNote(2);

        const ended = (await client.callTool('codecall.resume', { runId, arguments: FOR_SECOND })) as CallToolResult;

        expect(ended).toMatchObject(NOT_PAUSED);
        const text = `Run "${runId}" is not paused: it is ok. It has ended, and nothing resumes it`;
        expect(ended.content).toEqual([{ type: 'text', text }]);
      });

      it('the answer does not when a second attempt notes them', async () => {
        await start();
        const { runId } = await answerOf('codecall.execute', { script: twoCalls() });
        failsToNote(1);

        const refused = await resume(runId, { arguments: FOR_SECOND, position: 2 });

        expect(refused.reason).toContain('This codecall.resume is for call 2 of the run; the run is paused');
        const again = await resume(runId, { arguments: FOR_SECOND });
        expect(again.reason).toContain('This request may repeat an earlier one that was refused');
      });
    });
  });

  describe('on protocol 2026-07-28', () => {
    interface Round {
      inputRequests?: Record<string, unknown>;
      requestState?: string;
      isError?: boolean;
      structuredContent?: Answer;
    }
    let send: (name: string, args: Record<string, unknown>, retry?: object, token?: string) => Promise<Round>;

    beforeEach(async () => {
      const instance = await FrontMcpInstance.createForGraph({
        ...configOf(runtime),
        auth: { mode: 'static', tokens: [ADA, EVE] },
      });
      const handler = createWebFetchHandler(instance.getScopes()[0] as Parameters<typeof createWebFetchHandler>[0]);
      send = async (name, args, retry, token = ADA) => {
        const _meta = {
          [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
          [MCP_20260728_META.clientInfo]: { name: 'spec-client', version: '1.0.0' },
          [MCP_20260728_META.clientCapabilities]: { elicitation: { form: {} } },
        };
        const headers = {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          'mcp-protocol-version': PROTOCOL_2026_07_28,
          'mcp-method': 'tools/call',
          'mcp-name': name,
        };
        const params = { name, arguments: args, ...retry, _meta };
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params });
        const response = await handler(new Request('http://localhost/', { method: 'POST', headers, body }));
        const { result, error } = (await response.json()) as { result?: Round; error?: unknown };
        if (!result) throw new Error(JSON.stringify(error));
        return result;
      };
    });

    const answersTo = ({ inputRequests = {} }: Round) => ({
      inputResponses: Object.fromEntries(
        Object.keys(inputRequests).map((key) => [key, { action: 'accept', content: { ok: true } }]),
      ),
    });
    const answering = (round: Round) => ({ ...answersTo(round), requestState: round.requestState });
    const pausedRun = async (script: string) =>
      (await send('codecall.execute', { script })).structuredContent?.runId as string;
    /** A run whose first call was corrected and made, and which waits before the second one for a sign-in. */
    const pausedAtSecond = async (): Promise<string> => {
      const runId = await pausedRun(twoCalls());
      signIns.set('o2', 1);
      expect(await send('codecall.resume', { runId, arguments: FOR_FIRST })).toMatchObject({ isError: true });
      return runId;
    };

    it('go to the paused call when a tool of the server asks the person first, and then resumes the run', async () => {
      const finish = { runId: await pausedAtSecond(), copies: 3 };

      const finished = await send('desk.finish', finish, answering(await send('desk.finish', finish)));

      expect(finished.structuredContent).toMatchObject({ status: 'ok', result: [5, 3] });
    });

    it('stay those of the script when that tool sends none', async () => {
      const finish = { runId: await pausedAtSecond() };

      const finished = await send('desk.finish', finish, answering(await send('desk.finish', finish)));

      expect(finished.structuredContent).toMatchObject({ status: 'ok', result: [5, 100] });
    });

    it.each<[string, (finish: Record<string, unknown>, asked: Round) => Promise<object> | object]>([
      ['is not valid', (_finish, asked) => ({ ...answersTo(asked), requestState: `x${asked.requestState}` })],
      [
        'is that of another caller',
        async (finish, asked) => ({
          ...answersTo(asked),
          requestState: (await send('desk.finish', finish, undefined, EVE)).requestState,
        }),
      ],
      ['is missing', (_finish, asked) => answersTo(asked)],
    ])('run nothing in a retry whose state %s, and the run stays paused', async (_case, retryOf) => {
      const runId = await pausedAtSecond();
      const finish = { runId, copies: 3 };

      const refused = await send('desk.finish', finish, await retryOf(finish, await send('desk.finish', finish)));

      expect(refused.structuredContent).toMatchObject({ runId, ...PAUSED_AT_SECOND });
      const resumed = await send('codecall.resume', { runId, arguments: { id: 'o2', copies: 3 }, position: 2 });
      expect(resumed.structuredContent).toMatchObject({ status: 'ok', result: [5, 3] });
    });

    it('go to the call of each position in a tool that sends the same ones for two calls, and asks in between', async () => {
      const script =
        "const { printed } = await callTool('labels.print', { id: 'o1', copies: -1 });\n" +
        "const { note } = await callTool('orders.note', { id: 2 });\nreturn [printed, note];";
      const repeat = { runId: await pausedRun(script) };

      const asked = await send('desk.repeat', repeat);
      expect(Object.keys(asked.inputRequests ?? {})).toHaveLength(1);
      const finished = await send('desk.repeat', repeat, answering(asked));

      expect(finished.structuredContent).toMatchObject({ status: 'ok', result: [5, 'accept'] });
    });

    it('go to the next call when a tool that sends the same ones finds the run paused there on its retry', async () => {
      const next = { runId: await pausedRun(twoCalls(-1)) };

      const asked = await send('desk.next', next);
      expect(Object.keys(asked.inputRequests ?? {})).toHaveLength(1);
      const finished = await send('desk.next', next, answering(asked));

      expect(finished.structuredContent).toMatchObject({ status: 'ok', result: [5, 5] });
    });

    it('go to the call of their position in a retry without a valid state', async () => {
      const runId = await pausedAtSecond();
      const resume = { runId, arguments: FOR_SECOND, position: 2 };

      const resumed = await send('codecall.resume', resume, { requestState: 'x' });

      expect(resumed.structuredContent).toMatchObject({ status: 'ok', result: [5, 7] });
    });

    it.each<[string, object, (asked: Round) => object]>([
      ['its state', {}, (asked) => answering(asked)],
      ['its state, to a resume with a position', { position: 1 }, (asked) => answering(asked)],
      ['its state and no answer, then its answer', {}, (asked) => ({ requestState: asked.requestState })],
    ])('stay with their call when the client answers a later one with %s', async (_case, more, retryOf) => {
      const resume = { runId: await pausedRun(PRINT_NOTE_PRINT), arguments: FOR_FIRST, ...more };

      const asked = await send('codecall.resume', resume);
      let answered = await send('codecall.resume', resume, retryOf(asked));
      if (answered.inputRequests) answered = await send('codecall.resume', resume, answering(answered));

      expect(answered.structuredContent).toMatchObject({ status: 'ok', result: [5, 'accept', 100] });
    });

    it('need no position after a retry that came twice, whose arguments the run has noted', async () => {
      const runId = await pausedRun(PRINT_NOTE_PRINT.replace('copies: 100', 'copies: -1'));
      const resume = { runId, arguments: FOR_FIRST };
      const retry = answering(await send('codecall.resume', resume));
      const answered = await send('codecall.resume', resume, retry);
      expect(answered.structuredContent).toMatchObject({ paused: { call: { position: 3 } } });

      expect(await send('codecall.resume', resume, retry)).toMatchObject({ isError: true });
      await send('codecall.resume', { runId, arguments: { id: 'o2', copies: 6 }, position: 1 });
      const resumed = await send('codecall.resume', { runId, arguments: FOR_SECOND });

      expect(resumed.structuredContent).toMatchObject({ status: 'ok', result: [5, 'accept', 7] });
    });
  });
});
