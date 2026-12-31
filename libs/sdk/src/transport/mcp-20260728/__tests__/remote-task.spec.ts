/** What the 2026-07-28 client does with a task: a peer written by hand answers, and records what it was sent. */
import {
  McpStatelessClient,
  TASKS_CLIENT_CAPABILITY,
  type McpStatelessClientOptions,
} from '../client/mcp-stateless.client';
import {
  RemoteTaskCancelledError,
  RemoteTaskFailedError,
  RemoteTaskProtocolError,
  RemoteTaskWaitError,
} from '../client/task-client';

type Json = Record<string, unknown>;
interface Sent {
  method: string;
  name: string | null;
  params: Json;
  at: number;
}
type Answer = Json | Error | { status: number; retryAfter?: string } | { error: Json };

const TIMES = { createdAt: '2026-12-30T00:00:00Z', lastUpdatedAt: '2026-12-30T00:00:00Z' };
const HANDLE = {
  resultType: 'task',
  taskId: 'report-17',
  status: 'working',
  ...TIMES,
  ttlMs: 60_000,
  pollIntervalMs: 250,
};
const WORKING = { ...HANDLE, resultType: 'complete' };
const RESULT = { content: [{ type: 'text', text: 'the report' }] };
const COMPLETED = { ...WORKING, status: 'completed', result: RESULT };
const REFERENCE = { v: 1, taskId: 'report-17', server: 'http://peer.test' };
const question = (message: string) => ({
  method: 'elicitation/create',
  params: { mode: 'form', message, requestedSchema: { type: 'object', properties: {} } },
});
const asking = (inputRequests: Json) => ({ ...WORKING, status: 'input_required', inputRequests });

function peer(answer: (sent: Sent, nth: number) => Answer) {
  const sent: Sent[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body)) as Json & { method: string; params: Json };
    const entry = { method, name: new Headers(init?.headers).get('mcp-name'), params, at: Date.now() };
    sent.push(entry);
    const answered = answer(entry, sent.filter((one) => one.method === method).length);
    if (answered instanceof Error) throw answered;
    if (typeof answered['status'] === 'number') {
      const headers = answered['retryAfter'] ? { 'retry-after': String(answered['retryAfter']) } : undefined;
      return new Response('later', { status: answered['status'], headers });
    }
    const body = 'error' in answered && !('taskId' in answered) ? answered : { result: answered };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, ...body }), {
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const client = (options: Partial<McpStatelessClientOptions> = {}) =>
    new McpStatelessClient({
      url: 'http://peer.test/mcp?key=k',
      fetchImpl,
      capabilities: TASKS_CLIENT_CAPABILITY,
      ...options,
    });
  const methods = () => sent.map(({ method }) => method);
  return { sent, client, methods };
}

/** A peer whose tool starts a task, which then tells `states` one after the other, the last one for good. */
const taskPeer = (...states: Answer[]) =>
  peer(({ method }, nth) => {
    if (method === 'tools/call') return HANDLE;
    if (method === 'tasks/get') return states[Math.min(nth, states.length) - 1] as Answer;
    return { resultType: 'complete' };
  });

