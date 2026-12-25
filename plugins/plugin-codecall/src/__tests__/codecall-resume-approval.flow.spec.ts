/**
 * Corrected arguments of a `codecall.resume` that the server's reviewer wants a person to approve, on both runtimes: a
 * client that can ask its user is asked, on protocol 2026-07-28 and before it, and the corrected call then runs once.
 * Until then, and after a no, the run stays paused and the answer says so.
 */
import 'reflect-metadata';

import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';
import {
  App,
  connect,
  createWebFetchHandler,
  FrontMcpInstance,
  LogLevel,
  Tool,
  ToolContext,
  z,
  type ConnectOptions,
  type DirectClient,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';
import type { CodeCallVmRuntime } from '../codecall.types';
import { MAX_SHOWN_CHARS } from '../review/approval-elicitation';

jest.setTimeout(60_000);

const TOKEN = 'sk-resume-approval-0001';

/** The calls that reached their tool, in turn. */
let calls: string[] = [];
let refundsAreOn = true;

@Tool({ name: 'orders.note', description: 'Adds a note to an order', inputSchema: { id: z.string() } })
class NoteOrderTool extends ToolContext {
  async execute({ id }: { id: string }) {
    calls.push(`note ${id}`);
    return { noted: id };
  }
}

@Tool({
  name: 'orders.refund',
  description: 'Refunds part of an order',
  inputSchema: { id: z.string(), cents: z.number().int().positive() },
  enabled: { get: () => refundsAreOn, subscribe: () => () => undefined },
  authorities: { attributes: { conditions: [{ path: 'input.id', op: 'neq', value: 'o9' }] } },
})
class RefundOrderTool extends ToolContext {
  async execute({ id, cents }: { id: string; cents: number }) {
    calls.push(`refund ${id.slice(0, 10)} ${cents}`);
    return { refunded: cents };
  }
}

@Tool({
  name: 'orders.void',
  description: 'Voids an order for good',
  inputSchema: { id: z.string() },
  annotations: { destructiveHint: true },
})
class VoidOrderTool extends ToolContext {
  async execute({ id }: { id: string }) {
    calls.push(`void ${id}`);
    return { voided: id };
  }
}

interface Answer {
  status?: string;
  reason?: string;
  runId?: string;
  result?: unknown;
  paused?: { call: { position: number; tool: string } };
}

/** Pauses before the refund, whose input is refused, after the note was made. */
const SCRIPT =
  "await callTool('orders.note', { id: 'o1' });\n" +
  "const { refunded } = await callTool('orders.refund', { id: 'o1', cents: -1 });\nreturn refunded;";
const CORRECTED = { id: 'o1', cents: 5 };

/** The server, whose reviewer allows every script but a refund on its own: a person is to read that one. */
function configOf(runtime: CodeCallVmRuntime, elicitation = true) {
  const reviewer = ({ code }: { code: string }) =>
    code.startsWith('return await callTool("orders.refund"')
      ? { decision: 'needs_approval' as const, reason: 'A person reads each refund' }
      : { decision: 'allow' as const };
  const plugin = CodeCallPlugin.init({
    mode: 'codecall_only',
    vm: { preset: 'secure', runtime },
    runs: { storage: { type: 'memory' } },
    // A tool whose rule reads the arguments is not one a script is known to have
    review: { reviewer, policy: 'Refunds', rules: { availability: false } },
  });
  @App({ id: 'shop', name: 'Shop', tools: [NoteOrderTool, RefundOrderTool, VoidOrderTool], plugins: [plugin] })
  class ShopApp {}
  return {
    info: { name: 'codecall-resume-approval', version: '1.0.0' },
    apps: [ShopApp],
    logging: { level: LogLevel.Off },
    authorities: {},
    ...(elicitation && { elicitation: { enabled: true } }),
  };
}

/** The answer to a corrected refund the caller may not make: nobody is asked, and nothing ran. */
const MAY_NOT_REFUND = {
  status: 'denied',
  reason:
    'This caller may not call "orders.refund" with these arguments now; the run was not resumed: send other arguments ' +
    'with codecall.resume, and "position": 2, or resume it once the call is allowed; otherwise cancel this run with ' +
    'codecall.cancel before you send the calls that did not run in a new script',
  paused: { call: { position: 2, tool: 'orders.refund' } },
};

beforeEach(() => {
  calls = [];
  refundsAreOn = true;
});

describe.each<CodeCallVmRuntime>(['node-vm', 'interpreter'])('corrected arguments to approve, on %s', (runtime) => {
  describe('before protocol 2026-07-28', () => {
    let client: DirectClient;
    let questions: string[];

    /** The run paused before its refund, on a server whose client answers its questions with `approves` in turn. */
    async function pausedRun(approves: boolean[], elicitation = true): Promise<string> {
      questions = [];
      const onElicitation: ConnectOptions['onElicitation'] = async ({ message }) => {
        questions.push(message);
        return { action: 'accept', content: { approve: approves.shift() ?? false } };
      };
      const session = { id: `resume-approval-${runtime}-${approves.length}`, user: { sub: 'ada' } };
      client = await connect(configOf(runtime, elicitation), { session, onElicitation });
      const paused = await answerOf('codecall.execute', { script: SCRIPT });
      expect(paused).toMatchObject({ status: 'tool_error', paused: { call: { position: 2, tool: 'orders.refund' } } });
      return paused.runId as string;
    }
    const answerOf = async (name: string, args: Record<string, unknown>): Promise<Answer> =>
      ((await client.callTool(name, args)) as { structuredContent: Answer }).structuredContent;

    afterEach(() => client.close());

    it('asks the person about the corrected call, and makes it once they approve', async () => {
      const runId = await pausedRun([true]);

      expect(await answerOf('codecall.resume', { runId, arguments: CORRECTED })).toMatchObject({
        status: 'ok',
        runId,
        result: 5,
      });
      expect(questions).toEqual([expect.stringMatching(/^A person reads each refund\n[^]*\{"cents":5,"id":"o1"\}/)]);
      expect(calls).toEqual(['note o1', 'refund o1 5']);
    });

    it('keeps the run paused with the corrected arguments when the person declines, and asks again on resume', async () => {
      const runId = await pausedRun([false, true]);

      const declined = await answerOf('codecall.resume', { runId, arguments: CORRECTED });

      expect(declined).toMatchObject({ status: 'denied', runId, paused: { call: { tool: 'orders.refund' } } });
      expect(declined.reason).toBe('A person reads each refund; the person did not approve it');
      expect(calls).toEqual(['note o1']);
      expect(await answerOf('codecall.resume', { runId })).toMatchObject({ status: 'ok', result: 5 });
      expect(questions).toHaveLength(2);
      expect(calls).toEqual(['note o1', 'refund o1 5']);
    });

    it('asks nobody about a call it cannot show in full, and says so', async () => {
      const runId = await pausedRun([true]);

      const denied = await answerOf('codecall.resume', {
        runId,
        arguments: { ...CORRECTED, id: 'o'.repeat(MAX_SHOWN_CHARS) },
      });

      expect(denied).toMatchObject({ status: 'denied', paused: { call: { tool: 'orders.refund' } } });
      expect(denied.reason).toContain('it cannot be shown to a person in full here');
      expect([questions, calls]).toEqual([[], ['note o1']]);
    });

    it('asks nobody about a call whose tool is switched off, and makes it once the tool is back on', async () => {
      const runId = await pausedRun([true]);
      refundsAreOn = false;

      expect(await answerOf('codecall.resume', { runId, arguments: CORRECTED })).toMatchObject(MAY_NOT_REFUND);
      expect([questions, calls]).toEqual([[], ['note o1']]);

      refundsAreOn = true;
      expect(await answerOf('codecall.resume', { runId })).toMatchObject({ status: 'ok', result: 5 });
      expect([questions.length, calls]).toEqual([1, ['note o1', 'refund o1 5']]);
    });

    it('asks nobody about arguments a rule of the tool refuses, and takes others', async () => {
      const runId = await pausedRun([true]);

      const refused = await answerOf('codecall.resume', { runId, arguments: { id: 'o9', cents: 5 } });

      expect(refused).toMatchObject(MAY_NOT_REFUND);
      expect([questions, calls]).toEqual([[], ['note o1']]);
      expect(await answerOf('codecall.resume', { runId, arguments: CORRECTED })).toMatchObject({ status: 'ok' });
      expect([questions.length, calls]).toEqual([1, ['note o1', 'refund o1 5']]);
    });

    it('says why nobody can be asked on a server without elicitation, though the client supports it', async () => {
      const runId = await pausedRun([true], false);

      const denied = await answerOf('codecall.resume', { runId, arguments: CORRECTED });

      expect(denied).toMatchObject({ status: 'denied', runId, paused: { call: { tool: 'orders.refund' } } });
      expect(denied.reason).toContain('elicitation, which is not enabled on the server or not supported by the client');
      expect([questions, calls]).toEqual([[], ['note o1']]);
    });
  });

  describe('on protocol 2026-07-28', () => {
    interface Round {
      inputRequests?: Record<string, { params: { message: string } }>;
      requestState?: string;
      structuredContent?: Answer;
    }
    let send: (name: string, args: Record<string, unknown>, retry?: object) => Promise<Round>;

    beforeEach(async () => {
      const instance = await FrontMcpInstance.createForGraph({
        ...configOf(runtime),
        auth: { mode: 'static', tokens: [TOKEN] },
      });
      const handler = createWebFetchHandler(instance.getScopes()[0] as Parameters<typeof createWebFetchHandler>[0]);
      send = async (name, args, retry) => {
        const _meta = {
          [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
          [MCP_20260728_META.clientInfo]: { name: 'spec-client', version: '1.0.0' },
          [MCP_20260728_META.clientCapabilities]: { elicitation: { form: {} } },
        };
        const response = await handler(
          new Request('http://localhost/', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json',
              authorization: `Bearer ${TOKEN}`,
              'mcp-protocol-version': PROTOCOL_2026_07_28,
              'mcp-method': 'tools/call',
              'mcp-name': name,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name, arguments: args, ...retry, _meta },
            }),
          }),
        );
        const { result, error } = (await response.json()) as { result?: Round; error?: unknown };
        if (!result) throw new Error(JSON.stringify(error));
        return result;
      };
    });

    const questionsOf = ({ inputRequests = {} }: Round) =>
      Object.values(inputRequests).map(({ params }) => params.message.split('\n')[0]);
    const answering = ({ inputRequests = {}, requestState }: Round, approve: boolean) => ({
      inputResponses: Object.fromEntries(
        Object.keys(inputRequests).map((key) => [key, { action: 'accept', content: { approve } }]),
      ),
      requestState,
    });
    const pausedRun = async (script: string) =>
      (await send('codecall.execute', { script })).structuredContent?.runId as string;

    it('asks the person about the corrected call, and makes it once they approve', async () => {
      const args = { runId: await pausedRun(SCRIPT), arguments: CORRECTED };

      const asked = await send('codecall.resume', args);
      expect(questionsOf(asked)).toEqual(['A person reads each refund']);
      expect(calls).toEqual(['note o1']);
      const resumed = await send('codecall.resume', args, answering(asked, true));

      expect(resumed.structuredContent).toMatchObject({ status: 'ok', result: 5 });
      expect(calls).toEqual(['note o1', 'refund o1 5']);
      await expect(send('codecall.resume', args, answering(asked, true))).resolves.toMatchObject({ isError: true });
      expect(calls).toEqual(['note o1', 'refund o1 5']);
    });

    it('makes the corrected call once with an approval whose state is not valid, since the run keeps the arguments', async () => {
      const args = { runId: await pausedRun(SCRIPT), arguments: CORRECTED };

      const approved = answering(await send('codecall.resume', args), true);
      const resumed = await send('codecall.resume', args, { ...approved, requestState: `x${approved.requestState}` });

      expect(resumed.structuredContent).toMatchObject({ status: 'ok', result: 5 });
      expect(calls).toEqual(['note o1', 'refund o1 5']);
    });

    it('keeps the run paused when the person declines, and makes no call', async () => {
      const args = { runId: await pausedRun(SCRIPT), arguments: CORRECTED };

      const declined = await send('codecall.resume', args, answering(await send('codecall.resume', args), false));

      expect(declined.structuredContent).toMatchObject({
        status: 'denied',
        reason: 'A person reads each refund; the person did not approve it',
        paused: { call: { position: 2, tool: 'orders.refund' } },
      });
      expect(calls).toEqual(['note o1']);
    });

    it('asks nobody about a call whose tool is switched off, before the person answers or after', async () => {
      const args = { runId: await pausedRun(SCRIPT), arguments: CORRECTED };
      const asked = await send('codecall.resume', args);
      refundsAreOn = false;

      const again = await send('codecall.resume', args);
      const answered = await send('codecall.resume', args, answering(asked, true));

      expect([questionsOf(again), questionsOf(answered)]).toEqual([[], []]);
      expect(again.structuredContent).toMatchObject(MAY_NOT_REFUND);
      expect(answered.structuredContent).toMatchObject(MAY_NOT_REFUND);
      expect(calls).toEqual(['note o1']);
    });

    it('asks once for the corrected call when a later call of the script needs an approval too', async () => {
      const script = `${SCRIPT.replace(/return refunded;$/, '')}return await callTool('orders.void', { id: 'o' + refunded });`;
      const args = { runId: await pausedRun(script), arguments: CORRECTED };

      const first = await send('codecall.resume', args);
      const second = await send('codecall.resume', args, answering(first, true));
      expect([questionsOf(first), questionsOf(second)]).toEqual([
        ['A person reads each refund'],
        [expect.stringContaining('orders.void')],
      ]);
      const ended = await send('codecall.resume', args, answering(second, true));

      expect(ended.structuredContent).toMatchObject({ status: 'ok', result: { voided: 'o5' } });
      expect(calls).toEqual(['note o1', 'refund o1 5', 'void o5']);
    });
  });
});
