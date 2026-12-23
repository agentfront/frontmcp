import {
  ConcurrencyLimitError,
  createGuardManager,
  GuardStorageUnavailableError,
  QueueTimeoutError,
  resolvePartitionKey,
  type GuardConfig,
  type GuardManager,
} from '@frontmcp/guard';

import { FlowControl } from '../../interfaces/flow.interface';
import {
  acquireConcurrencySlots,
  buildPartitionContext,
  enforceGlobalRateLimit,
  partitionsByIdentity,
} from '../guard.utils';

describe('buildPartitionContext', () => {
  it('keeps the grant entry of a workload principal', () => {
    const workload = {
      kind: 'machine',
      sub: 'wag:acme-agents:agent-7',
      workload: { issuer: 'https://wip.example.com', subject: 'agent-7', entry: 'acme-agents' },
    };
    const context = buildPartitionContext({
      sessionId: 'session-1',
      authInfo: { clientId: 'wag:acme-agents:agent-7', extra: { sessionId: 'session-1', principal: workload } },
    });
    const person = buildPartitionContext({
      sessionId: 'session-2',
      authInfo: { clientId: 'dana', extra: { sessionId: 'session-2', principal: { kind: 'person', sub: 'dana' } } },
    });

    expect(context?.grantEntry).toBe('acme-agents');
    expect(person).not.toHaveProperty('grantEntry');
    expect(partitionsByIdentity('grantEntry')).toBe(true);
  });

  it('keeps a session the server verified, and the signed-in user', () => {
    const context = buildPartitionContext({
      sessionId: 'session-1',
      metadata: { clientIp: '203.0.113.9' },
      authInfo: { clientId: 'user-1', extra: { sessionId: 'session-1' } },
    });

    expect(context).toEqual({ sessionId: 'session-1', clientIp: '203.0.113.9', userId: 'user-1' });
  });

  it('keeps a session established by the server itself', () => {
    const context = buildPartitionContext({ sessionId: 'direct:1f2e', authInfo: { sessionId: 'direct:1f2e' } });

    expect(context?.sessionId).toBe('direct:1f2e');
  });

  it('does not key on a session id the server did not verify', () => {
    const unverified = buildPartitionContext({ sessionId: 'forged-1', authInfo: { clientId: 'user-1' } });
    const replaced = buildPartitionContext({
      sessionId: 'forged-2',
      authInfo: { clientId: 'anon:3c4d', extra: { sessionId: 'minted-session' } },
    });

    expect(unverified?.sessionId).toBe('user:user-1');
    expect(replaced?.sessionId).toBe('anonymous');
  });

  it('keys a per-request placeholder session by the signed-in user', () => {
    const context = buildPartitionContext({ sessionId: 'anon:1f2e', authInfo: { clientId: 'user-1' } });

    expect(context?.sessionId).toBe('user:user-1');
  });

  it('puts anonymous callers without a session in one shared partition, with no user id', () => {
    const context = buildPartitionContext({ sessionId: 'anon:1f2e', authInfo: { clientId: 'anon:3c4d' } });

    expect(context).toEqual({ sessionId: 'anonymous', clientIp: undefined, userId: undefined });
  });

  it("adds the caller's tenant only when its auth info carries one (#1630)", () => {
    const withTenant = buildPartitionContext({
      sessionId: 's',
      authInfo: { clientId: 'user-1', extra: { tenant: 'acme' } },
    });
    const without = buildPartitionContext({ sessionId: 's', authInfo: { clientId: 'user-1' } });

    expect(withTenant?.tenant).toBe('acme');
    expect(withTenant?.sessionId).toBe(resolvePartitionKey('caller', withTenant));
    expect(without).toEqual({ sessionId: 'user:user-1', clientIp: undefined, userId: 'user-1' });
    expect(without).not.toHaveProperty('tenant');
  });

  describe('a user of another issuer', () => {
    const PARTNER_ISSUER = 'https://partner.example';
    const PARTNER_USER = 'issuer-principal:https%3A%2F%2Fpartner.example:user-1';
    const ownUser = { sessionId: 'anon:1', authInfo: { clientId: 'user-1' } };
    const partnerUser = {
      sessionId: 'anon:2',
      authInfo: { clientId: 'user-1', extra: { principalIssuer: PARTNER_ISSUER } },
    };

    it("is named by issuer and subject, while the server's own user keeps its subject", () => {
      expect(buildPartitionContext(ownUser)).toEqual({
        sessionId: 'user:user-1',
        clientIp: undefined,
        userId: 'user-1',
      });
      expect(buildPartitionContext(partnerUser)).toEqual({
        sessionId: `user:${PARTNER_USER}`,
        clientIp: undefined,
        userId: PARTNER_USER,
      });
    });

    it("is counted apart from the same subject of the server's own issuer under userId, ip and session", () => {
      for (const partitionBy of ['userId', 'ip', 'session'] as const) {
        expect(resolvePartitionKey(partitionBy, buildPartitionContext(partnerUser))).not.toBe(
          resolvePartitionKey(partitionBy, buildPartitionContext(ownUser)),
        );
      }
    });

    it('is counted apart from an own-issuer subject spelled like its id', () => {
      const spelledLikePartner = buildPartitionContext({ sessionId: 'anon:3', authInfo: { clientId: PARTNER_USER } });

      expect(spelledLikePartner?.userId).toBe(`principal:${PARTNER_USER}`);
      expect(resolvePartitionKey('userId', spelledLikePartner)).not.toBe(
        resolvePartitionKey('userId', buildPartitionContext(partnerUser)),
      );
    });

    it('keeps its tenant beside its id', () => {
      const withTenant = buildPartitionContext({
        sessionId: 'anon:4',
        authInfo: { clientId: 'user-1', extra: { principalIssuer: PARTNER_ISSUER, tenant: 'acme' } },
      });

      expect(withTenant).toMatchObject({ userId: PARTNER_USER, tenant: 'acme' });
    });
  });

  it("names an own user with the issuer of the app's sign-in on a server with several", () => {
    const caller = {
      sessionId: 'anon:5',
      authInfo: { clientId: 'user-1', extra: { signInIssuer: 'https://desk.example' } },
    };

    expect(buildPartitionContext(caller)?.userId).toBe('issuer-principal:https%3A%2F%2Fdesk.example:user-1');
  });

  it('returns undefined without a request context', () => {
    expect(buildPartitionContext(undefined)).toBeUndefined();
  });
});

