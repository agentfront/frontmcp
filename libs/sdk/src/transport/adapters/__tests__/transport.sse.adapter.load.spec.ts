import 'reflect-metadata';

import { InternalMcpError } from '../../../errors';
import { streamLimitsOf } from '../../stream-limits';
import { RecreateableSSEServerTransport } from '../sse-transport';
import { loadSseTransport, TransportSSEAdapter } from '../transport.sse.adapter';

jest.mock('../sse-transport', () => ({
  RecreateableSSEServerTransport: jest.fn().mockImplementation(() => ({})),
}));

function makeAdapter(metadata: Record<string, unknown> = {}): TransportSSEAdapter {
  const adapter = Object.create(TransportSSEAdapter.prototype) as TransportSSEAdapter;
  Object.assign(adapter, {
    logger: { info: jest.fn(), verbose: jest.fn() },
    scope: { fullPath: '/mcp', metadata },
  });
  return adapter;
}

describe('TransportSSEAdapter loads its transport class on demand', () => {
  it('refuses to create a transport before loadSseTransport() loaded the class', () => {
    expect(() => makeAdapter().createTransport('session-1', {} as never)).toThrow(InternalMcpError);
    expect(RecreateableSSEServerTransport).not.toHaveBeenCalled();
  });

  it('creates and recreates transports with the loaded class', async () => {
    await loadSseTransport();
    const response = {} as never;

    makeAdapter().createTransport('session-1', response);
    makeAdapter().createTransportFromSession('session-2', response, 41);

    expect(RecreateableSSEServerTransport).toHaveBeenNthCalledWith(1, '/mcp/message', response, {
      sessionId: 'session-1',
      heartbeatMs: 15_000,
      limits: streamLimitsOf(undefined),
    });
    expect(RecreateableSSEServerTransport).toHaveBeenNthCalledWith(2, '/mcp/message', response, {
      sessionId: 'session-2',
      initialEventId: 41,
      heartbeatMs: 15_000,
      limits: streamLimitsOf(undefined),
    });
  });

  it('gives the stream the keep-alive interval of transport.sse.heartbeatMs', async () => {
    await loadSseTransport();
    const response = {} as never;

    makeAdapter({ transport: { sse: { heartbeatMs: false } } }).createTransport('session-3', response);

    expect(RecreateableSSEServerTransport).toHaveBeenLastCalledWith('/mcp/message', response, {
      sessionId: 'session-3',
      heartbeatMs: 0,
      limits: streamLimitsOf(undefined),
    });
  });

  it('gives the stream the limits of transport.sse', async () => {
    await loadSseTransport();
    const sse = { maxUnsentBytes: 1_000, stallTimeoutMs: false };

    makeAdapter({ transport: { sse } }).createTransport('session-4', {} as never);

    const limits = { ...streamLimitsOf(undefined), maxUnsentBytes: 1_000, stallTimeoutMs: 0 };
    expect(RecreateableSSEServerTransport).toHaveBeenLastCalledWith(
      '/mcp/message',
      expect.anything(),
      expect.objectContaining({ limits }),
    );
  });
});
