/** `global.unauthenticated`: a request without a verified caller counts under its client IP, apart from callers. */
import { createMemoryStorage } from '@frontmcp/utils';

import { guardConfigSchema } from '../../schemas';
import { GuardManager } from '../guard.manager';

async function managerWith(maxRequests: number): Promise<GuardManager> {
  const storage = createMemoryStorage();
  await storage.connect();
  return new GuardManager(storage.namespace('guard'), {
    enabled: true,
    global: { maxRequests, windowMs: 60_000, partitionBy: 'userId', unauthenticated: 'ip' },
  });
}

describe('GuardManager.checkUnauthenticatedRateLimit', () => {
  it('gives each client IP its own budget', async () => {
    const manager = await managerWith(1);

    expect((await manager.checkUnauthenticatedRateLimit('198.51.100.1')).allowed).toBe(true);
    expect((await manager.checkUnauthenticatedRateLimit('198.51.100.1')).allowed).toBe(false);
    expect((await manager.checkUnauthenticatedRateLimit('198.51.100.2')).allowed).toBe(true);
  });

  it('keeps that budget apart from a user whose id spells the same address', async () => {
    const manager = await managerWith(1);
    await manager.checkUnauthenticatedRateLimit('198.51.100.1');

    const user = await manager.checkGlobalRateLimit({ sessionId: 's', userId: '198.51.100.1' });

    expect(user.allowed).toBe(true);
  });

  it('puts requests with no client IP in one budget', async () => {
    const manager = await managerWith(1);

    expect((await manager.checkUnauthenticatedRateLimit(undefined)).allowed).toBe(true);
    expect((await manager.checkUnauthenticatedRateLimit(undefined)).allowed).toBe(false);
  });

  it('allows every request without a global limit', async () => {
    const storage = createMemoryStorage();
    await storage.connect();
    const manager = new GuardManager(storage.namespace('guard'), { enabled: true });

    expect((await manager.checkUnauthenticatedRateLimit('198.51.100.1')).allowed).toBe(true);
  });
});

describe('guardConfigSchema global.unauthenticated', () => {
  it("keeps 'ip'", () => {
    const parsed = guardConfigSchema.parse({
      enabled: true,
      global: { maxRequests: 5, partitionBy: 'userId', unauthenticated: 'ip' },
    });

    expect(parsed.global?.unauthenticated).toBe('ip');
  });

  it("keeps 'none', the opt-out", () => {
    const parsed = guardConfigSchema.parse({
      enabled: true,
      global: { maxRequests: 5, partitionBy: 'userId', unauthenticated: 'none' },
    });

    expect(parsed.global?.unauthenticated).toBe('none');
  });

  it('refuses any other value', () => {
    expect(() =>
      guardConfigSchema.parse({ enabled: true, global: { maxRequests: 5, unauthenticated: 'session' } }),
    ).toThrow();
  });
});
