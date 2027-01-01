/**
 * TransportService releases sessions past their end of life, and keeps at most `transport.sessions.maxSessions` of
 * them, Streamable HTTP and legacy SSE together.
 */
import { createRequestStore } from '@frontmcp/utils';

import { SessionLimitReachedError } from '../../errors/transport.errors';
import { DEFAULT_SESSION_IDLE_TIMEOUT_MS } from '../session-idle-timeout';
import { DEFAULT_MAX_SESSIONS, TransportService } from '../transport.registry';

const openStreams = new Map<string, boolean>();
/** Sessions whose creation waits until its promise resolves. */
const creations = new Map<string, Promise<void>>();
/** The request the code runs in, and those the sessions were released in. */
const mockRequest = createRequestStore<string>();
const mockReleasedIn: Array<string | undefined> = [];

jest.mock('../transport.local', () => ({
  LocalTransporter: jest
    .fn()
    .mockImplementation((_scope, key: { sessionId: string }, _res, onDispose?: () => void) => ({
      type: 'streamable-http',
      ready: async () => creations.get(key.sessionId),
      destroy: jest.fn().mockImplementation(async () => {
        mockReleasedIn.push(mockRequest.getStore());
        onDispose?.();
      }),
      markAsInitialized: jest.fn(),
      get hasOpenStreams() {
        return openStreams.get(key.sessionId) ?? false;
      },
    })),
}));
jest.mock('../adapters/transport.streamable-http.adapter', () => ({
  ...jest.requireActual('../adapters/transport.streamable-http.adapter'),
  loadStreamableHttpTransport: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../adapters/transport.sse.adapter', () => ({ loadSseTransport: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../flows/handle.streamable-http.flow', () => ({}));
jest.mock('../flows/handle.sse.flow', () => ({}));
jest.mock('../flows/handle.stateless-http.flow', () => ({}));

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), verbose: jest.fn(), debug: jest.fn() };

function serviceWith(sessions?: Record<string, unknown>): TransportService {
  const scope = {
    logger: { ...logger, child: () => logger },
    registryFlows: jest.fn().mockResolvedValue(undefined),
    notifications: { registerServer: jest.fn(), unregisterServer: jest.fn(), isSessionTerminated: () => false },
    metadata: { transport: { sessions } },
  };
  return new TransportService(scope as never, false);
}

const response = { setHeader: jest.fn(), write: jest.fn(), end: jest.fn() } as never;

const storedSession = (id: string) =>
  ({
    session: { id, authorizationId: 'hash', protocol: 'streamable-http', createdAt: Date.now() },
    authorizationId: 'hash',
    createdAt: Date.now(),
    lastAccessedAt: Date.now(),
    initialized: true,
  }) as never;