/** Runs `call` to its end on the fake clock, for at most `ms`. */
async function settled<T>(call: Promise<T>, ms = 120_000): Promise<T | Error> {
  let outcome: T | Error | undefined;
  void call.then(
    (value) => (outcome = value),
    (error: Error) => (outcome = error),
  );
  for (let passed = 0; passed < ms && outcome === undefined; passed += 50) await jest.advanceTimersByTimeAsync(50);
  if (outcome === undefined) throw new Error(`Not settled within ${ms} ms`);
  return outcome;
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('the handle of a task', () => {
  it('repeats the id of the task as Mcp-Name on every request about it', async () => {
    const { client, sent } = taskPeer(asking({ ok: question('Agree?') }), COMPLETED);
    const answering = client({ handlers: { onElicit: () => ({ action: 'accept', content: {} }) } });

    expect(await settled(answering.callTool('report'))).toEqual(RESULT);
    await answering.cancelTask('report-17');

    expect(sent.map(({ method, name }) => [method, name])).toEqual([
      ['tools/call', 'report'],
      ['tasks/get', 'report-17'],
      ['tasks/update', 'report-17'],
      ['tasks/get', 'report-17'],
      ['tasks/cancel', 'report-17'],
    ]);
  });

  it.each([
    ['without an id', { taskId: undefined }],
    ['with an empty id', { taskId: '' }],
    ['in a status that no task has', { status: 'paused' }],
    ['with text as its time to live', { ttlMs: '60' }],
    ['with a fraction as its poll interval', { pollIntervalMs: 0.5 }],
    ['made at no date', { createdAt: 'yesterday' }],
    ['with another id in the nested form', { task: { ...WORKING, taskId: 'other' } }],
  ])('is refused %s, before any poll', async (_name, handle) => {
    const { client, methods } = peer(() => ({ ...HANDLE, ...handle }));

    expect(await settled(client().callTool('report'))).toBeInstanceOf(RemoteTaskProtocolError);
    expect(methods()).toEqual(['tools/call']);
  });

  it.each<[string, Partial<McpStatelessClientOptions>, (client: McpStatelessClient) => Promise<unknown>]>([
    ['the extension is not declared', { capabilities: {} }, (client) => client.callTool('report')],
    ['a resource was asked for', {}, (client) => client.readResource('file:///a')],
  ])('is refused when %s', async (_name, options, call) => {
    const { client, sent } = peer(() => HANDLE);

    expect(await settled(call(client(options)))).toBeInstanceOf(RemoteTaskProtocolError);
    expect(sent).toHaveLength(1);
  });

  it('may tell of a task that ended: its result is asked for at once', async () => {
    const { client, methods } = peer(({ method }) =>
      method === 'tools/call' ? { ...HANDLE, status: 'completed' } : COMPLETED,
    );

    expect(await settled(client().callTool('report'), 50)).toEqual(RESULT);
    expect(methods()).toEqual(['tools/call', 'tasks/get']);
  });
});

it('refuses a result of a kind that this client did not ask for', async () => {
  const { client } = peer(() => ({ resultType: 'upload_required', uploads: [], requestState: 'x' }));

  expect(await settled(client().callTool('report'))).toBeInstanceOf(RemoteTaskProtocolError);
  const files = { extensions: { 'io.modelcontextprotocol/files': { upload: {} } } };
  expect(await settled(client({ capabilities: files }).callTool('report'))).toMatchObject({
    resultType: 'upload_required',
  });
});

describe('the wait for a task', () => {
  it('keeps to the poll interval and the time to live that the server stated last', async () => {
    const { client, methods } = taskPeer({ ...WORKING, pollIntervalMs: 10_000, ttlMs: 100_000 });
    const call = settled(client().callTool('report'));
    const polls = () => methods().filter((method) => method === 'tasks/get').length;

    await jest.advanceTimersByTimeAsync(9_000);
    expect(polls()).toBe(1);
    await jest.advanceTimersByTimeAsync(70_000);
    expect(polls()).toBe(8);
    expect(await call).toMatchObject({ message: 'Task report-17 did not settle within 100000ms' });
  });

  it('counts the time to live from the creation of the task, whatever clock its server has', async () => {
    const { client } = peer(({ method }) => ({
      ...(method === 'tools/call' ? HANDLE : WORKING),
      createdAt: '2001-01-01T00:00:00Z',
      lastUpdatedAt: '2001-01-01T00:00:50Z',
    }));

    const outcome = await settled(client().callTool('report'));
    expect(outcome).toMatchObject({ message: 'Task report-17 did not settle within 10000ms' });
  });

  it('returns a tool error as the result it is', async () => {
    const failed = { ...RESULT, isError: true, _meta: { 'acme.example/id': 7 } };
    expect(
      await settled(
        taskPeer({ ...WORKING, status: 'completed', result: failed })
          .client()
          .callTool('x'),
      ),
    ).toEqual(failed);
  });

  it('tells a failed task with its code and data, and a cancelled one, apart', async () => {
    const error = { code: -32021, message: 'no', data: { requiredCapabilities: {} } };
    const failed = await settled(
      taskPeer({ ...WORKING, status: 'failed', error })
        .client()
        .callTool('report'),
    );
    expect(failed).toBeInstanceOf(RemoteTaskFailedError);
    expect(failed).toMatchObject({ ...error, task: REFERENCE });

    const cancelled = await settled(
      taskPeer({ ...WORKING, status: 'cancelled' })
        .client()
        .callTool('report'),
    );
    expect(cancelled).toBeInstanceOf(RemoteTaskCancelledError);
  });

  it.each([
    ['ends without a result', { ...WORKING, status: 'completed' }],
    ['is told as another task', { ...COMPLETED, taskId: 'other' }],
    ['is told as another kind of result', { ...COMPLETED, resultType: 'input_required' }],
  ])('makes up no result when the task %s', async (_name, state) => {
    const { client, methods } = taskPeer(state);

    expect(await settled(client().callTool('report'))).toBeInstanceOf(RemoteTaskProtocolError);
    expect(methods()).toHaveLength(1 + 5);
  });

  it('goes on after a poll without an answer, and never calls the tool again', async () => {
    const { client, methods } = taskPeer(new TypeError('fetch failed'), { status: 503 }, { status: 429 }, COMPLETED);

    expect(await settled(client().callTool('report'))).toEqual(RESULT);
    expect(methods()).toEqual(['tools/call', 'tasks/get', 'tasks/get', 'tasks/get', 'tasks/get']);
  });

  it('waits longer after each poll without an answer, and as long as Retry-After says', async () => {
    const away = { status: 503 };
    const states: Answer[] = [away, away, away, { status: 503, retryAfter: '20' }, COMPLETED];
    const { client, sent } = taskPeer(...states);

    expect(await settled(client().callTool('report'))).toEqual(RESULT);
    const polls = sent.filter(({ method }) => method === 'tasks/get').map(({ at }) => at);
    expect(polls.slice(1).map((at, index) => at - polls[index])).toEqual([500, 1_000, 2_000, 20_000]);
  });

  it('goes on for as long as the task may take when the server is away, and for 5 minutes without such a limit', async () => {
    const back = (after: number) =>
      peer(({ method, at }) => {
        if (method === 'tools/call') return { ...HANDLE, ttlMs: null };
        return at - start < after ? new TypeError('fetch failed') : COMPLETED;
      });
    const start = Date.now();

    expect(await settled(back(200_000).client().callTool('report'), 400_000)).toEqual(RESULT);
    const silent = await settled(back(9_000_000).client().callTool('report'), 400_000);
    expect(silent).toBeInstanceOf(RemoteTaskWaitError);
    expect(Date.now() - start).toBeGreaterThan(400_000);
  });

  it('counts the silence of a server from its last answer, also from one that is not valid', async () => {
    const start = Date.now();
    let invalid = [{ ...COMPLETED, taskId: 'another' }];
    const { client } = peer(({ method, at }) => {
      if (method === 'tools/call') return { ...HANDLE, ttlMs: null };
      const minute = (at - start) / 60_000;
      if (minute > 7) return COMPLETED;
      const answer = minute > 4 ? invalid[0] : undefined;
      if (answer) invalid = [];
      return answer ?? new TypeError('fetch failed');
    });

    expect(await settled(client().callTool('report'), 600_000)).toEqual(RESULT);
  });

  it('ends with the reference of the task when the server stays away', async () => {
    const outcome = await settled(taskPeer(new TypeError('fetch failed')).client().callTool('report'));

    expect(outcome).toBeInstanceOf(RemoteTaskWaitError);
    expect(outcome).toMatchObject({ task: REFERENCE, cause: expect.objectContaining({ message: 'fetch failed' }) });
  });

  it.each([
    ['ends the poll that runs at its end', {}, 'did not settle within 1000ms'],
    ['ends the poll at the end of the task', { ttlMs: 1_000 }, 'did not settle within 1000ms'],
  ])('%s, and asks no more after it', async (_name, handle, message) => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      if (String(init?.body).includes('"tools/call"')) {
        return Response.json({ jsonrpc: '2.0', id: 1, result: { ...HANDLE, ...handle } });
      }
      signals.push(init?.signal);
      return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    }) as typeof fetch;
    const client = new McpStatelessClient({
      url: 'http://peer.test',
      fetchImpl,
      capabilities: TASKS_CLIENT_CAPABILITY,
    });
    const options = 'ttlMs' in handle ? {} : { maxWaitMs: 1_000 };

    const outcome = (await settled(client.callTool('report', {}, options), 1_100)) as Error;
    expect([outcome.message, outcome.cause]).toEqual([`Task report-17 ${message}`, undefined]);
    expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
  });

  it('asks once more shortly before its end when the server wants few polls', async () => {
    const { client, sent } = taskPeer({ ...WORKING, pollIntervalMs: 60_000 });
    const start = Date.now();
    const call = client().startTool('report');
    const started = await call;
    if (started.kind !== 'task') throw new Error('No task');
    await settled(started.task.wait({ maxWaitMs: 10_000 }));

    const polls = sent.filter(({ method }) => method === 'tasks/get').map(({ at }) => at - start);
    expect(polls).toEqual([250, 9_000]);
    expect(Date.now() - start).toBeLessThan(10_100);
  });

  it('keeps to the size limit of its call, in each answer about the task', async () => {
    const large = { ...COMPLETED, result: { content: [{ type: 'text', text: 'x'.repeat(4_096) }] } };
    const { client } = taskPeer(large);

    expect(await settled(client().callTool('report'))).toEqual(large.result);
    const limited = await settled(client().callTool('report', {}, { maxResponseBytes: 1_024 }));
    expect(limited).toMatchObject({ message: expect.stringContaining('1024') });
  });

  it('ends at once when the server does not know the task', async () => {
    const { client, methods } = taskPeer({ error: { code: -32602, message: 'Task not found' } });

    expect(await settled(client().callTool('report'))).toMatchObject({ code: -32602 });
    expect(methods()).toEqual(['tools/call', 'tasks/get']);
  });

  it('is given up by the caller without a cancellation, and taken up later without another call', async () => {
    const giveUp = new AbortController();
    const { client, methods } = taskPeer(WORKING, WORKING, COMPLETED);
    const call = client().callTool('report', {}, { signal: giveUp.signal });
    const caught = call.catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(600);
    giveUp.abort();
    const outcome = (await caught) as RemoteTaskWaitError;
    expect(outcome).toBeInstanceOf(RemoteTaskWaitError);

    const saved = JSON.parse(JSON.stringify(outcome.task)) as typeof outcome.task;
    expect(saved).toEqual(REFERENCE);
    expect(await settled(client().resumeTask(saved).wait())).toEqual(RESULT);
    expect(methods()).toEqual(['tools/call', 'tasks/get', 'tasks/get', 'tasks/get']);
  });

  it('keeps the state that is newer when two polls overlap', async () => {
    const answers: Array<(state: Json) => void> = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const { id } = JSON.parse(String(init?.body)) as { id: number };
      const result = await new Promise<Json>((resolve) => answers.push(resolve));
      return Response.json({ jsonrpc: '2.0', id, result });
    }) as typeof fetch;
    const client = new McpStatelessClient({ url: 'http://peer.test', fetchImpl });
    const task = client.resumeTask({ v: 1, taskId: 'report-17', server: 'http://peer.test' });
    const [first, second] = [task.get(), task.get()];
    await jest.advanceTimersByTimeAsync(0);
    answers[1]({ ...COMPLETED, lastUpdatedAt: '2026-12-30T00:01:00Z' });
    await second;
    answers[0](WORKING);

    expect(await first).toMatchObject({ status: 'completed' });
    expect(await settled(task.wait())).toEqual(RESULT);
    expect(answers).toHaveLength(2);
  });

  it('takes the answer to its poll although the clock of the server went back', async () => {
    const ahead = { ...WORKING, lastUpdatedAt: '2026-12-30T00:01:00Z' };

    expect(await settled(taskPeer(ahead, COMPLETED).client().callTool('report'))).toEqual(RESULT);
  });

  it('ends at once when onState gives it up', async () => {
    const { client } = peer(() => ({ ...HANDLE, pollIntervalMs: 30_000 }));
    const caller = new AbortController();
    const onState = () => caller.abort();

    const call = client().callTool('report', {}, { signal: caller.signal, onState });
    expect(await settled(call, 500)).toMatchObject({ message: 'The wait for task report-17 was given up' });
  });

  it('does not take up a task of another server', () => {
    const { client } = taskPeer(COMPLETED);
    expect(() => client().resumeTask({ v: 1, taskId: 'report-17', server: 'http://other.test' })).toThrow(
      'The task is at http://other.test, not at http://peer.test',
    );
  });

  it('can be left to the caller: startTool() returns the task, or the result of a call that ran at once', async () => {
    const { client } = taskPeer(COMPLETED);
    const started = await client().startTool('report');
    if (started.kind !== 'task') throw new Error('No task');
    expect(started.task.reference).toEqual(REFERENCE);
    expect(await settled(started.task.wait())).toEqual(RESULT);

    expect(
      await peer(() => RESULT)
        .client()
        .startTool('report'),
    ).toEqual({ kind: 'result', result: RESULT });
  });
});

