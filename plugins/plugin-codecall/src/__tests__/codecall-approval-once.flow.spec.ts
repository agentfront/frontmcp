/**
 * What CodeCall asks a person on protocol 2026-07-28, where the answers come with the request sent again: each approval,
 * and each question of a called tool, is asked for once, for codecall.invoke and codecall.execute, whether a rule, the
 * server's reviewer or a budget wants it, and in a task. A tool of the server that makes several such calls asks for each
 * once, at once or in turn, and each runs once: a later round gets what it answered.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';
import { App, createWebFetchHandler, FrontMcpInstance, LogLevel, Tool, tool, ToolContext } from '@frontmcp/sdk';

import { CodeCallBudgetStore } from '../budgets/budget-store';
import CodeCallPlugin from '../codecall.plugin';
import type { CodeCallPluginOptionsInput } from '../codecall.types';
import CodeCallReviewService from '../review/review.service';
import { CodeCallRunStore } from '../runs/run-record.store';
import { ExecuteTool } from '../tools';

jest.setTimeout(60_000);

const TOKEN = 'sk-approval-once-0001';

/** The accounts that were closed, in turn. */
let closed: string[] = [];

@Tool({
  name: 'users.close',
  description: 'Closes a user account for good',
  inputSchema: { id: z.string() },
  annotations: { destructiveHint: true },
})
class CloseUserTool extends ToolContext {
  async execute({ id }: { id: string }) {
    if (id.startsWith('slow')) await new Promise((resolve) => setTimeout(resolve, 600));
    closed.push(id);
    return { closed: id };
  }
}

@Tool({
  name: 'users.merge',
  description: 'Merges a user account into another, which the user picks',
  inputSchema: { id: z.string() },
  annotations: { destructiveHint: true },
})
class MergeUserTool extends ToolContext {
  async execute({ id }: { id: string }) {
    const answer = await this.elicit('Merge into which account?', z.object({ approve: z.boolean() }));
    return { merged: id, answer: answer.status };
  }
}

@Tool({
  name: 'users.purge',
  description: 'Deletes a user account and its data',
  inputSchema: { id: z.string().refine((id) => id !== 'owner', 'the owner stays') },
  annotations: { destructiveHint: true },
})
class PurgeUserTool extends ToolContext {
  async execute({ id }: { id: string }) {
    return { purged: id };
  }
}

/** A tool of the server that calls a CodeCall tool, and may run as a task. */
@Tool({
  name: 'ops.close-user',
  description: 'Closes a user account through CodeCall',
  inputSchema: { tool: z.string(), args: z.record(z.string(), z.unknown()) },
  execution: { taskSupport: 'optional' },
  codecall: { enabledInCodeCall: false, visibleInListTools: true },
})
class CloseThroughCodeCallTool extends ToolContext {
  async execute({ tool, args }: { tool: string; args: Record<string, unknown> }) {
    const { structuredContent, content } = await this.callTool(tool, args);
    return { answer: structuredContent ?? content };
  }
}

interface CodeCallCall {
  tool: string;
  args: Record<string, unknown>;
}

/** A tool of the server that makes several calls through CodeCall, together or one after the other, and may ask itself. */
@Tool({
  name: 'ops.several',
  description: 'Makes several calls through CodeCall',
  inputSchema: {
    calls: z.array(z.object({ tool: z.string(), args: z.record(z.string(), z.unknown()) })),
    together: z.boolean(),
    asksBetween: z.boolean().default(false),
  },
  execution: { taskSupport: 'optional' },
  codecall: { enabledInCodeCall: false, visibleInListTools: true },
})
class SeveralCallsTool extends ToolContext {
  async execute({ calls, together, asksBetween }: { calls: CodeCallCall[]; together: boolean; asksBetween: boolean }) {
    const answerOf = async ({ tool, args }: CodeCallCall) => {
      const { structuredContent, content } = await this.callTool(tool, args);
      return structuredContent ?? content;
    };
    if (together) return { answers: await Promise.all(calls.map(answerOf)) };
    const answers: unknown[] = [];
    for (const call of calls) {
      if (asksBetween && answers.length > 0) {
        await this.elicit(`Go on after ${answers.length}?`, z.object({ approve: z.boolean() }));
      }
      answers.push(await answerOf(call));
    }
    return { answers };
  }
}

let salariesAreOpen = true;

@Tool({
  name: 'users.salary',
  description: 'Reads what a user earns',
  inputSchema: {},
  annotations: { readOnlyHint: true },
  enabled: { get: () => salariesAreOpen, subscribe: () => () => undefined },
})
class ReadSalaryTool extends ToolContext {
  async execute() {
    return { salary: 4200 };
  }
}

/** The users in the queue; the last one stays. */
let queue: string[] = [];

@Tool({
  name: 'users.next',
  description: 'Reads which user is next in the queue, or the one the client names',
  inputSchema: { named: z.string().optional() },
  annotations: { readOnlyHint: true },
})
class NextUserTool extends ToolContext {
  async execute({ named }: { named?: string }) {
    return { id: named ?? (queue.length > 1 ? queue.shift() : queue[0]) };
  }
}

let greetingsAreOpen = true;

@Tool({
  name: 'users.greet',
  description: 'Greets a user in words the client picks',
  inputSchema: { id: z.string().refine(() => greetingsAreOpen, 'Greetings are closed') },
  annotations: { readOnlyHint: true },
})
class GreetUserTool extends ToolContext {
  async execute({ id }: { id: string }) {
    const answer = await this.elicit('In which words?', z.object({ approve: z.boolean() }));
    return { greeted: id, answer: answer.status };
  }
}

/** Whether the last watch ended because its call was given up. */
let watchStopped = false;
/** How long a watch takes when nobody stops it. */
let watchMs = 3000;

@Tool({
  name: 'users.watch',
  description: 'Watches the users until it is stopped',
  inputSchema: {},
  annotations: { readOnlyHint: true },
})
class WatchUsersTool extends ToolContext {
  async execute() {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, watchMs);
      this.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        watchStopped = true;
        resolve();
      });
    });
    return { watched: true };
  }
}