describe('partitionsByIdentity', () => {
  it('is true for session, user, tenant and custom partitions', () => {
    expect([
      partitionsByIdentity('session'),
      partitionsByIdentity('userId'),
      partitionsByIdentity('tenant'),
      partitionsByIdentity(() => 'key'),
    ]).toEqual([true, true, true, true]);
  });

  it('is false for ip and global partitions', () => {
    expect([partitionsByIdentity('ip'), partitionsByIdentity('global'), partitionsByIdentity(undefined)]).toEqual([
      false,
      false,
      false,
    ]);
  });
});

describe('acquireConcurrencySlots', () => {
  const managerWith = (config: Partial<GuardConfig>) => createGuardManager({ config: { enabled: true, ...config } });

  it('returns no ticket when no limit applies', async () => {
    const manager = await managerWith({});

    await expect(acquireConcurrencySlots(manager, 'tool', undefined, undefined)).resolves.toBeUndefined();
  });

  it('applies throttle.defaultConcurrency to an entity without its own limit', async () => {
    const manager = await managerWith({ defaultConcurrency: { maxConcurrent: 1 } });

    const first = await acquireConcurrencySlots(manager, 'tool', undefined, undefined);

    await expect(acquireConcurrencySlots(manager, 'tool', undefined, undefined)).rejects.toThrow(ConcurrencyLimitError);
    await first?.release();
    await expect(acquireConcurrencySlots(manager, 'tool', undefined, undefined)).resolves.toBeDefined();
  });

  it('shares throttle.globalConcurrency across entities, and one ticket releases both slots', async () => {
    const manager = await managerWith({ globalConcurrency: { maxConcurrent: 1 } });

    const first = await acquireConcurrencySlots(manager, 'tool-a', { maxConcurrent: 5 }, undefined);

    await expect(acquireConcurrencySlots(manager, 'tool-b', undefined, undefined)).rejects.toThrow(
      ConcurrencyLimitError,
    );
    await first?.release();
    await expect(acquireConcurrencySlots(manager, 'tool-b', undefined, undefined)).resolves.toBeDefined();
  });

  it('gives the global slot back when the entity limit is full', async () => {
    const manager = await managerWith({ globalConcurrency: { maxConcurrent: 2 } });
    await acquireConcurrencySlots(manager, 'tool-a', { maxConcurrent: 1 }, undefined);

    await expect(acquireConcurrencySlots(manager, 'tool-a', { maxConcurrent: 1 }, undefined)).rejects.toThrow(
      ConcurrencyLimitError,
    );

    await expect(acquireConcurrencySlots(manager, 'tool-b', undefined, undefined)).resolves.toBeDefined();
  });

  it('gives the global slot back when releasing the entity slot fails', async () => {
    const manager = await managerWith({ globalConcurrency: { maxConcurrent: 1 } });
    jest.spyOn(manager, 'acquireSemaphore').mockResolvedValueOnce({
      ticket: 'entity-ticket',
      release: () => Promise.reject(new Error('storage unavailable')),
    });
    const ticket = await acquireConcurrencySlots(manager, 'tool-a', { maxConcurrent: 1 }, undefined);

    await expect(ticket?.release()).rejects.toThrow('storage unavailable');
    await expect(acquireConcurrencySlots(manager, 'tool-b', undefined, undefined)).resolves.toBeDefined();
  });

  it('gives the global slot back when queueing for the entity limit times out', async () => {
    const manager = await managerWith({ globalConcurrency: { maxConcurrent: 2 } });
    const queued = { maxConcurrent: 1, queueTimeoutMs: 20 };
    await acquireConcurrencySlots(manager, 'tool-a', queued, undefined);

    await expect(acquireConcurrencySlots(manager, 'tool-a', queued, undefined)).rejects.toThrow(QueueTimeoutError);

    await expect(acquireConcurrencySlots(manager, 'tool-b', undefined, undefined)).resolves.toBeDefined();
  });
});