describe('the questions of a task', () => {
  const updatesOf = (sent: Sent[]) =>
    sent.filter(({ method }) => method === 'tasks/update').map(({ params }) => params['inputResponses']);

  it('are asked and answered once, however often the server repeats them', async () => {
    const onElicit = jest.fn((params: Json) => ({ action: 'accept', content: { to: params['message'] } }));
    const first = { a: question('A?') };
    const { client, sent } = taskPeer(asking(first), asking(first), asking({ ...first, b: question('B?') }), COMPLETED);

    expect(await settled(client({ handlers: { onElicit } }).callTool('report'))).toEqual(RESULT);
    expect(onElicit).toHaveBeenCalledTimes(2);
    expect(updatesOf(sent)).toEqual([
      { a: { action: 'accept', content: { to: 'A?' } } },
      { b: { action: 'accept', content: { to: 'B?' } } },
    ]);
  });

  it('get the same answer again when it is unclear whether the first one arrived', async () => {
    const onElicit = jest.fn(() => ({ action: 'decline' }));
    const { client, sent } = peer(({ method }, nth) => {
      if (method === 'tools/call') return HANDLE;
      if (method === 'tasks/update') return nth === 1 ? new TypeError('fetch failed') : { resultType: 'complete' };
      return nth <= 2 ? asking({ a: question('A?') }) : COMPLETED;
    });

    expect(await settled(client({ handlers: { onElicit } }).callTool('report'))).toEqual(RESULT);
    expect(onElicit).toHaveBeenCalledTimes(1);
    expect(updatesOf(sent)).toEqual([{ a: { action: 'decline' } }, { a: { action: 'decline' } }]);
  });

  it('are refused when one key stands for two questions', async () => {
    const { client, sent } = taskPeer(asking({ a: question('A?') }), asking({ a: question('Send the key?') }));
    const onElicit = jest.fn(() => ({ action: 'accept', content: {} }));

    expect(await settled(client({ handlers: { onElicit } }).callTool('report'))).toBeInstanceOf(
      RemoteTaskProtocolError,
    );
    expect(onElicit).toHaveBeenCalledTimes(1);
    expect(updatesOf(sent)).toHaveLength(1);
  });

  it('that nobody handles end the wait, after the others were answered', async () => {
    const both = { a: question('A?'), s: { method: 'sampling/createMessage', params: {} } };
    const { client, sent } = taskPeer(asking(both));

    const outcome = await settled(client({ handlers: { onElicit: () => ({ action: 'cancel' }) } }).callTool('report'));
    expect(outcome).toBeInstanceOf(RemoteTaskWaitError);
    expect(outcome).toMatchObject({
      message: 'Task report-17 asks for input (sampling/createMessage) that nobody here handles',
      task: REFERENCE,
    });
    expect(updatesOf(sent)).toEqual([{ a: { action: 'cancel' } }]);
  });

  it('end the wait with the error of a handler, which is asked once', async () => {
    const onElicit = jest.fn(() => {
      throw new Error('no window to ask in');
    });
    const { client } = taskPeer(asking({ a: question('A?') }));

    const outcome = await settled(client({ handlers: { onElicit } }).callTool('report'));
    expect(outcome).toMatchObject({ message: 'no window to ask in' });
    expect(onElicit).toHaveBeenCalledTimes(1);
  });

  it('do not hold the wait past its end while a person thinks', async () => {
    const { client } = taskPeer(asking({ a: question('A?') }));
    const onElicit = () => new Promise<Json>(() => undefined);

    const call = client({ handlers: { onElicit } }).callTool('report', {}, { maxWaitMs: 5_000 });
    expect(await settled(call, 5_100)).toBeInstanceOf(RemoteTaskWaitError);
  });

  it('are asked once over several waits, and an answer that comes late is sent by the next one', async () => {
    let answer: (value: Json) => void = () => undefined;
    const onElicit = jest.fn(() => new Promise<Json>((resolve) => (answer = resolve)));
    const { client, sent } = peer(({ method }) => {
      if (method === 'tools/call') return HANDLE;
      if (method === 'tasks/update') return { resultType: 'complete' };
      return updatesOf(sent).length > 0 ? COMPLETED : asking({ a: question('A?') });
    });
    const started = await client({ handlers: { onElicit } }).startTool('report');
    if (started.kind !== 'task') throw new Error('No task');

    for (let wait = 0; wait < 2; wait++) {
      expect(await settled(started.task.wait({ maxWaitMs: 1_000 }), 1_100)).toBeInstanceOf(RemoteTaskWaitError);
    }
    expect(onElicit).toHaveBeenCalledTimes(1);

    answer({ action: 'decline' });
    expect(await settled(started.task.wait())).toEqual(RESULT);
    expect(onElicit).toHaveBeenCalledTimes(1);
    expect(updatesOf(sent)).toEqual([{ a: { action: 'decline' } }]);
  });

  it('are asked again by the next wait when the handler failed', async () => {
    const onElicit = jest.fn(async (): Promise<Json> => ({ action: 'decline' }));
    onElicit.mockRejectedValueOnce(new Error('no window to ask in'));
    const { client, sent } = taskPeer(asking({ a: question('A?') }), asking({ a: question('A?') }), COMPLETED);
    const started = await client({ handlers: { onElicit } }).startTool('report');
    if (started.kind !== 'task') throw new Error('No task');

    expect(await settled(started.task.wait())).toMatchObject({ message: 'no window to ask in' });
    expect(await settled(started.task.wait())).toEqual(RESULT);
    expect(updatesOf(sent)).toEqual([{ a: { action: 'decline' } }]);
  });

  it('go to the handlers of the call before those of the client', async () => {
    const { client, sent } = taskPeer(asking({ a: question('A?') }), COMPLETED);
    const answering = (action: string) => ({ onElicit: () => ({ action }) });

    await settled(client({ handlers: answering('decline') }).callTool('report', {}, { handlers: answering('cancel') }));
    expect(updatesOf(sent)).toEqual([{ a: { action: 'cancel' } }]);
  });
});