@Tool({
  name: 'users.pick',
  description: 'Asks which user is meant',
  inputSchema: { of: z.string() },
  annotations: { readOnlyHint: true },
})
class PickUserTool extends ToolContext {
  async execute({ of }: { of: string }) {
    const answer = await this.elicit(`Which user of ${of}?`, z.object({ approve: z.boolean() }));
    return { of, answer: answer.status };
  }
}

@Tool({
  name: 'users.export',
  description: 'Lists every user',
  inputSchema: {},
  annotations: { readOnlyHint: true },
})
class ExportUsersTool extends ToolContext {
  async execute() {
    return { users: Array.from({ length: 200 }, (_, index) => `user ${index}`) };
  }
}

@Tool({
  name: 'users.block',
  description: 'Blocks a user, at most one in a while',
  inputSchema: { id: z.string() },
  annotations: { destructiveHint: true },
  rateLimit: { maxRequests: 1, windowMs: 1000 },
})
class BlockUserTool extends ToolContext {
  async execute({ id }: { id: string }) {
    return { blocked: id };
  }
}

/** The reports that were published, in turn. */
let published: string[] = [];

@Tool({
  name: 'reports.publish',
  description: 'Publishes the report of the month',
  inputSchema: { id: z.string() },
  authorities: { attributes: { match: { 'input.id': 'may' } } },
})
class PublishReportTool extends ToolContext {
  async execute({ id }: { id: string }) {
    published.push(id);
    return { published: id };
  }
}

/** The arguments archives were read with, in turn. */
let archivesRead: string[] = [];
let archivesAreOpen = true;

@Tool({
  name: 'reports.archive',
  description: 'Reads the archive of a month',
  inputSchema: { id: z.string() },
  annotations: { readOnlyHint: true },
  authorities: { attributes: { match: { 'input.id': 'may' } }, guards: [() => archivesAreOpen] },
})
class ReadArchiveTool extends ToolContext {
  async execute({ id }: { id: string }) {
    archivesRead.push(id);
    return { archived: id };
  }
}

@Tool({
  name: 'reports.count',
  description: 'Counts the reports of a month',
  inputSchema: { id: z.string() },
  annotations: { readOnlyHint: true },
  authorities: { guards: [() => archivesAreOpen] },
})
class CountReportsTool extends ToolContext {
  async execute({ id }: { id: string }) {
    return { counted: id };
  }
}

@Tool({ name: 'mail.send', description: 'Sends a mail, and says that it failed', inputSchema: { id: z.string() } })
class SendMailTool extends ToolContext {
  async execute({ id }: { id: string }): Promise<{ sent: string }> {
    throw new Error(`the answer for ${id} got lost`);
  }
}

const STEPS = Array.from({ length: 10 }, (_, at) =>
  tool({ name: `steps.n${at}`, description: `Step ${at}`, inputSchema: {} })(() => ({ done: at })),
);

const TOOLS = [
  CountReportsTool,
  SendMailTool,
  ...STEPS,
  PublishReportTool,
  ReadArchiveTool,
  CloseUserTool,
  MergeUserTool,
  PurgeUserTool,
  CloseThroughCodeCallTool,
  SeveralCallsTool,
  ReadSalaryTool,
  NextUserTool,
  GreetUserTool,
  WatchUsersTool,
  PickUserTool,
  ExportUsersTool,
  BlockUserTool,
];

interface Answer {
  resultType?: string;
  inputRequests?: Record<string, { params: { message: string } }>;
  requestState?: string;
  structuredContent?: { status?: string; result?: unknown; answer?: unknown; answers?: unknown[] };
  task?: { taskId: string };
  status?: string;
}
type Send = (name: string, args: Record<string, unknown>, retry?: object) => Promise<Answer>;

interface Server {
  call: Send;
  request(method: string, params: Record<string, unknown>, extensions?: object): Promise<Answer>;
}

