import { type McpServer } from '@frontmcp/protocol';

import { setSessionMessageSender } from '../../front-mcp/session-message-sender.flag';
import { openHostedSession } from '../../transport/hosted-session';
import { NotificationService } from '../notification.service';
import { SessionMessageReader, SessionMessageSender, type SessionMessage } from '../session-messages';

const secretBefore = process.env['MCP_SESSION_SECRET'];

/** An id as a hosted session gets it. */
async function newSessionId(): Promise<string> {
  let issued = '';
  const opening = openHostedSession(async (_request, sessionId) => {
    issued = sessionId;
    return new Response(null);
  });
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  await opening.transport.handleRequest(new Request('https://worker.example/', { method: 'POST', body }));
  return issued;
}

const progress = (value: number, progressToken = 'p-1'): SessionMessage => ({
  kind: 'progress',
  params: { progressToken, progress: value },
});
const line = (data: unknown): SessionMessage => ({ kind: 'log', level: 'info', data });
const ended: SessionMessage = { kind: 'status', params: { taskId: 't-1', status: 'completed' } };

describe('messages for a session that is held elsewhere', () => {
  let sessionId: string;
  let batches: Array<{ sessionId: string; batch: string; at: number }>;
  let sender: SessionMessageSender;
  let send: jest.Mock<Promise<void>, [string, string]>;
  const warn = jest.fn();

  beforeEach(async () => {
    process.env['MCP_SESSION_SECRET'] = 'session-messages-spec-secret-0123456789';
    sessionId = await newSessionId();
    jest.useFakeTimers();
    warn.mockReset();
    batches = [];
    const startedAt = Date.now();
    send = jest.fn(async (to, batch) => void batches.push({ sessionId: to, batch, at: Date.now() - startedAt }));
    sender = new SessionMessageSender({ send });
    sender.startFor(sessionId, { warn });
  });

  afterEach(() => {
    jest.useRealTimers();
    if (secretBefore === undefined) delete process.env['MCP_SESSION_SECRET'];
    else process.env['MCP_SESSION_SECRET'] = secretBefore;
  });

  const readBatches = () => {
    const reader = new SessionMessageReader(sessionId);
    return batches.map(({ batch }) => reader.read(batch));
  };

  it('go out at once, and then together once a second at most, with the last of each progress', async () => {
    sender.send(sessionId, progress(1));
    await jest.advanceTimersByTimeAsync(10);
    for (const message of [progress(2), line('a'), progress(7, 'p-2'), progress(3), line('b')]) {
      sender.send(sessionId, message);
    }
    await jest.advanceTimersByTimeAsync(5_000);

    expect(batches.map(({ at }) => at)).toEqual([0, 1_000]);
    expect(readBatches()).toEqual([[progress(1)], [line('a'), progress(7, 'p-2'), progress(3), line('b')]]);
  });

  it('say what they said when they were sent, whatever the run changes in them later', async () => {
    const report: Record<string, unknown> = { done: 0 };
    for (let done = 1; done <= 3; done++) {
      report['done'] = done;
      sender.send(sessionId, line(report));
      await jest.advanceTimersByTimeAsync(100);
    }
    report['total'] = 10n;
    sender.send(sessionId, ended);

    await sender.settled();

    expect(readBatches().flat()).toEqual([line({ done: 1 }), line({ done: 2 }), line({ done: 3 }), ended]);
  });

  it('do not end the run when they cannot be handed over', async () => {
    send.mockImplementation(() => {
      throw new Error('no such place');
    });
    sender.send(sessionId, progress(1));
    await jest.advanceTimersByTimeAsync(0);
    sender.send(sessionId, ended);

    await expect(sender.settled()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('are over with the end of the run, whoever told it', async () => {
    sender.send(sessionId, ended);
    sender.send(sessionId, progress(1));
    await jest.advanceTimersByTimeAsync(2_000);
    expect(readBatches()).toEqual([[ended]]);

    const other = new SessionMessageSender({ send });
    other.startFor(sessionId, { warn });
    other.send(sessionId, progress(2));
    await jest.advanceTimersByTimeAsync(0);
    other.send(sessionId, progress(3));
    other.endAtOnce();
    expect(other.send(sessionId, progress(4))).toBe(true);
    await other.settled();

    expect(readBatches()).toEqual([[ended], [progress(2)]]);
  });

  describe('after one that takes three seconds to arrive', () => {
    beforeEach(() => {
      send.mockImplementationOnce(async (to, batch) => {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        batches.push({ sessionId: to, batch, at: 3_000 });
      });
    });

    it('do not overtake it while the run goes on', async () => {
      sender.send(sessionId, progress(1));
      await jest.advanceTimersByTimeAsync(10);
      sender.send(sessionId, progress(2));
      await jest.advanceTimersByTimeAsync(5_000);

      expect(readBatches()).toEqual([[progress(1)], [progress(2)]]);
    });

    it('do not overtake it when the run ends, which waits for both', async () => {
      sender.send(sessionId, progress(1));
      await jest.advanceTimersByTimeAsync(10);
      sender.send(sessionId, ended);
      const settling = sender.settled();
      await jest.advanceTimersByTimeAsync(3_500);
      await settling;

      expect(readBatches()).toEqual([[progress(1)], [ended]]);
    });
  });

  it('go out without a wait when the run ends', async () => {
    sender.send(sessionId, progress(1));
    await jest.advanceTimersByTimeAsync(0);
    sender.send(sessionId, progress(2));
    sender.send(sessionId, ended);

    await sender.settled();

    expect(batches.map(({ at }) => at)).toEqual([0, 0]);
    expect(readBatches().flat()).toEqual([progress(1), progress(2), ended]);
  });

  it('hold up the end of a run for five seconds at most', async () => {
    send.mockImplementation(() => new Promise(() => undefined));
    sender.send(sessionId, ended);

    const settling = sender.settled();
    let isOver = false;
    void settling.then(() => (isOver = true));
    await jest.advanceTimersByTimeAsync(4_999);
    expect(isOver).toBe(false);
    await jest.advanceTimersByTimeAsync(1);

    expect(isOver).toBe(true);
    expect(warn).toHaveBeenCalledWith('The last messages of a background run did not reach its session in time');
  });

  it('keep the states of a task when a run writes more lines than are kept', async () => {
    const asks: SessionMessage = { kind: 'status', params: { taskId: 't-1', status: 'input_required' } };
    send.mockImplementationOnce(() => new Promise((resolve) => setTimeout(resolve, 2_000)));
    sender.send(sessionId, progress(1));
    await jest.advanceTimersByTimeAsync(0);
    sender.send(sessionId, asks);
    for (let index = 0; index < 150; index++) sender.send(sessionId, line(index));
    sender.send(sessionId, ended);
    await jest.advanceTimersByTimeAsync(3_000);

    const last = readBatches().at(-1) ?? [];
    expect(last).toHaveLength(100);
    expect(last[0]).toEqual(asks);
    expect(last.slice(-2)).toEqual([line(149), ended]);
  });

  it('are not passed on when they are too long, or no JSON', async () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    sender.send(sessionId, line('x'.repeat(64 * 1024)));
    sender.send(sessionId, line(circular));
    await jest.advanceTimersByTimeAsync(1_000);

    expect(batches).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('are for the session of the run alone, and only while it runs', async () => {
    const other = await newSessionId();

    expect(sender.send(other, ended)).toBe(false);
    await sender.settled();
    expect(sender.send(sessionId, ended)).toBe(false);
  });

  it('are none that a run has for one connection, which is gone', async () => {
    const listeners = { subscribe: () => () => undefined };
    const metadata = {};
    setSessionMessageSender(metadata, sender);
    const logger = { child: () => logger, verbose: jest.fn(), warn } as never;
    const service = new NotificationService({
      logger,
      metadata,
      providers: {},
      resources: listeners,
      tools: listeners,
      prompts: listeners,
    } as never);
    const gone = {} as McpServer;

    const working = service.tellingElsewhere(sessionId, async () => {
      expect(service.sendLogMessageToSession(sessionId, 'info', 'import', 'for one', undefined, gone)).toBe(false);
      expect(service.sendProgressNotification(sessionId, 'p-1', 1, 2, undefined, undefined, gone)).toBe(false);
      expect(service.sendLogMessageToSession(sessionId, 'info', 'import', 'for all')).toBe(true);
    });
    await jest.advanceTimersByTimeAsync(10);
    await working;

    expect(readBatches().flat()).toEqual([expect.objectContaining({ kind: 'log', data: 'for all' })]);
  });

  it('are for a hosted session only', () => {
    for (const id of ['', 'anon:1', 'principal:0123', 'a-session-of-node']) {
      sender.startFor(id, { warn });
      expect(sender.send(id, ended)).toBe(false);
    }
  });

  it('are read once, by the session they were signed for', async () => {
    const other = await newSessionId();
    sender.send(sessionId, ended);
    await jest.advanceTimersByTimeAsync(0);
    const [{ batch }] = batches;
    const reader = new SessionMessageReader(sessionId);

    expect(new SessionMessageReader(other).read(batch)).toEqual([]);
    expect(reader.read(batch.replace('completed', 'cancelled'))).toEqual([]);
    expect(reader.read(JSON.stringify({ messages: [ended] }))).toEqual([]);
    expect(reader.read('no JSON')).toEqual([]);
    expect(reader.read(batch)).toEqual([ended]);
    expect(reader.read(batch)).toEqual([]);
  });
});
