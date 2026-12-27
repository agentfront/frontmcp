import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { CallToolRequestSchema } from '@frontmcp/protocol';

import { MemoryEventStore } from '../../event-stores/memory.event-store';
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

describe('TransportStreamableHttpAdapter.createTransport', () => {
  beforeAll(() => loadStreamableHttpTransport());

  it('stores the events of a session under the plain name of their stream', async () => {
    const eventStore = new MemoryEventStore();
    const stored = jest.spyOn(eventStore, 'storeEvent');
    const adapter = Object.create(TransportStreamableHttpAdapter.prototype) as TransportStreamableHttpAdapter;
    Object.assign(adapter, {
      logger: { verbose: jest.fn() },
      key: { type: 'streamable-http', sessionId: 'session-1' },
      scope: { metadata: {}, eventStore },
    });

    const transport = adapter.createTransport('session-1', {} as never);
    transport.setInitializationState('session-1');
    await transport.send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });

    expect(stored).toHaveBeenCalledWith('session-1 _GET_stream', expect.anything());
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
  it('logs the size of an elicitation message, never its text, and fails at once when it cannot be sent', async () => {
    const adapter = Object.create(TransportStreamableHttpAdapter.prototype) as TransportStreamableHttpAdapter;
    const verbose = jest.fn();
    // (A store that takes long to delete the question holds nobody up)
    const deletePending = jest.fn(() => new Promise<void>(() => undefined));
    const store = { getPending: jest.fn(), publishResult: jest.fn(), deletePending };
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

    expect(deletePending.mock.calls).toEqual([['session-1', 'e1']]);
    expect(JSON.stringify(verbose.mock.calls)).not.toContain('K7QM-2XRA');
    expect(verbose).toHaveBeenCalledWith(
      expect.stringContaining('sending elicitation/create'),
      expect.objectContaining({ messageLength: message.length }),
    );
  });
});