async function startServer(options: CodeCallPluginOptionsInput): Promise<Server> {
  const plugin = CodeCallPlugin.init({
    mode: 'codecall_only',
    runs: { storage: { type: 'memory' } },
    ...options,
  });
  @App({ id: 'crm', name: 'CRM', tools: TOOLS, plugins: [plugin] })
  class CrmApp {}
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'codecall-approval-once', version: '1.0.0' },
    apps: [CrmApp],
    logging: { level: LogLevel.Off },
    elicitation: { enabled: true },
    authorities: { claimsMapping: { roles: 'roles' } },
    tasks: { enabled: true, defaultPollIntervalMs: 20 },
    auth: { mode: 'static', tokens: [TOKEN] },
  });
  const handler = createWebFetchHandler(instance.getScopes()[0] as Parameters<typeof createWebFetchHandler>[0]);
  const request: Server['request'] = async (method, params, extensions) => {
    const response = await handler(
      new Request('http://localhost/', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${TOKEN}`,
          'mcp-protocol-version': PROTOCOL_2026_07_28,
          'mcp-method': method,
          ...(typeof params['name'] === 'string' && { 'mcp-name': params['name'] }),
          ...(typeof params['taskId'] === 'string' && { 'mcp-name': params['taskId'] }),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
              [MCP_20260728_META.clientInfo]: { name: 'spec-client', version: '1.0.0' },
              [MCP_20260728_META.clientCapabilities]: { elicitation: { form: {} }, ...(extensions && { extensions }) },
            },
          },
        }),
      }),
    );
    const body = (await response.json()) as { result?: Answer; error?: unknown };
    if (!body.result) throw new Error(JSON.stringify(body.error));
    return body.result;
  };
  return { request, call: (name, args, retry) => request('tools/call', { name, arguments: args, ...retry }) };
}

/** The first line of each question an answer asks. */
const questionsOf = (answer: Answer): string[] =>
  Object.values(answer.inputRequests ?? {}).map(({ params }) => params.message.split('\n')[0] ?? '');
const accepting = (answer: Answer) => ({
  inputResponses: Object.fromEntries(
    Object.keys(answer.inputRequests ?? {}).map((key) => [key, { action: 'accept', content: { approve: true } }]),
  ),
  requestState: answer.requestState,
});

const declining = (answer: Answer) => ({
  inputResponses: Object.fromEntries(
    Object.keys(answer.inputRequests ?? {}).map((key) => [key, { action: 'decline' }]),
  ),
  requestState: answer.requestState,
});

const ASKING_REVIEWER = {
  rules: false as const,
  policy: 'p',
  reviewer: () => ({ decision: 'needs_approval' as const, reason: 'A person reads each script' }),
};
const REVIEW_BY: Record<string, CodeCallPluginOptionsInput> = {
  'a rule': { review: {} },
  "the server's reviewer": { review: ASKING_REVIEWER },
};
const CLOSE_BY: Array<[string, Record<string, unknown>]> = [
  ['codecall.invoke', { tool: 'users.close', input: { id: 'u1' } }],
  ['codecall.execute', { script: "return await callTool('users.close', { id: 'u1' });" }],
];
/** Without a kept run, this script ends at its second call: it cannot run again from its start after the first. */
const CLOSE_BOTH = "await parallel(['u1', 'u2'], (id) => callTool('users.close', { id }));\nreturn 'closed';";
const callBudget = (limit: number): CodeCallPluginOptionsInput['budgets'] => ({
  limits: [{ name: 'calls', counts: 'toolCalls', limit, windowSeconds: 1_000_000_000 }],
  storage: { type: 'memory' },
});

describe('CodeCall: what one call asks a person for (2026-07-28)', () => {
  describe('of two equal calls a script makes at once', () => {
    const args = { script: "return await parallel(['u1', 'u1'], (id) => callTool('users.close', { id }));" };
    let calls = 0;
    /** Lets the second call be judged first when the script goes on after an approval, which it then uses. */
    function judgeTheSecondFirst() {
      const exceededOf = CodeCallBudgetStore.prototype.exceededOf;
      const judging = jest.spyOn(CodeCallBudgetStore.prototype, 'exceededOf');
      judging.mockImplementation(async function (this: CodeCallBudgetStore, ...of) {
        calls += 1;
        if (calls === 3) await new Promise((resolve) => setTimeout(resolve, 40));
        return exceededOf.apply(this, of);
      });
    }
    /** The questions of one request, answered in turn with `approves`, and what it answers in the end. */
    async function play(approves: readonly boolean[]) {
      const { call } = await startServer({ review: {}, budgets: callBudget(1000) });
      calls = 0;
      let answer = await call('codecall.execute', args);
      let asked = 0;
      while (answer.inputRequests && asked < 5) {
        const approve = approves[asked] ?? false;
        asked += Object.keys(answer.inputRequests).length;
        calls = 0;
        answer = await call('codecall.execute', args, approve ? accepting(answer) : declining(answer));
      }
      return { asked, status: (answer.structuredContent as { status?: string } | undefined)?.status };
    }
    afterEach(() => jest.restoreAllMocks());

    it.each(['first', 'second'])('asks for each, the %s judged first', async (judged) => {
      if (judged === 'second') judgeTheSecondFirst();

      expect((await play([true, true])).asked).toBe(2);
    });

    it.each(['first', 'second'])('takes a no for the one asked for last, the %s judged first', async (judged) => {
      if (judged === 'second') judgeTheSecondFirst();

      expect(await play([true, false])).toEqual({ asked: 2, status: 'denied' });
    });
  });

  it('asks once for a call whose arguments the tool refuses, beside one that waits for its approval', async () => {
    const { call } = await startServer({ review: {} });
    const args = { script: "return await parallel(['owner', 'u1'], (id) => callTool('users.purge', { id }));" };

    let answer = await call('codecall.execute', args);
    const asked: string[] = [];
    while (answer.inputRequests && asked.length < 5) {
      asked.push(...questionsOf(answer));
      answer = await call('codecall.execute', args, accepting(answer));
    }

    expect(asked).toHaveLength(2);
    expect(answer.structuredContent).toMatchObject({ status: 'tool_error' });
  });

  it('asks for the approval of an invoked call and of its script once each', async () => {
    const { call } = await startServer({ review: { ...ASKING_REVIEWER, rules: {} } });
    const args = { tool: 'users.close', input: { id: 'u1' } };

    const first = await call('codecall.invoke', args);
    const second = await call('codecall.invoke', args, accepting(first));
    const third = await call('codecall.invoke', args, accepting(second));

    expect(questionsOf(first)[0]).toContain('users.close');
    expect(questionsOf(second)).toEqual(['A person reads each script']);
    expect(questionsOf(third)).toEqual([]);
  });

  it('keeps the approval when the invoked tool then asks the client itself, and counts the call once in a budget', async () => {
    const { call } = await startServer({ review: {}, budgets: callBudget(2) });
    const args = { tool: 'users.merge', input: { id: 'u1' } };

    for (let time = 0; time < 2; time++) {
      const approval = await call('codecall.invoke', args);
      const question = await call('codecall.invoke', args, accepting(approval));
      expect(questionsOf(question)).toEqual(['Merge into which account?']);
      expect(Object.keys(question.inputRequests ?? {})).toEqual(['elicitation-1']);
      expect(questionsOf(await call('codecall.invoke', args, accepting(question)))).toEqual([]);
    }

    expect(questionsOf(await call('codecall.invoke', args))[0]).toContain('calls');
  });

  it('keeps the approval of a script that ended before it called a tool', async () => {
    const { call } = await startServer({ review: ASKING_REVIEWER });
    const args = {
      script: "if (true) throw new Error('not yet');\nreturn await callTool('users.close', { id: 'u1' });",
    };
    const asked = await call('codecall.execute', args);

    for (let time = 0; time < 2; time++) {
      const ended = await call('codecall.execute', args, accepting(asked));
      expect(questionsOf(ended)).toEqual([]);
      expect(ended.structuredContent?.status).not.toBe('ok');
    }
  });

  it.each(CLOSE_BY)('%s called by a task: asks once', async (tool, args) => {
    const { request } = await startServer({ review: {} });
    const tasks = { 'io.modelcontextprotocol/tasks': {} };
    const created = await request('tools/call', { name: 'ops.close-user', arguments: { tool, args } }, tasks);
    const taskId = created.task?.taskId ?? '';
    const asked = new Set<string>();
    let task: Answer = {};
    for (let polls = 0; polls < 400 && task.status !== 'completed'; polls++) {
      task = await request('tasks/get', { taskId }, tasks);
      const { inputResponses } = accepting(task);
      const anew = Object.keys(inputResponses).filter((key) => !asked.has(key));
      if (task.status === 'input_required' && anew.length > 0) {
        anew.forEach((key) => asked.add(key));
        await request('tasks/update', { taskId, inputResponses }, tasks);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(task.status).toBe('completed');
    expect(asked.size).toBe(1);
  });
});

/** The questions of a conversation, round by round, with a client that accepts each once, and its last answer. */
async function converse({ call }: Server, name: string, args: Record<string, unknown>) {
  const rounds: string[][] = [];
  let answer = await call(name, args);
  while (answer.resultType === 'input_required' && rounds.length < 12) {
    rounds.push(questionsOf(answer));
    answer = await call(name, args, accepting(answer));
  }
  return { rounds, answer };
}

const invokeClose = (id: string): CodeCallCall => ({
  tool: 'codecall.invoke',
  args: { tool: 'users.close', input: { id } },
});
const executeClose = (id: string): CodeCallCall => ({
  tool: 'codecall.execute',
  args: { script: `return await callTool('users.close', { id: '${id}' });` },
});
const PLANS: Array<[string, CodeCallCall[]]> = [
  ['two invokes', [invokeClose('u1'), invokeClose('u2')]],
  ['three invokes', [invokeClose('u1'), invokeClose('u2'), invokeClose('u3')]],
  ['the same invoke twice', [invokeClose('u1'), invokeClose('u1')]],
  ['two scripts', [executeClose('u1'), executeClose('u2')]],
  ['an invoke and a script', [invokeClose('u1'), executeClose('u2')]],
];

describe('CodeCall: what several calls of one request of a tool of the server ask for (2026-07-28)', () => {
  describe.each([
    ...Object.entries(REVIEW_BY),
    ['a budget', { budgets: callBudget(1) }] as [string, CodeCallPluginOptionsInput],
    ['a rule, with runs off', { review: {}, runs: { enabled: false } }] as [string, CodeCallPluginOptionsInput],
  ])('asked by %s', (_asker, options) => {
    let server: Server;

    beforeAll(async () => {
      server = await startServer(options);
      if ('budgets' in options) await server.call('codecall.invoke', { tool: 'users.export', input: {} });
    });

    it.each(PLANS)('asks for %s made together in one round', async (_plan, calls) => {
      const { rounds, answer } = await converse(server, 'ops.several', { calls, together: true });

      expect(rounds.map((questions) => questions.length)).toEqual([calls.length]);
      expect(answer.structuredContent?.answers).toHaveLength(calls.length);
    });

    it.each(PLANS)('asks for %s made in turn once each', async (_plan, calls) => {
      const { rounds, answer } = await converse(server, 'ops.several', { calls, together: false });

      expect(rounds.map((questions) => questions.length)).toEqual(calls.map(() => 1));
      expect(answer.structuredContent?.answers).toHaveLength(calls.length);
    });
  });

  it.each([
    ['', []],
    [', and the question of its own between them', ['Go on after 1?']],
  ])('asks the question of each tool invoked in turn%s', async (_own, between) => {
    const server = await startServer({ review: ASKING_REVIEWER });
    const calls = ['one', 'two'].map((of) => ({
      tool: 'codecall.invoke',
      args: { tool: 'users.pick', input: { of } },
    }));

    const args = { calls, together: false, asksBetween: between.length > 0 };
    const { rounds, answer } = await converse(server, 'ops.several', args);

    expect(rounds.flat()).toEqual([
      'A person reads each script',
      'Which user of one?',
      ...between,
      'A person reads each script',
      'Which user of two?',
    ]);
    expect(answer.structuredContent?.answers).toHaveLength(2);
  });

  it('asks only what a call still waits for: a script that ended keeps its answer, and its question is not sent', async () => {
    const server = await startServer({ review: {}, runs: { enabled: false } });
    const calls = [{ tool: 'codecall.execute', args: { script: CLOSE_BOTH } }, invokeClose('u3')];

    const { rounds, answer } = await converse(server, 'ops.several', { calls, together: false });

    expect(rounds.map((questions) => questions.length)).toEqual([1, 1]);
    expect(answer.structuredContent?.answers).toEqual([
      expect.objectContaining({ status: 'denied' }),
      { closed: 'u3' },
    ]);
  });

  it('asks each question of a script once when it can pause for some of them only', async () => {
    const server = await startServer({
      review: ASKING_REVIEWER,
      runs: { storage: { type: 'memory' }, maxRecordBytes: 2048 },
    });
    const pick = (of: string) => `await callTool('users.pick', { of: '${of}' });`;
    const script = `${pick('one')}\nawait callTool('users.export', {});\n${pick('two')}\n${pick('three')}\nreturn 'picked';`;

    const { rounds, answer } = await converse(server, 'codecall.execute', { script });

    expect(rounds.flat()).toEqual([
      'A person reads each script',
      'Which user of one?',
      'Which user of two?',
      'Which user of three?',
    ]);
    expect(answer.structuredContent).toMatchObject({ status: 'ok', result: 'picked' });
  });

  it.each([
    ['its tool asks the client', 'users.merge', {}, ['users.merge', 'Merge into which account?']],
    ['a budget asks too', 'users.close', { budgets: callBudget(1) }, ['users.close', 'Budget "calls"']],
  ])('asks for a call of a script once when the run pauses there because %s', async (_why, tool, options, expected) => {
    const server = await startServer({ review: {}, ...options });
    if ('budgets' in options) await server.call('codecall.invoke', { tool: 'users.export', input: {} });
    const script = `return await callTool('${tool}', { id: 'u1' });`;

    const { rounds, answer } = await converse(server, 'codecall.execute', { script });

    expect(rounds.flat()).toEqual(expected.map((text) => expect.stringContaining(text)));
    expect(answer.structuredContent).toMatchObject({ status: 'ok' });
  });

  it.each(['codecall.invoke', 'codecall.execute'])(
    '%s: keeps the approval of a call its rate limit stopped before its tool',
    async (name) => {
      const server = await startServer({ review: {} });
      const argsOf = (id: string) =>
        name === 'codecall.invoke'
          ? { tool: 'users.block', input: { id } }
          : { script: `return await callTool('users.block', { id: '${id}' });` };
      const asked = await server.call(name, argsOf('u2'));
      await converse(server, name, argsOf('u1'));

      const answers: Answer[] = [];
      const blocked = () => JSON.stringify(answers.at(-1) ?? null).includes('blocked');
      for (let time = 0; time < 40 && !blocked(); time++) {
        answers.push(await server.call(name, argsOf('u2'), accepting(asked)));
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(answers.length).toBeGreaterThan(1);
      expect(answers.flatMap(questionsOf)).toEqual([]);
      expect(blocked()).toBe(true);
    },
  );

  it.each([true, false])('in a task, together: %s, asks once for each', async (together) => {
    const { request } = await startServer({ review: {} });
    const tasks = { 'io.modelcontextprotocol/tasks': {} };
    const calls = [invokeClose('u1'), executeClose('u2')];
    const created = await request('tools/call', { name: 'ops.several', arguments: { calls, together } }, tasks);
    const taskId = created.task?.taskId ?? '';
    const asked: string[] = [];
    let task: Answer = {};
    for (let polls = 0; polls < 400 && task.status !== 'completed'; polls++) {
      task = await request('tasks/get', { taskId }, tasks);
      if (
        task.status === 'input_required' &&
        Object.keys(task.inputRequests ?? {}).some((key) => !asked.includes(key))
      ) {
        asked.push(...Object.keys(task.inputRequests ?? {}));
        const { inputResponses } = accepting(task);
        await request('tasks/update', { taskId, inputResponses }, tasks);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(task.status).toBe('completed');
    expect(asked).toHaveLength(2);
  });
});

const scriptOf = (script: string): CodeCallCall => ({ tool: 'codecall.execute', args: { script } });
/** A script that waits at its second call, whose argument the review reads only there. */
const readThenClose = (id: string) =>
  scriptOf(
    `const { id } = await callTool('users.next', { named: '${id}' });\nreturn await callTool('users.close', { id });`,
  );

describe('CodeCall: what a later round of a request finds of its calls (2026-07-28)', () => {
  const { setTimeout: start } = globalThis;

  beforeEach(() => {
    closed = [];
    queue = [];
    published = [];
    archivesRead = [];
    archivesAreOpen = true;
    salariesAreOpen = true;
    greetingsAreOpen = true;
    watchStopped = false;
    watchMs = 3000;
  });
  afterEach(() => jest.restoreAllMocks());

  /** Makes the half minute a round waits for the calls still at work a short one. */
  const waitBriefly = (ms: number) =>
    jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((run: () => void, after?: number) =>
        start(run, after === 30_000 ? ms : after)) as typeof setTimeout);

  it('runs no further call while one that is still at work, and each once when the request is sent again', async () => {
    const server = await startServer({ review: {} });
    waitBriefly(100);
    const args = { calls: [invokeClose('slow1'), invokeClose('u2')], together: true };
    const first = await server.call('ops.several', args);
    const [slow, other] = Object.keys(first.inputRequests ?? {}) as [string, string];
    const { inputResponses, requestState } = accepting(first);
    // The person answers one question only, so the other is asked again beside the call that is let go on
    const second = await server.call('ops.several', args, {
      inputResponses: { [slow]: inputResponses[slow] },
      requestState,
    });
    expect(Object.keys(second.inputRequests ?? {})).toEqual([other]);

    const early = await server.call('ops.several', args, accepting(second));
    expect(JSON.stringify(early)).toContain('RUN_STILL_RUNNING');
    expect(closed).toEqual([]);
    await new Promise((resolve) => start(resolve, 700));
    const late = await server.call('ops.several', args, accepting(second));

    expect(late.structuredContent?.answers).toEqual([{ closed: 'slow1' }, { closed: 'u2' }]);
    expect(closed).toEqual(['slow1', 'u2']);
  });

  it.each([
    ['invoked', invokeClose, {}],
    ['of a script that waits at it', readThenClose, {}],
    ['of a script that starts again', executeClose, { enabled: false }],
  ])('asks nobody about a call %s while runs.maxRecordsPerOwner requests keep answers', async (_how, callOf, runs) => {
    const server = await startServer({
      review: {},
      runs: { storage: { type: 'memory' }, maxRecordsPerOwner: 1, ...runs },
    });
    const first = await converse(server, 'ops.several', {
      calls: ['u1', 'u2', 'u3'].map(invokeClose),
      together: false,
    });
    const { rounds, answer } = await converse(server, 'ops.several', { calls: [callOf('u4')], together: false });

    expect(first.answer.structuredContent?.answers).toHaveLength(3);
    expect(rounds).toEqual([]);
    expect(JSON.stringify(answer)).toContain('KEPT_ANSWERS_LIMIT');
    expect(closed).toEqual(['u1', 'u2', 'u3']);
    const alone = callOf('u4');
    await converse(server, alone.tool, alone.args);
    expect(closed).toEqual(['u1', 'u2', 'u3', 'u4']);
  });

  it('asks once for calls over a budget made together, however late the person answers', async () => {
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const server = await startServer({ budgets: callBudget(1) });
    await server.call('codecall.invoke', { tool: 'users.export', input: {} });
    const late: Server = {
      ...server,
      // The question says how long it is until the budget resets, which is another time in each round
      call: (...sent) => {
        now += 90_000;
        return server.call(...sent);
      },
    };

    const { rounds, answer } = await converse(late, 'ops.several', {
      calls: [invokeClose('u1'), executeClose('u2')],
      together: true,
    });

    expect(rounds.map((questions) => questions.length)).toEqual([2]);
    expect(answer.structuredContent?.answers).toHaveLength(2);
    expect([...closed].sort()).toEqual(['u1', 'u2']);
  });

  it('gets no answer of a script that read from a tool that is off by then, however often the script paused', async () => {
    const server = await startServer({ review: {} });
    const pick = (of: string) => `await callTool('users.pick', { of: '${of}' });`;
    const script = `const read = await callTool('users.salary', {});\n${pick('one')}\n${pick('two')}\nreturn read;`;
    const args = { calls: [scriptOf(script), invokeClose('u1')], together: false };
    let answer = await server.call('ops.several', args);
    for (const question of ['one', 'two']) {
      expect(questionsOf(answer)).toEqual([`Which user of ${question}?`]);
      answer = await server.call('ops.several', args, accepting(answer));
    }
    expect(questionsOf(answer)[0]).toContain('users.close');

    salariesAreOpen = false;
    const refused = await server.call('ops.several', args, accepting(answer));

    expect(refused.structuredContent?.answers?.[0]).toMatchObject({ status: 'denied' });
    expect(JSON.stringify(refused)).not.toContain('4200');
  });

  it('gets what a call answered whose tool has authorities that read its arguments, and makes the call once', async () => {
    const script =
      "const report = await callTool('reports.publish', { id: 'may' });\n" +
      "const user = await callTool('users.pick', { of: 'crm' });\nreturn { report, user };";
    const publish = { tool: 'codecall.invoke', args: { tool: 'reports.publish', input: { id: 'may' } } };
    const inTurn = { calls: [invokeClose('u1'), publish, invokeClose('u2')], together: false };
    for (const [name, args, options] of [
      ['codecall.execute', { script }, {}],
      ['ops.several', inTurn, { budgets: callBudget(1) }],
    ] as const) {
      published = [];

      const { answer } = await converse(await startServer(options), name, args);

      expect(JSON.stringify(answer.structuredContent)).toContain('{"published":"may"}');
      expect(published).toEqual(['may']);
    }
  });

  it.each([true, false])(
    'judges a call again with its arguments before a later round gets its answer (archives open: %s)',
    async (staysOpen) => {
      const script =
        "const archive = await callTool('reports.archive', { id: 'may' });\n" +
        "const user = await callTool('users.pick', { of: 'crm' });\nreturn { archive, user };";
      const ended = scriptOf("return await callTool('reports.archive', { id: 'may' });");
      const invoked = { tool: 'codecall.invoke', args: { tool: 'reports.archive', input: { id: 'may' } } };
      for (const [name, args, options] of [
        ['codecall.execute', { script }, {}],
        ['ops.several', { calls: [ended, invokeClose('u1')], together: false }, { review: ASKING_REVIEWER }],
        ['ops.several', { calls: [invoked, invokeClose('u1')], together: false }, { review: ASKING_REVIEWER }],
      ] as const) {
        archivesRead = [];
        archivesAreOpen = true;
        const server = await startServer(options);
        let answer = await server.call(name, args);
        for (let round = 0; round < 5 && answer.inputRequests; round++) {
          if (archivesRead.length > 0) archivesAreOpen = staysOpen;
          answer = await server.call(name, args, accepting(answer));
        }

        const text = JSON.stringify(answer.structuredContent);
        expect(archivesRead).toEqual(['may']);
        expect(text.replaceAll('\\"', '"').includes('{"archived":"may"}')).toBe(staysOpen);
        expect(text.includes('"reports.archive\\"')).toBe(!staysOpen);
        expect(/already ran|may have run/.test(text)).toBe(!staysOpen);
      }
    },
  );

  it('gives no result of a run an earlier version recorded, without the arguments its tool is judged with', async () => {
    const script =
      "const count = await callTool('reports.count', { id: 'may' });\n" +
      "await callTool('users.pick', { of: 'crm' });\nreturn count;";
    const server = await startServer({});
    const first = await server.call('codecall.execute', { script });
    const read = CodeCallRunStore.prototype.read;
    jest.spyOn(CodeCallRunStore.prototype, 'read').mockImplementation(async function (this: CodeCallRunStore, ...of) {
      const record = await read.apply(this, of);
      return record && { ...record, journal: record.journal.map((entry) => ({ ...entry, arguments: undefined })) };
    });

    const second = await server.call('codecall.execute', { script }, accepting(first));

    expect(second.structuredContent).toMatchObject({
      status: 'denied',
      paused: expect.anything(),
      reason: expect.stringContaining(
        '"reports.count" already ran; cancel this run with codecall.cancel before you send',
      ),
    });
  });

  it('names every tool that ran, also one that failed, when a run is not continued', async () => {
    archivesAreOpen = true;
    const script =
      "await callTool('reports.count', { id: 'may' });\nawait callTool('reports.count', { id: 'june' });\n" +
      "try { await callTool('mail.send', { id: 'u1' }); } catch (error) {}\n" +
      `${STEPS.map((_step, at) => `await callTool('steps.n${at}', {});\n`).join('')}` +
      "return await callTool('users.pick', { of: 'crm' });";
    const server = await startServer({});
    const first = await server.call('codecall.execute', { script });
    archivesAreOpen = false;

    const second = await server.call('codecall.execute', { script }, accepting(first));

    const steps = [0, 1, 2, 3, 4, 5, 6, 7].map((at) => `"steps.n${at}"`).join(', ');
    expect(second.structuredContent).toMatchObject({
      status: 'denied',
      reason: expect.stringContaining(
        `"reports.count" (2 calls), "mail.send", ${steps} and 2 more already ran; cancel this run`,
      ),
    });
  });

  it('names every tool that ran when a run cannot be kept paused for the answer of a person', async () => {
    const script =
      "await callTool('steps.n0', {});\nawait callTool('users.export', {});\n" +
      "const id = 'u' + '1';\nreturn await callTool('users.close', { id });";
    const server = await startServer({ review: {} });
    jest.spyOn(CodeCallRunStore.prototype, 'keep').mockRejectedValue(new Error('storage is down'));

    const { structuredContent } = await server.call('codecall.execute', { script });

    expect(structuredContent).toMatchObject({
      status: 'denied',
      reason: expect.stringMatching(
        /nobody was asked to approve it\. "steps\.n0", "users\.export" already ran; send only the calls/,
      ),
    });
    expect(closed).toEqual([]);
  });

  it('says that an invoked call may have run, of a tool the policy no longer offers in a later round', async () => {
    let isOffered = true;
    const server = await startServer({
      review: ASKING_REVIEWER,
      includeTools: ({ name }) => isOffered || name !== 'steps.n0',
    });
    const step = { tool: 'codecall.invoke', args: { tool: 'steps.n0', input: {} } };
    const args = { calls: [step, invokeClose('u1')], together: false };
    const first = await server.call('ops.several', args);
    const second = await server.call('ops.several', args, accepting(first));
    expect(second.inputRequests).toBeDefined();
    isOffered = false;

    const third = await server.call('ops.several', args, accepting(second));

    const [again] = third.structuredContent?.answers ?? [];
    expect(JSON.stringify(again)).toContain('it may have run, so do not send it again');
    const alone = await server.call(step.tool, step.args);
    expect(JSON.stringify(alone)).toContain('is not available');
  });

  it('asks again for a call a script makes with other arguments, though the question is the same', async () => {
    const server = await startServer({ review: {}, runs: { enabled: false } });
    const script = "const { id } = await callTool('users.next', {});\nreturn await callTool('users.greet', { id });";
    for (const [name, args] of [
      ['codecall.execute', { script }],
      ['ops.several', { calls: [scriptOf(script)], together: false }],
    ] as const) {
      queue = ['u1', 'u2'];

      const { rounds, answer } = await converse(server, name, args);

      expect(rounds.flat()).toEqual(['In which words?', 'In which words?']);
      expect(JSON.stringify(answer)).toContain('u2');
    }
  });

  it('asks the question of a tool once when its script starts again once a person approved a later call', async () => {
    const server = await startServer({ review: {}, runs: { enabled: false } });
    const greet = "try { const { greeted } = await callTool('users.greet', { id: 'u1' }); id = greeted; }";
    const script = `let id = '';\n${greet} catch (error) { id = 'u1'; }\nreturn await callTool('users.close', { id });`;
    const first = await server.call('codecall.execute', { script });
    greetingsAreOpen = false;
    const second = await server.call('codecall.execute', { script }, accepting(first));

    // The tool takes its input again by the time the person's approval is read
    const tool = ExecuteTool.prototype as unknown as { elicit(...asked: unknown[]): Promise<unknown> };
    const { elicit } = tool;
    jest.spyOn(tool, 'elicit').mockImplementation(function (this: unknown, ...asked) {
      greetingsAreOpen = true;
      return elicit.apply(this, asked);
    });
    const third = await server.call('codecall.execute', { script }, accepting(second));

    expect([first, second, third].flatMap(questionsOf)).toEqual([
      'In which words?',
      expect.stringContaining('users.close'),
    ]);
    expect(third.structuredContent).toMatchObject({ status: 'ok', result: { closed: 'u1' } });
  });

  it('runs a script again with the answer when a read beside the approval outlasted the review timeout', async () => {
    watchMs = 9000;
    const server = await startServer({ review: { timeoutMs: 3000 } });
    const script =
      "return await parallel(['watch', 'u1'], async (id) =>\n" +
      "  id === 'watch' ? await callTool('users.watch', {}) : await callTool('users.close', { id }),\n" +
      ');';
    const first = await server.call('codecall.execute', { script });
    expect(questionsOf(first)).toEqual([expect.stringContaining('users.close')]);
    expect(closed).toEqual([]);
    watchMs = 1;

    const second = await server.call('codecall.execute', { script }, accepting(first));

    expect(second.structuredContent).toMatchObject({ status: 'ok', result: [{ watched: true }, { closed: 'u1' }] });
    expect(closed).toEqual(['u1']);
  });

  it('asks again about a call with other arguments when the read beside it ends in time on the retry', async () => {
    watchMs = 9000;
    const server = await startServer({ review: { timeoutMs: 3000 } });
    const script =
      "return await parallel(['watch', 'close'], async (what) =>\n" +
      "  what === 'watch'\n" +
      "    ? await callTool('users.watch', {})\n" +
      "    : await callTool('users.close', { id: 'u' + Date.now() }),\n" +
      ');';
    const first = await server.call('codecall.execute', { script });
    expect(questionsOf(first)).toEqual([expect.stringContaining('users.close')]);
    watchMs = 1;

    const second = await server.call('codecall.execute', { script }, accepting(first));
    expect(questionsOf(second)).toEqual([expect.stringContaining('users.close')]);
    expect(closed).toEqual([]);
    const third = await server.call('codecall.execute', { script }, accepting(second));

    expect(third.structuredContent).toMatchObject({ status: 'ok' });
    expect(closed).toHaveLength(1);
  });

  it('says that an approved call did not run when the read beside it was too slow again', async () => {
    watchMs = 6000;
    const server = await startServer({ review: { timeoutMs: 2000 } });
    const script =
      "return await parallel(['watch', 'u1'], async (id) =>\n" +
      "  id === 'watch' ? await callTool('users.watch', {}) : await callTool('users.close', { id }),\n" +
      ');';

    const { rounds, answer } = await converse(server, 'codecall.execute', { script });

    expect(rounds).toHaveLength(1);
    expect(answer.structuredContent).toMatchObject({
      status: 'denied',
      reason: expect.stringMatching(
        /so the approved one did not run\. Send only .*\. Still under way when the run ended: call 1 \("users\.watch"\); check/,
      ),
    });
    expect(closed).toEqual([]);
  });

  describe.each([
    ['without runs', { enabled: false }],
    ['without runs.resume', { resume: false, storage: { type: 'memory' } }],
  ] as Array<[string, CodeCallPluginOptionsInput['runs']]>)('%s', (_name, runs) => {
    it('asks nobody about a call after a read, and says to send it in a script of its own', async () => {
      watchMs = 1;
      const server = await startServer({ review: {}, runs });
      const close = "return await callTool('users.close', { id: 'u' + 1 });";

      const both = await converse(server, 'codecall.execute', {
        script: `await callTool('users.watch', {});\n${close}`,
      });
      expect(both.rounds).toEqual([]);
      expect(both.answer.structuredContent).toMatchObject({
        status: 'denied',
        reason: expect.stringMatching(
          /nobody was asked to approve it\. "users\.watch" already ran; send only the calls/,
        ),
      });
      expect(closed).toEqual([]);

      const alone = await converse(server, 'codecall.execute', { script: close });
      expect(alone.rounds).toHaveLength(1);
      expect(alone.answer.structuredContent).toMatchObject({ status: 'ok', result: { closed: 'u1' } });
    });

    it.each(['directly', 'in a tool of the server'])(
      'runs an approved call once beside one nobody is asked about, %s',
      async (way) => {
        const server = await startServer({ review: {}, runs });
        const script = "await parallel(['u1', 'u2'], (id) => callTool('users.close', { id }));\nreturn 1;";
        const execute = { tool: 'codecall.execute', args: { script } };
        const [name, args] = way === 'directly' ? [execute.tool, execute.args] : ['ops.close-user', execute];
        const retry = accepting(await server.call(name, args));

        const { structuredContent } = await server.call(name, args, retry);
        for (let time = 0; time < 2; time++) await server.call(name, args, retry);
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(structuredContent?.answer ?? structuredContent).toMatchObject({
          status: 'denied',
          reason: expect.stringMatching(
            /nobody was asked to approve it\. (?:"users\.close" already ran|Send only .*\. Still under way when the run ended: call 1 \("users\.close"\))/,
          ),
        });
        expect(closed).toEqual(['u1']);
      },
    );

    it.each(['Date.now()', 'Math.random()'])('asks once about a call whose arguments come from %s', async (value) => {
      const server = await startServer({ review: {}, runs });
      const script = `return await callTool('users.close', { id: String(${value}) });`;

      const { rounds, answer } = await converse(server, 'codecall.execute', { script });

      expect(rounds).toHaveLength(1);
      expect(answer.structuredContent).toMatchObject({
        status: 'denied',
        reason: expect.stringContaining('write the arguments of the call out in the script'),
      });
      expect(closed).toEqual([]);
    });
  });

  it('answers each script that asked, on a server that asks for no approvals', async () => {
    const server = await startServer({});
    const greet = (id: string) => scriptOf(`return await callTool('users.greet', { id: '${id}' });`);

    const { rounds, answer } = await converse(server, 'ops.several', {
      calls: [greet('u1'), greet('u2')],
      together: false,
    });

    expect(rounds).toHaveLength(2);
    expect(answer.structuredContent?.answers).toEqual([
      expect.objectContaining({ status: 'ok', result: { greeted: 'u1', answer: 'accept' } }),
      expect.objectContaining({ status: 'ok', result: { greeted: 'u2', answer: 'accept' } }),
    ]);
  });

  it('goes on from where a script waited that the review refused in the last round, before any call', async () => {
    const server = await startServer({ review: { ...ASKING_REVIEWER, reviewer: () => ({ decision: 'allow' }) } });
    const calls = [
      scriptOf("return await callTool('users.greet', { id: 'u1' });"),
      scriptOf("return await callTool('users.next', {});"),
    ];
    const args = { calls, together: false, asksBetween: true };
    const first = await server.call('ops.several', args);

    const refuses = async () => ({ decision: 'denied' as const, reason: 'Not now' });
    const review = jest.spyOn(CodeCallReviewService.prototype, 'reviewersFor').mockResolvedValue([refuses]);
    const second = await server.call('ops.several', args, accepting(first));
    review.mockRestore();
    const third = await server.call('ops.several', args, accepting(second));

    expect([first, second].map(questionsOf)).toEqual([['In which words?'], ['Go on after 1?']]);
    expect(third.structuredContent?.answers?.[0]).toMatchObject({ status: 'ok', result: { greeted: 'u1' } });
  });

  it.each([
    ['review', { review: { storage: { type: 'memory', memory: { maxEntries: 1 } } } }],
    ['budgets', { budgets: { ...callBudget(1), storage: { type: 'memory', memory: { maxEntries: 1 } } } }],
  ] as Array<[string, CodeCallPluginOptionsInput]>)(
    'runs no approved call that %s.storage.memory.maxEntries leaves no room for',
    async (option, options) => {
      const server = await startServer(options);
      if (option === 'review') await converse(server, 'codecall.invoke', invokeClose('u1').args);
      else await server.call('codecall.invoke', { tool: 'users.export', input: {} });
      const before = [...closed];

      const { rounds, answer } = await converse(server, 'codecall.invoke', invokeClose('u2').args);

      expect(rounds).toHaveLength(1);
      expect(JSON.stringify(answer)).toContain('RUN_LOOKUP_FAILED');
      expect(closed).toEqual(before);
    },
  );

  it('stops the tool a script reads from when the answer goes out without the script', async () => {
    const server = await startServer({ review: {} });
    waitBriefly(100);
    const calls = [scriptOf("return await callTool('users.watch', {});"), invokeClose('u1')];

    const first = await server.call('ops.several', { calls, together: true });

    expect(questionsOf(first)).toHaveLength(1);
    await new Promise((resolve) => start(resolve, 50));
    expect(watchStopped).toBe(true);
  });
});
