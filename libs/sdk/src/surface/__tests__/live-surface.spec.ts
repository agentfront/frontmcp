import type { EnabledOption, EnabledResolver, EnabledSource } from '../../common/metadata/enabled.metadata';
import { STATELESS_SESSION_ID } from '../../transport/transport.types';
import { LiveSurface, surfaceHash, type LiveSurfaceOptions, type LiveSurfaceScope } from '../live-surface';

class TestSource implements EnabledSource {
  readonly listeners = new Set<() => void>();
  value = true;

  get(): boolean {
    return this.value;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  flip(): void {
    this.value = !this.value;
    for (const listener of [...this.listeners]) listener();
  }
}

class TestRegistry {
  entries: Array<{ name?: string; isTemplate?: boolean; metadata: { enabled?: EnabledOption } }> = [];
  readonly notifyListChanged = jest.fn(() => this.emit());
  private readonly listeners = new Set<() => void>();

  listAllInstances() {
    return this.entries;
  }

  subscribe(_options: { immediate?: boolean }, listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

function testScope(connected: (sessionId: string) => boolean = () => true, enabled?: EnabledResolver) {
  return {
    metadata: { enabled },
    tools: new TestRegistry(),
    resources: new TestRegistry(),
    prompts: new TestRegistry(),
    notifications: {
      sendNotificationToSession: jest.fn(),
      getRegisteredServer: jest.fn((sessionId: string) => (connected(sessionId) ? {} : undefined)),
    },
    logger: { warn: jest.fn() },
  };
}

function surfaceOf(scope: ReturnType<typeof testScope>, options?: LiveSurfaceOptions) {
  return new LiveSurface(scope as unknown as LiveSurfaceScope, options);
}

describe('LiveSurface', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  describe('list_changed', () => {
    it("announces a change of an entry's source as one list_changed of its kind per window", () => {
      const scope = testScope();
      const source = new TestSource();
      scope.tools.entries = [{ metadata: { enabled: source } }, { metadata: { enabled: true } }];
      const surface = surfaceOf(scope, { windowMs: 100 });
      surface.start();

      source.flip();
      source.flip();
      source.flip();
      expect(scope.tools.notifyListChanged).not.toHaveBeenCalled();

      jest.advanceTimersByTime(100);
      expect(scope.tools.notifyListChanged).toHaveBeenCalledTimes(1);

      source.flip();
      jest.advanceTimersByTime(100);
      expect(scope.tools.notifyListChanged).toHaveBeenCalledTimes(2);
      expect(scope.resources.notifyListChanged).not.toHaveBeenCalled();
      surface.stop();
    });

    it('announces each kind on its own', () => {
      const scope = testScope();
      const shared = new TestSource();
      scope.resources.entries = [{ metadata: { enabled: shared } }];
      scope.prompts.entries = [{ metadata: { enabled: shared } }];
      const surface = surfaceOf(scope, { windowMs: 50 });
      surface.start();

      shared.flip();
      jest.advanceTimersByTime(50);

      expect(scope.resources.notifyListChanged).toHaveBeenCalledTimes(1);
      expect(scope.prompts.notifyListChanged).toHaveBeenCalledTimes(1);
      expect(scope.tools.notifyListChanged).not.toHaveBeenCalled();
      surface.stop();
    });

    it('subscribes once to a source several entries share', () => {
      const scope = testScope();
      const shared = new TestSource();
      scope.tools.entries = [{ metadata: { enabled: shared } }, { metadata: { enabled: shared } }];
      const surface = surfaceOf(scope);
      surface.start();

      expect(shared.listeners.size).toBe(1);
      surface.stop();
    });

    it('follows the sources of entries added and removed while it runs', () => {
      const scope = testScope();
      const first = new TestSource();
      const added = new TestSource();
      scope.tools.entries = [{ metadata: { enabled: first } }];
      const surface = surfaceOf(scope);
      surface.start();

      scope.tools.entries = [{ metadata: { enabled: added } }];
      scope.tools.emit();

      expect(first.listeners.size).toBe(0);
      expect(added.listeners.size).toBe(1);
      surface.stop();
    });

    it('announces a change listChanged() is told about, coalesced with the others', () => {
      const scope = testScope();
      const surface = surfaceOf(scope, { windowMs: 100 });
      surface.start();

      surface.listChanged('prompts');
      surface.listChanged('prompts');
      jest.advanceTimersByTime(100);

      expect(scope.prompts.notifyListChanged).toHaveBeenCalledTimes(1);
      surface.stop();
    });

    it('lets go of every source and sends nothing more once stopped', () => {
      const scope = testScope();
      const source = new TestSource();
      scope.tools.entries = [{ metadata: { enabled: source } }];
      const surface = surfaceOf(scope, { windowMs: 100 });
      surface.start();

      source.flip();
      surface.stop();
      jest.advanceTimersByTime(100);
      surface.listChanged('tools');
      jest.advanceTimersByTime(100);

      expect(source.listeners.size).toBe(0);
      expect(scope.tools.notifyListChanged).not.toHaveBeenCalled();
    });

    it('logs a list change its registry fails to announce, and keeps going', () => {
      const scope = testScope();
      scope.tools.notifyListChanged.mockImplementationOnce(() => {
        throw new Error('a listener failed');
      });
      const surface = surfaceOf(scope, { windowMs: 10 });
      surface.start();

      surface.listChanged('tools');
      expect(() => jest.advanceTimersByTime(10)).not.toThrow();
      expect(scope.logger.warn).toHaveBeenCalledWith(expect.stringContaining('a listener failed'));

      surface.listChanged('tools');
      jest.advanceTimersByTime(10);
      expect(scope.tools.notifyListChanged).toHaveBeenCalledTimes(2);
      surface.stop();
    });

    it('logs a source that cannot be subscribed to, and keeps going', () => {
      const scope = testScope();
      const broken: EnabledSource = {
        get: () => true,
        subscribe: () => {
          throw new Error('no events here');
        },
      };
      scope.tools.entries = [{ metadata: { enabled: broken } }];
      const surface = surfaceOf(scope);

      expect(() => surface.start()).not.toThrow();
      expect(scope.logger.warn).toHaveBeenCalledWith(expect.stringContaining('no events here'));
      surface.stop();
    });
  });

  describe("the server's enabled", () => {
    it("gives an entry its own switch and the server's, and asks the server once per entry", () => {
      const mapped = new TestSource();
      const resolver = jest.fn<EnabledOption | undefined, Parameters<EnabledResolver>>((entry) =>
        entry.name === 'mapped' ? mapped : undefined,
      );
      const scope = testScope(undefined, resolver);
      const entry = { name: 'mapped', metadata: { enabled: true } };
      const other = { name: 'other', metadata: {} };
      const surface = surfaceOf(scope);

      expect(surface.enabledOf('tools', entry)).toEqual([true, mapped]);
      expect(surface.enabledOf('tools', entry)).toEqual([true, mapped]);
      expect(surface.enabledOf('tools', other)).toBeUndefined();
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(resolver).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'tool', name: 'mapped', fullName: 'mapped' }),
      );
    });

    it('tells the server a resource from a resource template, and a prompt', () => {
      const kinds: string[] = [];
      const surface = surfaceOf(
        testScope(undefined, (entry) => {
          kinds.push(entry.kind);
          return undefined;
        }),
      );

      surface.enabledOf('resources', { name: 'r', metadata: {} });
      surface.enabledOf('resources', { name: 't', isTemplate: true, metadata: {} });
      surface.enabledOf('prompts', { name: 'p', metadata: {} });

      expect(kinds).toEqual(['resource', 'resourceTemplate', 'prompt']);
    });

    it('turns off, and logs, an entry the server fails for or answers with something enabled does not take', () => {
      const scope = testScope(undefined, (entry) => {
        if (entry.name === 'throws') throw new Error('no card');
        return 7 as unknown as boolean;
      });
      const surface = surfaceOf(scope);

      expect(surface.enabledOf('tools', { name: 'throws', metadata: {} })).toEqual([undefined, false]);
      expect(surface.enabledOf('tools', { name: 'seven', metadata: {} })).toEqual([undefined, false]);
      expect(scope.logger.warn).toHaveBeenCalledWith(expect.stringContaining('no card'));
      expect(scope.logger.warn).toHaveBeenCalledWith(expect.stringContaining('tool "seven"'));
    });

    it('announces a change of a source the server maps an entry to', () => {
      const mapped = new TestSource();
      const scope = testScope(undefined, () => mapped);
      scope.prompts.entries = [{ name: 'p', metadata: {} }];
      const surface = surfaceOf(scope, { windowMs: 50 });
      surface.start();

      expect(mapped.listeners.size).toBe(1);
      mapped.flip();
      jest.advanceTimersByTime(50);

      expect(scope.prompts.notifyListChanged).toHaveBeenCalledTimes(1);
      surface.stop();
      expect(mapped.listeners.size).toBe(0);
    });
  });

