/**
 * @file notification.terminate.spec.ts
 * @description Tests for NotificationService session termination and cleanup.
 *
 * Verifies that terminateSession:
 * - Unregisters the server (cleans subscriptions, log levels)
 * - Calls providers.cleanupSession to prevent memory leaks
 * - Adds to terminated sessions set with LRU eviction
 * - Returns correct wasRegistered boolean
 */

import { NotificationService } from '../notification.service';

// Minimal mock for McpServer
const createMockServer = () =>
  ({
    notification: jest.fn(),
    request: jest.fn(),
  }) as never;

// Minimal mock scope for NotificationService constructor
function createMockScope() {
  return {
    logger: {
      verbose: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      child: jest.fn().mockReturnValue({
        verbose: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      }),
    },
    providers: {
      cleanupSession: jest.fn(),
    },
    resources: { subscribe: jest.fn().mockReturnValue(() => {}) },
    tools: { subscribe: jest.fn().mockReturnValue(() => {}) },
    prompts: { subscribe: jest.fn().mockReturnValue(() => {}) },
  };
}

describe('NotificationService - terminateSession', () => {
  let service: NotificationService;
  let mockScope: ReturnType<typeof createMockScope>;

  beforeEach(() => {
    mockScope = createMockScope();
    service = new NotificationService(mockScope as never);
  });

  describe('cleanup side effects', () => {
    it('should call providers.cleanupSession with the session ID', () => {
      service.terminateSession('session-abc');

      expect(mockScope.providers.cleanupSession).toHaveBeenCalledWith('session-abc');
    });

    it('should call providers.cleanupSession even for unregistered sessions', () => {
      // Session was never registered via registerServer
      service.terminateSession('never-registered');

      expect(mockScope.providers.cleanupSession).toHaveBeenCalledWith('never-registered');
    });

    it('should unregister server when terminating registered session', () => {
      service.registerServer('session-xyz', createMockServer());

      const wasRegistered = service.terminateSession('session-xyz');

      expect(wasRegistered).toBe(true);
    });

    it('should return false for unregistered session', () => {
      const wasRegistered = service.terminateSession('not-registered');

      expect(wasRegistered).toBe(false);
    });
  });

  describe('terminated sessions set', () => {
    it('should mark session as terminated after terminateSession', () => {
      expect(service.isSessionTerminated('session-1')).toBe(false);

      service.terminateSession('session-1');

      expect(service.isSessionTerminated('session-1')).toBe(true);
    });

    it('should track multiple terminated sessions', () => {
      service.terminateSession('session-a');
      service.terminateSession('session-b');
      service.terminateSession('session-c');

      expect(service.isSessionTerminated('session-a')).toBe(true);
      expect(service.isSessionTerminated('session-b')).toBe(true);
      expect(service.isSessionTerminated('session-c')).toBe(true);
      expect(service.isSessionTerminated('session-d')).toBe(false);
    });

    it('should add unregistered sessions to terminated set', () => {
      // Even unregistered sessions should be tracked to prevent future use
      service.terminateSession('unknown-session');

      expect(service.isSessionTerminated('unknown-session')).toBe(true);
    });

    it('should be idempotent - terminating same session twice', () => {
      service.registerServer('session-dup', createMockServer());

      const first = service.terminateSession('session-dup');
      const second = service.terminateSession('session-dup');

      expect(first).toBe(true);
      expect(second).toBe(false); // Already unregistered
      expect(service.isSessionTerminated('session-dup')).toBe(true);
    });
  });

  describe('sessions a DELETE ended', () => {
    it('records an end only for a terminated session', () => {
      service.markSessionEnded('never-terminated');
      expect(service.isSessionEnded('never-terminated')).toBe(false);

      service.terminateSession('ended-session');
      expect(service.isSessionEnded('ended-session')).toBe(false);
      service.markSessionEnded('ended-session');
      expect(service.isSessionEnded('ended-session')).toBe(true);
    });

    it('forgets the end when the session is re-initialized', () => {
      service.terminateSession('reinit-session');
      service.markSessionEnded('reinit-session');

      service.unmarkTerminated('reinit-session');

      expect(service.isSessionTerminated('reinit-session')).toBe(false);
      expect(service.isSessionEnded('reinit-session')).toBe(false);
    });

    it('records the end only for the termination it names', () => {
      expect(service.terminationEpoch('epoch-session')).toBeUndefined();
      service.terminateSession('epoch-session');
      const first = service.terminationEpoch('epoch-session');
      service.unmarkTerminated('epoch-session');
      expect(service.terminationEpoch('epoch-session')).toBeUndefined();
      service.terminateSession('epoch-session');
      const second = service.terminationEpoch('epoch-session');

      expect(second).not.toBe(first);
      service.markSessionEnded('epoch-session', first);
      expect(service.isSessionEnded('epoch-session')).toBe(false);
      service.markSessionEnded('epoch-session', second);
      expect(service.isSessionEnded('epoch-session')).toBe(true);
    });

    it('records the end without an epoch, as before', () => {
      service.terminateSession('plain-session');
      service.markSessionEnded('plain-session');
      expect(service.isSessionEnded('plain-session')).toBe(true);
    });

    it('evicts the end with its terminated session', () => {
      service = new NotificationService(mockScope as never, { maxTerminatedSessions: 2 });
      for (const id of ['end-0', 'end-1', 'end-2']) {
        service.terminateSession(id);
        service.markSessionEnded(id);
      }

      expect(service.isSessionEnded('end-0')).toBe(false);
      expect(service.isSessionEnded('end-2')).toBe(true);
    });
  });

  describe('LRU eviction', () => {
    it('should evict oldest terminated session when exceeding max', () => {
      service = new NotificationService(mockScope as never, { maxTerminatedSessions: 10 });

      const sessions = Array.from({ length: 11 }, (_, i) => `evict-session-${i}`);
      for (const s of sessions) {
        service.terminateSession(s);
      }

      expect(service.isSessionTerminated('evict-session-0')).toBe(false);
      expect(service.isSessionTerminated('evict-session-10')).toBe(true);
    });

    it('should call providers.cleanupSession for every terminated session', () => {
      service.terminateSession('s1');
      service.terminateSession('s2');
      service.terminateSession('s3');

      expect(mockScope.providers.cleanupSession).toHaveBeenCalledTimes(3);
      expect(mockScope.providers.cleanupSession).toHaveBeenCalledWith('s1');
      expect(mockScope.providers.cleanupSession).toHaveBeenCalledWith('s2');
      expect(mockScope.providers.cleanupSession).toHaveBeenCalledWith('s3');
    });
  });

  describe('subscription and log level cleanup', () => {
    it('should not leave orphaned subscriptions after termination', () => {
      service.registerServer('sub-session', createMockServer());
      service.terminateSession('sub-session');

      // Registering again should work without "already registered" warning
      service.registerServer('sub-session', createMockServer());

      // The warn mock should not have been called (no "already registered")
      const childLogger = mockScope.logger.child.mock.results[0]?.value;
      const warnCalls = childLogger?.warn?.mock?.calls ?? [];
      const alreadyRegisteredCalls = warnCalls.filter(
        (call: unknown[]) => typeof call[0] === 'string' && call[0].includes('already registered'),
      );
      expect(alreadyRegisteredCalls.length).toBe(0);
    });
  });
});

