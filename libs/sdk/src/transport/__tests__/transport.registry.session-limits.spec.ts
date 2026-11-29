/**
 * TransportService releases Streamable HTTP sessions past their end of life, and keeps at most
 * `transport.sessions.maxSessions` of them.
 */
import { SessionLimitReachedError } from '../../errors/transport.errors';
import { DEFAULT_MAX_SESSIONS, DEFAULT_SESSION_IDLE_TIMEOUT_MS, TransportService } from '../transport.registry';

const openStreams = new Map<string, boolean>();

jest.mock('../transport.local', () => ({
  LocalTransporter: jest
    .fn()
    .mockImplementation((_scope, key: { sessionId: string }, _res, onDispose?: () => void) => ({
      type: 'streamable-http',
      ready: jest.fn().mockResolvedValue(undefined),
      destroy: jest.fn().mockImplementation(async () => onDispose?.()),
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

  beforeEach(() => openStreams.clear());
  afterEach(async () => {
    jest.useRealTimers();
    await service?.destroy();
  });

  it('defaults to a 30 minute idle timeout and 10000 sessions', () => {
    expect(DEFAULT_SESSION_IDLE_TIMEOUT_MS).toBe(30 * 60 * 1000);
    expect(DEFAULT_MAX_SESSIONS).toBe(10_000);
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

  it('answers SessionLimitReachedError when every session has a stream open', async () => {
    service = serviceWith({ maxSessions: 1 });
    await service.createTransporter('streamable-http', 'token', 'streaming', response);
    openStreams.set('streaming', true);

    await expect(service.createTransporter('streamable-http', 'token', 'next', response)).rejects.toBeInstanceOf(
      SessionLimitReachedError,
    );
    expect(new SessionLimitReachedError(1).statusCode).toBe(503);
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
