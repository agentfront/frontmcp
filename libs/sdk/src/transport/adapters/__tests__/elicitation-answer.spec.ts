/**
 * How the question of an `elicitation/create` ends on the transports over HTTP: with the answer or the error of the
 * client, after its time, or with its session. The tool gets that at once, and the store keeps nothing of the question.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { type ElicitResult, type PendingElicit } from '../../../elicitation';
import { TransportSSEAdapter } from '../transport.sse.adapter';
import { TransportStreamableHttpAdapter } from '../transport.streamable-http.adapter';

const REFUSES = async () => {
  throw new Error('store is out of reach');
};
const QUESTION_ID = '0b8e3c1a-5d7f-4f0e-9a51-6f2f7c1d2e3b';
/** The id in the record of the question: over SSE the transport stores it itself. */
const questionIdOf = ({ setPending }: { setPending: jest.Mock }) =>
  setPending.mock.calls[0]?.[0].questionId ?? QUESTION_ID;
const HANGS = () => new Promise<never>(() => undefined);
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe.each([
  ['Streamable HTTP', TransportStreamableHttpAdapter, 'e1'],
  ['SSE', TransportSSEAdapter, 'elicit-7'],
])('an elicitation over %s', (_transport, Adapter, elicitId) => {
  /** A tool asks under the JSON-RPC id 7, in a store whose steps the test chooses. */
  function ask({
    ttl = 5_000,
    send = jest.fn(),
    isSessionTerminated = () => false,
    ...steps
  }: Record<string, unknown> & { ttl?: number; send?: jest.Mock } = {}) {
    const unsubscribe = jest.fn(async () => undefined);
    const store = {
      getPending: jest.fn(async () => null),
      setPending: jest.fn(),
      publishResult: jest.fn(),
      deletePending: jest.fn(async () => undefined),
      subscribeResult: jest.fn(async (): Promise<() => Promise<void>> => unsubscribe),
      ...steps,
    };
    const warn = jest.fn();
    const adapter = Object.create(Adapter.prototype) as InstanceType<typeof Adapter> & {
      pendingElicit?: PendingElicit;
    };
    Object.assign(adapter, {
      logger: { verbose: jest.fn(), info: jest.fn(), warn, error: jest.fn() },
      key: { type: 'streamable-http', sessionId: 'session-1' },
      scope: {
        elicitationStore: store,
        notifications: { unregisterServer: jest.fn(), isSessionTerminated },
        runFlow: jest.fn(),
        runFlowForOutput: async (_flow: string, { options }: { options: { ttl: number } }) => ({
          elicitId,
          expiresAt: Date.now() + options.ttl,
          requestParams: {},
          pendingRecord: { mode: 'form', questionId: QUESTION_ID },
        }),
      },
      widgetCalls: new Map(),
      onDispose: jest.fn(),
      transport: { send, close: async () => undefined },
    });
    Object.defineProperty(adapter, 'newRequestId', { value: 7 });
    const answer: Promise<ElicitResult<unknown>> = adapter.sendElicitRequest(1, 'Go on?', z.object({}), { ttl });
    // (Each test looks at it later)
    answer.catch(() => undefined);
    const reply = (body: object) => adapter.handleIfElicitResult({ body: { jsonrpc: '2.0', id: 7, ...body } } as never);
    return { adapter, answer, reply, send, store, unsubscribe, warn };
  }

  const cancelled = [
    expect.objectContaining({ method: 'notifications/cancelled', params: expect.objectContaining({ requestId: 7 }) }),
    { relatedRequestId: 1 },
  ];

  describe.each([
    ['cleans up', async () => undefined, 0],
    ['cannot clean up', REFUSES, 1],
    ['takes long to clean up', HANGS, 0],
  ])('in a store that %s', (_store, cleansUp, warnings) => {
    it('ends when its time is over, which the client is told', async () => {
      const { answer, send, store, unsubscribe, warn } = ask({ ttl: 20, deletePending: jest.fn(cleansUp) });

      await expect(answer).rejects.toThrow('timed out');
      await tick();

      expect(send).toHaveBeenLastCalledWith(...cancelled);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(store.subscribeResult.mock.calls).toEqual([
        [elicitId, expect.any(Function), 'session-1', questionIdOf(store)],
      ]);
      expect(store.deletePending.mock.calls).toEqual([['session-1', elicitId, questionIdOf(store)]]);
      expect(warn).toHaveBeenCalledTimes(warnings);
    });

    it('ends when the store can take no answer, which the client is told', async () => {
      const subscribeResult = () => Promise.reject(new Error('no subscription'));
      const { answer, send, store, warn } = ask({ subscribeResult, deletePending: jest.fn(cleansUp) });

      await expect(answer).rejects.toThrow('no subscription');
      await tick();

      expect(send).toHaveBeenLastCalledWith(...cancelled);
      expect(store.deletePending.mock.calls).toEqual([['session-1', elicitId, questionIdOf(store)]]);
      expect(warn).toHaveBeenCalledTimes(warnings);
    });

    it('gives the tool the answer of the client', async () => {
      const { answer, reply, send, warn } = ask({ subscribeResult: async () => cleansUp });
      await tick();

      expect(reply({ result: { action: 'decline' } })).toBe(true);

      expect(await answer).toEqual({ status: 'decline' });
      await tick();
      expect(send).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(warnings);
    });
  });

  it.each([
    ['its answer', { result: { action: 'decline' } }, 0],
    ['its error', { error: { code: -32603, message: 'No form can be shown' } }, 1],
  ])('keeps no subscription when the client sends %s before the store has made it', async (_reply, body, deletes) => {
    let subscribed: (unsubscribe: () => Promise<void>) => void = () => undefined;
    const subscribeResult = () => new Promise<() => Promise<void>>((resolve) => (subscribed = resolve));
    const { adapter, answer, reply, store, unsubscribe } = ask({ subscribeResult });
    await tick();

    expect(reply(body)).toBe(true);
    await answer.catch(() => undefined);
    expect(adapter.pendingElicit).toBeUndefined();
    subscribed(unsubscribe);
    await tick();

    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(store.deletePending).toHaveBeenCalledTimes(deletes);
  });

  it.each([
    ['here', undefined, false],
    ['through another instance', 'the session was deleted', true],
  ])('ends with its session, deleted %s, and goes on when another node serves that', async (_where, reason, ended) => {
    const { adapter, answer, reply, store, unsubscribe } = ask({ isSessionTerminated: () => ended });
    const moved = ask();
    await tick();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await moved.adapter.destroy('the session is served by another node');
    await adapter.destroy(reason);
    warn.mockRestore();

    await expect(answer).rejects.toMatchObject({ code: -32000, message: expect.stringContaining('Connection closed') });
    expect(reply({ result: { action: 'accept', content: {} } })).toBe(true);
    await tick();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(store.deletePending).toHaveBeenCalledTimes(1);
    expect(moved.unsubscribe).not.toHaveBeenCalled();
    moved.reply({ result: { action: 'decline' } });
    expect(await moved.answer).toEqual({ status: 'decline' });
  });

  if (Adapter === TransportStreamableHttpAdapter) {
    it('deletes a question that cannot be sent', async () => {
      const { answer, store } = ask({ send: jest.fn().mockRejectedValue(new Error('the stream is closed')) });

      await expect(answer).rejects.toThrow('the stream is closed');

      expect(store.deletePending.mock.calls).toEqual([['session-1', elicitId, QUESTION_ID]]);
    });
  }

  it('leaves a question alone that the session asks at the same time', async () => {
    const { adapter, answer, reply } = ask({ ttl: 20 });
    const other = adapter.sendElicitRequest(2, 'And here?', z.object({}), { ttl: 5_000 });

    await expect(answer).rejects.toThrow('timed out');

    expect(reply({ result: { action: 'decline' } })).toBe(true);
    expect(await other).toEqual({ status: 'decline' });
  });

  it('makes room for the next question of the session, which the client is told before that one', async () => {
    const { adapter, answer, reply, send, store } = ask({
      getPending: async () => ({ elicitId, questionId: QUESTION_ID }),
    });
    await tick();

    const next = adapter.sendElicitRequest(2, 'And now?', z.object({}), { ttl: 5_000 });

    expect(await answer).toEqual({ status: 'cancel' });
    await tick();
    reply({ result: { action: 'decline' } });
    expect(await next).toEqual({ status: 'decline' });
    expect(send.mock.calls.map(([{ method }]) => method)).toEqual([
      'elicitation/create',
      'notifications/cancelled',
      'elicitation/create',
    ]);
    expect(send.mock.calls[1]).toEqual(cancelled);
    expect(store.publishResult.mock.calls).toEqual([[elicitId, 'session-1', { status: 'cancel' }, QUESTION_ID]]);
  });
});