describe('NotificationService - session end hooks', () => {
  it('runs the providers onSessionEnd hooks for the session it terminates', async () => {
    const mockScope = createMockScope();
    const runSessionEndHooks = jest.fn().mockResolvedValue(undefined);
    (mockScope.providers as Record<string, unknown>)['runSessionEndHooks'] = runSessionEndHooks;
    const service = new NotificationService(mockScope as never);

    service.terminateSession('session-ended');
    await service.sessionEndSettled('session-ended');

    expect(runSessionEndHooks).toHaveBeenCalledWith('session-ended', expect.anything());
  });

  it('settles only once the hooks have run', async () => {
    const mockScope = createMockScope();
    let finish: () => void = () => undefined;
    const running = new Promise<void>((resolve) => (finish = resolve));
    (mockScope.providers as Record<string, unknown>)['runSessionEndHooks'] = jest.fn(() => running);
    const service = new NotificationService(mockScope as never);

    service.terminateSession('session-slow');
    let settled = false;
    const waiting = service.sessionEndSettled('session-slow').then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);

    finish();
    await waiting;
    expect(settled).toBe(true);
  });

  it('settles at once for a session with no hooks running', async () => {
    const service = new NotificationService(createMockScope() as never);

    await expect(service.sessionEndSettled('never-ended')).resolves.toBeUndefined();
  });

  /** A service whose hooks run until `finish(sessionId)`, and the sessions they started for. */
  function withHooks() {
    const started: string[] = [];
    const finishers = new Map<string, () => void>();
    const mockScope = createMockScope();
    (mockScope.providers as Record<string, unknown>)['runSessionEndHooks'] = jest.fn((sessionId: string) => {
      started.push(sessionId);
      return new Promise<void>((resolve) => finishers.set(sessionId, resolve));
    });
    const service = new NotificationService(mockScope as never);
    return { service, started, finish: (sessionId: string) => finishers.get(sessionId)?.() };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  it('runs the hooks once for a session that ends twice, and again once it was opened again', async () => {
    const { service, started, finish } = withHooks();

    service.terminateSession('session-a');
    service.terminateSession('session-a', { inTurn: true });
    await settle();
    expect(started).toEqual(['session-a']);

    finish('session-a');
    service.unmarkTerminated('session-a');
    service.terminateSession('session-a', { inTurn: true });
    await settle();
    expect(started).toEqual(['session-a', 'session-a']);
  });

  it('runs no hook for a session that never began, and still releases what is kept for its id', async () => {
    const { service, started } = withHooks();
    service.registerServer('session-a', createMockServer());

    expect(service.terminateSession('session-a', { hasBegun: false })).toBe(true);
    await settle();

    expect(started).toEqual([]);
    expect(service.isSessionTerminated('session-a')).toBe(true);
  });

  it('runs the hooks of sessions ended in turn ten at a time, and those of a DELETE at once', async () => {
    const { service, started, finish } = withHooks();
    const ids = Array.from({ length: 25 }, (_, index) => `session-${index}`);

    for (const id of ids) service.terminateSession(id, { inTurn: true });
    await settle();
    expect(started).toEqual(ids.slice(0, 10));

    service.terminateSession('deleted');
    await settle();
    expect(started).toContain('deleted');

    finish('session-3');
    await settle();
    expect(started).toContain('session-13');
    expect(started).toHaveLength(12);
  });

  it('ends a session its connection left, unless another connection has it', async () => {
    const { service, started } = withHooks();
    const [first, second] = [createMockServer(), createMockServer()];
    service.enterSession('shared', first, {} as never);
    service.enterSession('shared', second, {} as never);

    service.leaveSession('shared', first);
    await service.endLeftSession('shared');
    expect(started).toEqual([]);

    service.leaveSession('shared', second);
    void service.endLeftSession('shared');
    await settle();
    expect(started).toEqual(['shared']);
  });

  it('settles even when the hooks fail', async () => {
    const mockScope = createMockScope();
    (mockScope.providers as Record<string, unknown>)['runSessionEndHooks'] = jest
      .fn()
      .mockRejectedValue(new Error('down'));
    const service = new NotificationService(mockScope as never);

    service.terminateSession('session-failing');

    await expect(service.sessionEndSettled('session-failing')).resolves.toBeUndefined();
  });
});
