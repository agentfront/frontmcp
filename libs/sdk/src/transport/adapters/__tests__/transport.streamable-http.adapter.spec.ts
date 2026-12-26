import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { CallToolRequestSchema } from '@frontmcp/protocol';

import { type PendingElicit } from '../../../elicitation';
import { createMcpServer } from '../../mcp-server.factory';
import {
  loadStreamableHttpTransport,
  resolveSessionIdGenerator,
  TransportStreamableHttpAdapter,
} from '../transport.streamable-http.adapter';

describe('resolveSessionIdGenerator', () => {
  it('returns no generator for a stateless transport, which serves one request without a handshake', () => {
    expect(resolveSessionIdGenerator('stateless-http', '__stateless__')).toBeUndefined();
  });

  it('returns a stable generator for stateful transports', () => {
    const generator = resolveSessionIdGenerator('streamable-http', 'session-123');
    expect(typeof generator).toBe('function');
    expect(generator?.()).toBe('session-123');
  });
});

describe('TransportStreamableHttpAdapter.destroy', () => {
  beforeAll(() => loadStreamableHttpTransport());

  /** An adapter whose session has a tools/call in flight, with the signal that call's handler got. */
  async function adapterWithCallInFlight() {
    const adapter = Object.create(TransportStreamableHttpAdapter.prototype) as TransportStreamableHttpAdapter;
    Object.assign(adapter, {
      logger: { verbose: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      key: { type: 'streamable-http', sessionId: 'session-1' },
      scope: { metadata: {}, eventStore: undefined, notifications: { unregisterServer: jest.fn() } },
      onDispose: jest.fn(),
      widgetCalls: new Map(),
    });
    const transport = adapter.createTransport('session-1', {} as never);
    const server = createMcpServer({ name: 'test', version: '1.0.0' }, { capabilities: { tools: {} } });
    Object.assign(adapter, { transport, server });
    const handlerSignal = new Promise<AbortSignal>((resolve) => {
      server.setRequestHandler(CallToolRequestSchema, (_request, extra) => {
        resolve(extra.signal);
        return new Promise((settle) => extra.signal.addEventListener('abort', () => settle({ content: [] })));
      });
    });
    await server.connect(transport);
    transport.onmessage?.({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait', arguments: {} } });
    return { adapter, transport, signal: await handlerSignal };
  }

  it('leaves the notification service alone for a transport that served one stateless request', async () => {
    const { adapter } = await adapterWithCallInFlight();
    Object.assign(adapter, { key: { type: 'stateless-http', sessionId: '__stateless__' } });

    await adapter.destroy();

    expect(
      (adapter as unknown as { scope: { notifications: { unregisterServer: jest.Mock } } }).scope.notifications
        .unregisterServer,
    ).not.toHaveBeenCalled();
  });

  it("aborts the session's in-flight calls before a DELETE's destroy resolves", async () => {
    const { adapter, signal } = await adapterWithCallInFlight();

    await adapter.destroy();

    expect(signal.aborted).toBe(true);
  });

  it('leaves the calls of a session dropped for a reason running', async () => {
    const { adapter, transport, signal } = await adapterWithCallInFlight();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await adapter.destroy('the session moved to another node');

    expect(signal.aborted).toBe(false);
    warn.mockRestore();
    await transport.close();
  });
});

describe('TransportStreamableHttpAdapter.runWidgetCall', () => {
  it("counts as an open stream of the session while the widget's call runs", async () => {
    const adapter = Object.create(TransportStreamableHttpAdapter.prototype) as TransportStreamableHttpAdapter;
    Object.assign(adapter, { widgetCalls: new Map(), transport: { openStreamCount: 0 } });
    let finish: () => void = () => undefined;

    const call = adapter.runWidgetCall(1, () => new Promise<void>((resolve) => (finish = resolve)));
    expect(adapter.hasOpenStreams).toBe(true);
    finish();
    await call;
    expect(adapter.hasOpenStreams).toBe(false);
  });
});

describe('TransportStreamableHttpAdapter.sendElicitRequest', () => {
  /** An adapter that asks under the id 7, with a store that cleans up after the question `e1`, or cannot. */
  function adapterThatAsks({ send = jest.fn(), storeFails = false, ttl = 20, ...storeOf }) {
    const adapter = Object.create(TransportStreamableHttpAdapter.prototype) as TransportStreamableHttpAdapter;
    const cleansUp = async () => {
      if (storeFails) throw new Error('store is out of reach');
    };
    const deletePending = jest.fn(cleansUp);
    const warn = jest.fn();
    Object.assign(adapter, {
      logger: { verbose: jest.fn(), info: jest.fn(), warn, error: jest.fn() },
      key: { type: 'streamable-http', sessionId: 'session-1' },
      scope: {
        runFlowForOutput: async () => ({
          elicitId: 'e1',
          expiresAt: Date.now() + ttl,
          requestParams: {},
          pendingRecord: { mode: 'form' },
        }),
      },
      transport: { send },
    });
    Object.defineProperty(adapter, 'newRequestId', { value: 7 });
    Object.defineProperty(adapter, 'elicitStore', {
      value: { subscribeResult: async () => cleansUp, deletePending, ...storeOf },
    });
    return { adapter, deletePending, warn };
  }

  const CANNOT_CLEAN_UP = [
    'Failed to clean up after an elicitation',
    { elicitId: 'e1', error: 'store is out of reach' },
  ];

  describe.each([
    ['cleans up', false],
    ['cannot clean up', true],
  ])('in a store that %s', (_store, storeFails) => {
    it.each([
      ['cannot be sent', { send: jest.fn().mockRejectedValue(new Error('gone')) }, 'gone', 1],
      ['is not answered in time', {}, 'timed out', 2],
      [
        'could get no answer from the store',
        { subscribeResult: () => Promise.reject(new Error('no subscription')) },
        'no subscription',
        1,
      ],
    ])(
      'a question that %s fails with that, and only its own record is deleted',
      async (_case, given, failure, steps) => {
        const { adapter, deletePending, warn } = adapterThatAsks({ ...given, storeFails });

        await expect(adapter.sendElicitRequest(1, 'Go on?', z.object({}))).rejects.toThrow(failure);

        expect(deletePending.mock.calls).toEqual([['session-1', 'e1']]);
        expect(warn.mock.calls).toEqual(storeFails ? Array(steps).fill(CANNOT_CLEAN_UP) : []);
      },
    );
  });

  it('gives the tool its answer when the store cannot clean up', async () => {
    const { adapter, warn } = adapterThatAsks({ storeFails: true, ttl: 5_000 });

    const answer = adapter.sendElicitRequest(1, 'Go on?', z.object({}));
    await new Promise((resolve) => setTimeout(resolve, 5));
    (adapter as unknown as { pendingElicit: PendingElicit }).pendingElicit.resolve({ status: 'decline' });

    expect(await answer).toEqual({ status: 'decline' });
    expect(warn.mock.calls).toEqual([CANNOT_CLEAN_UP]);
  });

  it('logs the size of an elicitation message, never its text', async () => {
    const adapter = Object.create(TransportStreamableHttpAdapter.prototype) as TransportStreamableHttpAdapter;
    const verbose = jest.fn();
    const store = { getPending: jest.fn(), publishResult: jest.fn(), deletePending: jest.fn() };
    Object.assign(adapter, {
      logger: { verbose, info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      key: { type: 'streamable-http', sessionId: 'session-1' },
      scope: {
        runFlowForOutput: jest.fn().mockResolvedValue({
          elicitId: 'e1',
          expiresAt: Date.now() + 60_000,
          requestParams: {},
          pendingRecord: { mode: 'form' },
        }),
      },
      transport: { send: jest.fn().mockRejectedValue(new Error('gone')) },
    });
    Object.defineProperty(adapter, 'newRequestId', { value: 7 });
    Object.defineProperty(adapter, 'elicitStore', { value: store });
    const message = 'the connect page asks for this confirmation code: K7QM-2XRA. Keep it.';

    await expect(adapter.sendElicitRequest(1, message, z.object({}))).rejects.toThrow('gone');

    expect(JSON.stringify(verbose.mock.calls)).not.toContain('K7QM-2XRA');
    expect(verbose).toHaveBeenCalledWith(
      expect.stringContaining('sending elicitation/create'),
      expect.objectContaining({ messageLength: message.length }),
    );
  });
});
