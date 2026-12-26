import 'reflect-metadata';

import { EventEmitter } from 'node:events';

import { z } from '@frontmcp/lazy-zod';
import { CallToolRequestSchema } from '@frontmcp/protocol';

import { InvalidInputError } from '../../../errors';
import { sessionIdHash } from '../../../logger/session-id-hash';
import { createMcpServer } from '../../mcp-server.factory';
import { loadSseTransport, TransportSSEAdapter } from '../transport.sse.adapter';

describe('TransportSSEAdapter.sendElicitRequest', () => {
  const adapter = Object.create(TransportSSEAdapter.prototype) as TransportSSEAdapter;

  it('refuses a URL-mode question with no url before sending anything', async () => {
    const request = adapter.sendElicitRequest(1, 'Sign in', z.object({}), { mode: 'url', elicitationId: 'el-1' });

    await expect(request).rejects.toBeInstanceOf(InvalidInputError);
    await expect(request).rejects.toThrow('url is required when mode is "url"');
  });

  it.each([
    ['no elicitationId', undefined],
    ['an empty elicitationId', ''],
  ])('sends a URL-mode question with %s under a generated one', async (_case, elicitationId) => {
    const sent: Array<{ params?: Record<string, unknown> }> = [];
    const sseAdapter = Object.create(TransportSSEAdapter.prototype) as TransportSSEAdapter;
    Object.defineProperty(sseAdapter, 'newRequestId', { get: () => 7 });
    Object.assign(sseAdapter, {
      key: { sessionId: 'session-1' },
      logger: { info: jest.fn() },
      transport: { send: async (message: { params?: Record<string, unknown> }) => sent.push(message) },
      cancelPendingElicit: async () => undefined,
      requireElicitStore: () => ({
        setPending: async () => undefined,
        subscribeResult: async (_id: string, onResult: (result: unknown) => void) => {
          onResult({ status: 'accept' });
          return async () => undefined;
        },
      }),
    });

    const answer = await sseAdapter.sendElicitRequest(1, 'Sign in', z.object({}), {
      mode: 'url',
      url: 'https://example.com/consent',
      elicitationId,
    });

    expect(answer).toEqual({ status: 'accept' });
    expect(sent[0]?.params).toEqual(
      expect.objectContaining({ mode: 'url', url: 'https://example.com/consent', elicitationId: 'elicit-7' }),
    );
  });

  describe.each([
    ['cleans up', false],
    ['cannot clean up', true],
  ])('in a store that %s', (_store, storeFails) => {
    const cleansUp = async () => {
      if (storeFails) throw new Error('store is out of reach');
    };

    it.each([
      ['is not answered in time', async () => cleansUp, 'timed out', 2],
      ['could get no answer from the store', () => Promise.reject(new Error('no subscription')), 'no subscription', 1],
    ])(
      'a question that %s fails with that, and only its own record is deleted',
      async (_case, subscribeResult, failure, steps) => {
        const deletePending = jest.fn(cleansUp);
        const warn = jest.fn();
        const sseAdapter = Object.create(TransportSSEAdapter.prototype) as TransportSSEAdapter;
        Object.defineProperty(sseAdapter, 'newRequestId', { get: () => 7 });
        Object.assign(sseAdapter, {
          key: { sessionId: 'session-1' },
          logger: { info: jest.fn(), warn },
          transport: { send: jest.fn() },
          cancelPendingElicit: async () => undefined,
          requireElicitStore: () => ({ setPending: jest.fn(), subscribeResult, deletePending }),
        });

        await expect(sseAdapter.sendElicitRequest(1, 'Go on?', z.object({}), { ttl: 20 })).rejects.toThrow(failure);

        expect(deletePending.mock.calls).toEqual([['session-1', 'elicit-7']]);
        expect(warn).toHaveBeenCalledTimes(storeFails ? steps : 0);
      },
    );
  });
});

describe('TransportSSEAdapter.initialize', () => {
  beforeAll(() => loadSseTransport());

  /** Opened with its constructor, without an MCP server behind it. */
  class OpenedAdapter extends TransportSSEAdapter {
    override async connectServer(): Promise<void> {}
    protected override ensureAuthInfo(): never {
      return undefined as never;
    }
  }

  it('opens a session, whose log lines name it by the short hash of its ID', async () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const logger = { verbose: log, info: log, warn: log, error: log, debug: log };
    const scope = { fullPath: '', metadata: {}, logger: { child: () => logger } };
    const stream = Object.assign(new EventEmitter(), { writeHead: jest.fn(), write: jest.fn(), end: jest.fn() });
    const key = { type: 'sse', sessionId: 'session-1' };
    const adapter = new OpenedAdapter(scope as never, key as never, jest.fn(), stream as never);

    await adapter.initialize({ method: 'GET', headers: {} } as never, stream as never);

    const hash = sessionIdHash('session-1');
    expect(lines).toEqual([`new transport session: ${hash}`, `[${hash}] handle initialize request`]);
  });
});

describe('TransportSSEAdapter.destroy', () => {
  beforeAll(() => loadSseTransport());

  /** An adapter whose session has a tools/call in flight on an open event stream. */
  async function adapterWithCallInFlight() {
    const stream = Object.assign(new EventEmitter(), {
      writeHead: jest.fn().mockReturnThis(),
      write: jest.fn().mockReturnValue(true),
      end: jest.fn(),
      writableEnded: false,
    });
    const adapter = Object.create(TransportSSEAdapter.prototype) as TransportSSEAdapter;
    const onDispose = jest.fn();
    const unregisterServer = jest.fn();
    Object.assign(adapter, {
      logger: { verbose: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      key: { type: 'sse', sessionId: 'session-1' },
      scope: { fullPath: '', metadata: {}, notifications: { unregisterServer } },
      onDispose,
    });
    const transport = adapter.createTransport('session-1', stream as never);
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
    return { adapter, transport, server, stream, onDispose, unregisterServer, signal: await handlerSignal };
  }

  it("ends the event stream and aborts the session's in-flight calls before a DELETE's destroy resolves", async () => {
    const { adapter, server, stream, onDispose, unregisterServer, signal } = await adapterWithCallInFlight();

    await adapter.destroy();
    stream.emit('close');
    await adapter.destroy();

    expect(signal.aborted).toBe(true);
    expect(stream.end).toHaveBeenCalledTimes(1);
    expect(onDispose).toHaveBeenCalledTimes(1);
    expect(unregisterServer.mock.calls).toEqual([['session-1', server]]);
  });

  it('leaves the calls and stream of a session dropped for a reason open', async () => {
    const { adapter, transport, stream, signal } = await adapterWithCallInFlight();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await adapter.destroy('the session moved to another node');

    expect(signal.aborted).toBe(false);
    expect(stream.end).not.toHaveBeenCalled();
    warn.mockRestore();
    await transport.close();
  });
});