describe('TransportService session limits', () => {
  let service: TransportService;

  beforeEach(() => {
    openStreams.clear();
    creations.clear();
  });
  afterEach(async () => {
    jest.useRealTimers();
    await service?.destroy();
  });

  it('defaults to a 30 minute idle timeout and 10000 sessions', () => {
    expect(DEFAULT_SESSION_IDLE_TIMEOUT_MS).toBe(30 * 60 * 1000);
    expect(DEFAULT_MAX_SESSIONS).toBe(10_000);
  });

  it('counts legacy SSE sessions with the Streamable HTTP ones', async () => {
    service = serviceWith({ maxSessions: 2 });
    openStreams.set('sse-1', true).set('sse-2', true);
    await service.createTransporter('sse', 'token', 'sse-1', response);
    await service.createTransporter('streamable-http', 'token', 'http', response);
    expect(service.sessionCount).toBe(2);

    await service.createTransporter('sse', 'token', 'sse-2', response);
    expect(service.sessionCount).toBe(2);
    expect(service.hasLocalTransporter('streamable-http', 'token', 'http')).toBe(false);

    await expect(service.createTransporter('sse', 'token', 'sse-3', response)).rejects.toThrow(
      SessionLimitReachedError,
    );
    await expect(service.createTransporter('streamable-http', 'token', 'http-2', response)).rejects.toThrow(
      SessionLimitReachedError,
    );
  });

  it('releases a session whose id expired', async () => {
    service = serviceWith();
    await service.createTransporter('streamable-http', 'token', 'expiring', response);
    await service.createTransporter('streamable-http', 'token', 'lasting', response);
    service.setSessionExpiry('streamable-http', 'token', 'expiring', Date.now() + 1_000);

    expect(await service.releaseStaleSessions(Date.now() + 2_000)).toBe(1);
    expect(service.hasLocalTransporter('streamable-http', 'token', 'expiring')).toBe(false);
    expect(service.hasLocalTransporter('streamable-http', 'token', 'lasting')).toBe(true);
    expect(service.sessionCount).toBe(1);
  });

  it('releases an idle session only when no request or stream of it is open', async () => {
    service = serviceWith({ idleTimeoutMs: 1_000 });
    await service.createTransporter('streamable-http', 'token', 'listening', response);
    await service.createTransporter('streamable-http', 'token', 'idle', response);
    openStreams.set('listening', true);

    expect(await service.releaseStaleSessions(Date.now() + 5_000)).toBe(1);
    expect(service.hasLocalTransporter('streamable-http', 'token', 'listening')).toBe(true);
    expect(service.hasLocalTransporter('streamable-http', 'token', 'idle')).toBe(false);
  });

  it('counts a request on a session as use', async () => {
    service = serviceWith({ idleTimeoutMs: 1_000 });
    await service.createTransporter('streamable-http', 'token', 'used', response);
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 900);
    await service.getTransporter('streamable-http', 'token', 'used');
    jest.restoreAllMocks();

    expect(await service.releaseStaleSessions(now + 1_500)).toBe(0);
  });

  it('releases a session outside the request that needs its place', async () => {
    service = serviceWith({ maxSessions: 1 });
    await service.createTransporter('streamable-http', 'token', 'unused', response);
    mockReleasedIn.length = 0;

    await mockRequest.run('request', () => service.createTransporter('streamable-http', 'token', 'next', response));

    expect(service.hasLocalTransporter('streamable-http', 'token', 'next')).toBe(true);
    expect(mockReleasedIn).toEqual([undefined]);
  });

  it('answers SessionLimitReachedError when every session has a stream open', async () => {
    service = serviceWith({ maxSessions: 1 });
    await service.createTransporter('streamable-http', 'token', 'streaming', response);
    openStreams.set('streaming', true);

    await expect(service.createTransporter('streamable-http', 'token', 'next', response)).rejects.toBeInstanceOf(
      SessionLimitReachedError,
    );
    expect(new SessionLimitReachedError(1).statusCode).toBe(503);
  });

  describe('with several holders', () => {
    const open = (id: string, holder: string) =>
      service.createTransporter('streamable-http', `token-${id}`, id, response, holder);
    const held = () =>
      ['a1', 'a2', 'a3', 'b1', 'b2', 'b3', 'c1'].filter((id) =>
        service.hasLocalTransporter('streamable-http', `token-${id}`, id),
      );

    it('releases the session unused the longest of the one who holds the most', async () => {
      service = serviceWith({ maxSessions: 3 });
      await open('b1', 'b');
      await open('a1', 'a');
      await open('a2', 'a');

      await open('a3', 'a');
      expect(held()).toEqual(['a2', 'a3', 'b1']);

      await open('b2', 'b');
      expect(held()).toEqual(['a3', 'b1', 'b2']);
    });

    it('releases one of whoever holds the most, also when only another has an unused one', async () => {
      service = serviceWith({ maxSessions: 4 });
      for (const id of ['a1', 'a2', 'a3']) {
        await open(id, 'a');
        openStreams.set(id, true);
      }
      await open('b1', 'b');

      await open('c1', 'c');
      expect(held()).toEqual(['a2', 'a3', 'b1', 'c1']);
    });

    it('releases a session of the one who opens it when nobody holds more', async () => {
      service = serviceWith({ maxSessions: 4 });
      for (const id of ['a1', 'a2']) await open(id, 'a');
      for (const id of ['b1', 'b2']) await open(id, 'b');

      await open('b3', 'b');
      expect(held()).toEqual(['a1', 'a2', 'b2', 'b3']);
    });

    it('counts a session that is still being created for the one who opens it', async () => {
      service = serviceWith({ maxSessions: 3 });
      await open('a1', 'a');
      await open('b1', 'b');
      let created: () => void = () => undefined;
      creations.set('b2', new Promise((resolve) => (created = resolve)));
      const creating = open('b2', 'b');

      await open('c1', 'c');
      created();
      await creating;
      expect(held()).toEqual(['a1', 'b2', 'c1']);
    });

    it('releases a session in use only to even out what two hold', async () => {
      service = serviceWith({ maxSessions: 3 });
      for (const id of ['a1', 'a2', 'a3']) {
        await open(id, 'a');
        openStreams.set(id, true);
      }

      await open('b1', 'b');
      expect(held()).toEqual(['a2', 'a3', 'b1']);

      openStreams.set('b1', true);
      await expect(open('b2', 'b')).rejects.toBeInstanceOf(SessionLimitReachedError);
      await expect(open('a1', 'a')).rejects.toBeInstanceOf(SessionLimitReachedError);
      expect(held()).toEqual(['a2', 'a3', 'b1']);
    });
  });

  it('keeps concurrent new sessions within maxSessions', async () => {
    service = serviceWith({ maxSessions: 1 });

    const created = await Promise.allSettled([
      service.createTransporter('streamable-http', 'token', 'first', response),
      service.createTransporter('streamable-http', 'token', 'second', response),
    ]);

    expect(created.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    expect((created[1] as PromiseRejectedResult).reason).toBeInstanceOf(SessionLimitReachedError);
    expect(service.sessionCount).toBe(1);
  });

  it('keeps restored sessions within maxSessions, releasing the one unused the longest', async () => {
    service = serviceWith({ maxSessions: 1 });
    await service.recreateTransporter(
      'streamable-http',
      'token',
      'restored-first',
      storedSession('restored-first'),
      response,
    );
    await service.recreateTransporter(
      'streamable-http',
      'token',
      'restored-second',
      storedSession('restored-second'),
      response,
    );

    expect(service.sessionCount).toBe(1);
    expect(service.hasLocalTransporter('streamable-http', 'token', 'restored-first')).toBe(false);
    expect(service.hasLocalTransporter('streamable-http', 'token', 'restored-second')).toBe(true);
  });

  it('counts the idle timeout from the close of a session stream', async () => {
    service = serviceWith({ idleTimeoutMs: 1_000 });
    await service.createTransporter('streamable-http', 'token', 'streamed', response);
    const now = Date.now();
    openStreams.set('streamed', true);
    expect(await service.releaseStaleSessions(now + 5_000)).toBe(0);

    openStreams.set('streamed', false);
    expect(await service.releaseStaleSessions(now + 5_500)).toBe(0);
    expect(await service.releaseStaleSessions(now + 6_600)).toBe(1);
  });

  it('releases a session whose id expired while idleTimeoutMs is off', async () => {
    jest.useFakeTimers({ now: Date.now() });
    service = serviceWith({ idleTimeoutMs: false });
    await service.createTransporter('streamable-http', 'token', 'expiring', response);
    service.setSessionExpiry('streamable-http', 'token', 'expiring', Date.now() + 1_000);

    await jest.advanceTimersByTimeAsync(61_000);

    expect(service.hasLocalTransporter('streamable-http', 'token', 'expiring')).toBe(false);
  });
});