  describe('the surface hash and stale lists', () => {
    it('hashes the names a session was shown, in any order', () => {
      expect(surfaceHash(['b', 'a'])).toBe(surfaceHash(['a', 'b']));
      expect(surfaceHash(['a', 'b'])).not.toBe(surfaceHash(['a']));
      expect(surfaceHash([])).toMatch(/^[0-9a-f]{16}$/);
    });

    describe('the key of the hash', () => {
      const before = process.env['MCP_SESSION_SECRET'];
      const hashWith = (secret: string | undefined, hash = surfaceHash) => {
        if (secret === undefined) delete process.env['MCP_SESSION_SECRET'];
        else process.env['MCP_SESSION_SECRET'] = secret;
        return hash(['a', 'b']);
      };
      /** `surfaceHash` as another process has it: the module loaded anew. */
      const ofAnotherProcess = () => {
        let hash!: typeof surfaceHash;
        jest.isolateModules(() => {
          hash = jest.requireActual<typeof import('../live-surface')>('../live-surface').surfaceHash;
        });
        return hash;
      };

      afterEach(() => {
        if (before === undefined) delete process.env['MCP_SESSION_SECRET'];
        else process.env['MCP_SESSION_SECRET'] = before;
      });

      it('is the same in every process with one MCP_SESSION_SECRET, and another with another secret', () => {
        const hash = hashWith('one-secret-of-this-deployment');

        expect(hashWith('one-secret-of-this-deployment', ofAnotherProcess())).toBe(hash);
        expect(hashWith('the-secret-of-another-deployment')).not.toBe(hash);
      });

      it.each([undefined, ' '])("is the process's own with MCP_SESSION_SECRET %j", (secret) => {
        const hash = hashWith(secret);

        expect(hashWith(secret)).toBe(hash);
        expect(hashWith(secret, ofAnotherProcess())).not.toBe(hash);
      });
    });

    it('finds a session stale once the tool list changed after it last listed', () => {
      const scope = testScope();
      const surface = surfaceOf(scope);
      surface.start();

      expect(surface.recordToolList('session-1', ['a', 'b'])).toBe(surfaceHash(['a', 'b']));
      expect(surface.isStale('session-1')).toBe(false);

      scope.tools.emit();

      expect(surface.isStale('session-1')).toBe(true);
      surface.recordToolList('session-1', ['a']);
      expect(surface.isStale('session-1')).toBe(false);
      surface.stop();
    });

    it('never finds stale a session that has not listed, or a call without a session', () => {
      const scope = testScope();
      const surface = surfaceOf(scope);
      surface.start();
      surface.recordToolList(undefined, ['a']);
      scope.tools.emit();

      expect(surface.isStale('never-listed')).toBe(false);
      expect(surface.isStale(undefined)).toBe(false);
      surface.stop();
    });

    it('tells whether the list a session was last shown named a tool, sharing one copy of each list (#1704)', () => {
      const scope = testScope();
      const surface = surfaceOf(scope);
      const hash = surface.recordToolList('session-1', ['echo', 'review_list']);
      surface.recordToolList('session-2', ['review_list', 'echo']);

      expect(surface.wasListed('session-1', 'review_list')).toBe(true);
      expect(surface.wasListed('session-2', 'no_such_tool')).toBe(false);
      expect(surface.wasListed('never-listed', 'echo')).toBeUndefined();
      expect(surface.wasListed(undefined, 'echo')).toBeUndefined();
      expect(surface.wasListedIn(hash, 'echo')).toBe(true);
      expect(surface.wasListedIn(surfaceHash(['elsewhere']), 'echo')).toBeUndefined();
    });

    it("remembers which of the latest lists each session was given, and not another session's", () => {
      const surface = surfaceOf(testScope());
      const older = surface.recordToolList('session-1', ['a', 'b']);
      const latest = surface.recordToolList('session-1', ['a']);
      const others = surface.recordToolList('session-2', ['a', 'b', 'c']);

      expect([surface.wasGiven('session-1', older), surface.wasGiven('session-1', latest)]).toEqual([true, true]);
      expect(surface.wasGiven('session-1', others)).toBe(false);
      expect(surface.wasGiven(undefined, latest)).toBe(false);
      expect(surface.wasListed('session-1', 'b')).toBe(false);
      for (let extra = 0; extra < 8; extra++) surface.recordToolList('session-1', [`y${extra}`]);
      expect(surface.wasGiven('session-1', older)).toBe(false);
    });

    it('remembers a bounded number of distinct lists, dropping the one listed least recently', () => {
      const scope = testScope();
      const surface = surfaceOf(scope, { maxLists: 1 });
      const first = surface.recordToolList('session-1', ['a']);
      surface.recordToolList('session-2', ['b']);

      expect(surface.wasListedIn(first, 'a')).toBeUndefined();
      expect(surface.wasListed('session-1', 'a')).toBeUndefined();
      expect(surface.wasListed('session-2', 'b')).toBe(true);
    });

    it('sends a stale session list_changed and answers it as current after that', () => {
      const scope = testScope();
      const surface = surfaceOf(scope);
      surface.start();
      surface.recordToolList('session-1', ['a']);
      scope.tools.emit();

      surface.refreshSession('session-1');

      expect(scope.notifications.sendNotificationToSession).toHaveBeenCalledWith(
        'session-1',
        'notifications/tools/list_changed',
      );
      expect(surface.isStale('session-1')).toBe(false);
      surface.stop();
    });

    it('sends nothing to a session that is not connected here', () => {
      const scope = testScope((sessionId) => sessionId !== 'on-another-process');
      const surface = surfaceOf(scope);

      surface.refreshSession('on-another-process');
      surface.refreshSession(STATELESS_SESSION_ID);

      expect(scope.notifications.sendNotificationToSession).not.toHaveBeenCalled();
    });

    it('remembers a bounded number of sessions, dropping the one that listed least recently', () => {
      const scope = testScope();
      const surface = surfaceOf(scope, { maxSessions: 2 });
      surface.start();
      surface.recordToolList('first', ['a']);
      surface.recordToolList('second', ['a']);
      surface.recordToolList('first', ['a']);
      surface.recordToolList('third', ['a']);
      scope.tools.emit();

      expect(surface.isStale('first')).toBe(true);
      expect(surface.isStale('second')).toBe(false);
      expect(surface.isStale('third')).toBe(true);
      surface.stop();
    });

    it('remembers only connected sessions, so per-request ids push none of them out', () => {
      const scope = testScope((sessionId) => sessionId !== 'anon:request-1' && sessionId !== 'anon:request-2');
      const surface = surfaceOf(scope, { maxSessions: 1 });
      surface.start();
      surface.recordToolList('connected', ['a']);
      surface.recordToolList('anon:request-1', ['a']);
      surface.recordToolList('anon:request-2', ['a']);
      surface.recordToolList(STATELESS_SESSION_ID, ['a']);
      scope.tools.emit();

      expect(surface.isStale('connected')).toBe(true);
      expect(surface.isStale('anon:request-2')).toBe(false);
      expect(surface.isStale(STATELESS_SESSION_ID)).toBe(false);
      surface.stop();
    });
  });
});