describe('enforceGlobalRateLimit', () => {
  it('answers 503 with Retry-After when the limit store is unreachable (#766)', async () => {
    const manager = {
      config: { global: { maxRequests: 10, windowMs: 60_000, partitionBy: 'global' } },
      checkGlobalRateLimit: async () => {
        throw new GuardStorageUnavailableError('redis', new Error('Connection is closed.'), 'runtime');
      },
    } as unknown as GuardManager;

    const outcome = await enforceGlobalRateLimit({ rateLimitManager: manager }, undefined).catch(
      (thrown: unknown) => thrown,
    );

    expect(outcome).toBeInstanceOf(FlowControl);
    const output = (outcome as FlowControl).output as { status: number; headers?: Record<string, string> };
    expect(output.status).toBe(503);
    expect(output.headers?.['Retry-After']).toBe('1');
  });

  it.each(['session', 'userId', 'tenant'])(
    'counts a request before its caller is verified under its client IP with %p',
    async (partitionBy) => {
      const checkGlobalRateLimit = jest.fn();
      const checkUnauthenticatedRateLimit = jest.fn().mockResolvedValue({ allowed: true });
      const manager = {
        config: { global: { maxRequests: 1, windowMs: 1000, partitionBy } },
        checkGlobalRateLimit,
        checkUnauthenticatedRateLimit,
      };

      await enforceGlobalRateLimit({ rateLimitManager: manager as unknown as GuardManager }, undefined);

      expect(checkUnauthenticatedRateLimit).toHaveBeenCalledTimes(1);
      expect(checkGlobalRateLimit).not.toHaveBeenCalled();
    },
  );

  it.each(['session', 'userId', 'tenant'])(
    "does not count a request before its caller is verified under %p with unauthenticated: 'none'",
    async (partitionBy) => {
      const checkGlobalRateLimit = jest.fn();
      const checkUnauthenticatedRateLimit = jest.fn();
      const global = { maxRequests: 1, windowMs: 1000, partitionBy, unauthenticated: 'none' };
      const manager = { config: { global }, checkGlobalRateLimit, checkUnauthenticatedRateLimit };

      await enforceGlobalRateLimit({ rateLimitManager: manager as unknown as GuardManager }, undefined);

      expect(checkGlobalRateLimit).not.toHaveBeenCalled();
      expect(checkUnauthenticatedRateLimit).not.toHaveBeenCalled();
    },
  );

  describe('a verified caller without a user (allowAnonymous)', () => {
    const anonymousRequest = () => ({
      sessionId: 'anon:request-1',
      metadata: { clientIp: '203.0.113.7' },
      authInfo: { clientId: 'anon:request-1' },
      set: jest.fn(),
    });
    const managerWith = (unauthenticated?: 'ip' | 'none') => ({
      config: { global: { maxRequests: 5, windowMs: 1000, partitionBy: 'userId', unauthenticated } },
      checkGlobalRateLimit: jest.fn().mockResolvedValue({ allowed: true }),
      checkUnauthenticatedRateLimit: jest.fn().mockResolvedValue({ allowed: true }),
    });

    it("counts under its client IP with unauthenticated: 'ip', as the MCP endpoint does", async () => {
      const manager = managerWith('ip');

      await enforceGlobalRateLimit({ rateLimitManager: manager as unknown as GuardManager }, anonymousRequest(), {
        callerVerified: true,
      });

      expect(manager.checkUnauthenticatedRateLimit).toHaveBeenCalledWith('203.0.113.7');
      expect(manager.checkGlobalRateLimit).not.toHaveBeenCalled();
    });

    it("counts in the partition of the request with unauthenticated: 'none'", async () => {
      const manager = managerWith('none');

      await enforceGlobalRateLimit({ rateLimitManager: manager as unknown as GuardManager }, anonymousRequest(), {
        callerVerified: true,
      });

      expect(manager.checkGlobalRateLimit).toHaveBeenCalledWith(expect.objectContaining({ userId: undefined }));
      expect(manager.checkUnauthenticatedRateLimit).not.toHaveBeenCalled();
    });
  });
});