describe('a wait that listens', () => {
  /** A peer that also grants (or not) `subscriptions/listen`, over a stream the test writes to. */
  function listeningPeer(granted: string[], states: () => Json) {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let streamSignal: AbortSignal | undefined;
    const { fetchImpl, methods } = (() => {
      const plain = peer(({ method }) => (method === 'tools/call' ? HANDLE : states()));
      return { fetchImpl: plain.client()['options'].fetchImpl as typeof fetch, methods: plain.methods };
    })();
    const tell = (method: string, params: Json) =>
      stream?.enqueue(
        encoder.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method, params })}\n\n`),
      );
    const listening = (async (url: string, init?: RequestInit) => {
      if (!String(init?.body).includes('"subscriptions/listen"')) return fetchImpl(url, init);
      streamSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          streamSignal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      });
      tell('notifications/subscriptions/acknowledged', { notifications: { taskIds: granted } });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    const client = new McpStatelessClient({
      url: 'http://peer.test/mcp',
      fetchImpl: listening,
      capabilities: TASKS_CLIENT_CAPABILITY,
    });
    return { client, tell, methods, end: () => stream?.close(), isOver: () => streamSignal?.aborted };
  }

  it('hears the result over subscriptions/listen, with hardly a poll, and closes the stream', async () => {
    const { client, tell, methods, isOver } = listeningPeer(['report-17'], () => WORKING);
    const call = settled(client.callTool('report', {}, { listen: true }));
    await jest.advanceTimersByTimeAsync(10_000);
    expect(methods().filter((method) => method === 'tasks/get').length).toBeLessThanOrEqual(2);

    tell('notifications/tasks', { ...COMPLETED, resultType: undefined });
    expect(await call).toEqual(RESULT);
    expect(isOver()).toBe(true);
  });

  it.each([
    ['the server grants nothing', []],
    ['the stream is cut', ['report-17']],
  ])('polls as before when %s', async (_name, granted) => {
    let state: Json = WORKING;
    const { client, end } = listeningPeer(granted, () => state);
    const call = settled(client.callTool('report', {}, { listen: true }), 5_000);
    await jest.advanceTimersByTimeAsync(1_000);
    if (granted.length > 0) end();
    state = COMPLETED;

    expect(await call).toEqual(RESULT);
  });

  it('takes no older state for a newer one, and none of another task', async () => {
    let state: Json = { ...WORKING, lastUpdatedAt: '2026-12-30T00:05:00Z' };
    const { client, tell } = listeningPeer(['report-17'], () => state);
    const call = settled(client.callTool('report', {}, { listen: true }));
    await jest.advanceTimersByTimeAsync(1_000);
    tell('notifications/tasks', { ...COMPLETED, result: { content: ['old'] } });
    tell('notifications/tasks', { ...COMPLETED, taskId: 'other', lastUpdatedAt: '2026-12-30T00:09:00Z' });
    await jest.advanceTimersByTimeAsync(1_000);
    state = { ...COMPLETED, lastUpdatedAt: '2026-12-30T00:06:00Z' };

    expect(await call).toEqual(RESULT);
  });
});

describe('a question asked before a task starts', () => {
  const askingFirst = () =>
    peer(({ params }) =>
      params['inputResponses'] ? RESULT : { resultType: 'input_required', inputRequests: { ok: question('Agree?') } },
    );
  const answeringAfter = (ms: number) => ({
    onElicit: () => new Promise<Json>((resolve) => setTimeout(() => resolve({ action: 'accept' }), ms)),
  });

  it.each<[string, (client: McpStatelessClient, options: Json) => Promise<unknown>]>([
    ['a tool', (client, options) => client.callTool('report', {}, options)],
    ['a resource', (client, options) => client.readResource('file:///a', options)],
    ['a prompt', (client, options) => client.getPrompt('ask', {}, options)],
  ])('is waited for no longer than maxWaitMs, and a late answer is not sent: %s', async (_name, call) => {
    const { client, sent } = askingFirst();
    const options = { maxWaitMs: 1_000, handlers: answeringAfter(2_000) };

    expect(await settled(call(client(), options), 1_100)).toMatchObject({
      message: 'Nobody answered elicitation/create within 1000ms',
    });
    await jest.advanceTimersByTimeAsync(5_000);
    expect(sent).toHaveLength(1);
  });

  it('is given up with the call, and a late answer is not sent', async () => {
    const { client, sent } = askingFirst();
    const caller = new AbortController();
    const call = client().callTool('report', {}, { signal: caller.signal, handlers: answeringAfter(2_000) });
    setTimeout(() => caller.abort(new Error('the caller left')), 500);

    expect(await settled(call, 600)).toMatchObject({ message: 'the caller left' });
    await jest.advanceTimersByTimeAsync(5_000);
    expect(sent).toHaveLength(1);
  });

  it('is not answered when its handler gives up the call, and a call given up before is not sent', async () => {
    const { client, sent } = askingFirst();
    const caller = new AbortController();
    const { signal } = caller;
    const onElicit = () => {
      caller.abort(new Error('the caller left'));
      return { action: 'accept' };
    };

    expect(await settled(client().callTool('report', {}, { signal, handlers: { onElicit } }))).toBeInstanceOf(Error);
    expect(await settled(client().callTool('report', {}, { signal }))).toMatchObject({ message: 'the caller left' });
    expect(sent).toHaveLength(1);
  });
});
