import { intersectWagScopes, runWagPolicy, wagPolicyContext, type WagPolicyInput } from '../wag.policy';
import type { WagPolicyContext } from '../wag.types';

const INPUT: WagPolicyInput = {
  claims: { sub: 'agent-1', nickname: 'Latency optimizer', roles: ['databases-team'], meta: { team: 'db' } },
  entry: { id: 'acme', issuer: 'https://wip.example.com', tenant: 'acme' },
  requestedScopes: ['tickets:read'],
  resource: 'https://mcp.example.com',
};

describe('runWagPolicy', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('gives the policy frozen, null-prototype claims without nickname', async () => {
    let seen: WagPolicyContext | undefined;
    await runWagPolicy((context) => {
      seen = context;
      return undefined;
    }, INPUT);

    expect(seen).toBeDefined();
    const claims = seen?.claims as Record<string, unknown>;
    expect(Object.getPrototypeOf(claims)).toBeNull();
    expect(Object.isFrozen(claims)).toBe(true);
    expect('nickname' in claims).toBe(false);
    expect(Object.isFrozen(claims['roles'])).toBe(true);
    expect(Object.isFrozen(claims['meta'])).toBe(true);
    expect(Object.isFrozen(seen?.entry)).toBe(true);
    expect(seen?.entry).toEqual({ id: 'acme', issuer: 'https://wip.example.com', tenant: 'acme' });
    expect(seen?.requestedScopes).toEqual(['tickets:read']);
    expect(seen?.resource).toBe('https://mcp.example.com');
  });

  it('does not narrow without a policy, or when it returns undefined', async () => {
    await expect(runWagPolicy(undefined, INPUT)).resolves.toEqual({ scopes: undefined });
    await expect(runWagPolicy(() => undefined, INPUT)).resolves.toEqual({ scopes: undefined });
  });

  it('limits to the returned scopes, sync or async', async () => {
    await expect(runWagPolicy(() => ['tickets:read'], INPUT)).resolves.toEqual({ scopes: ['tickets:read'] });
    await expect(runWagPolicy(async () => ['tickets:read'], INPUT)).resolves.toEqual({ scopes: ['tickets:read'] });
  });

  it("treats ['*'] as a literal scope, which grants nothing a literal entry scope does not name", async () => {
    const outcome = await runWagPolicy(() => ['*'], INPUT);
    expect(outcome).toEqual({ scopes: ['*'] });
    const limit = 'scopes' in outcome ? outcome.scopes : undefined;
    expect(intersectWagScopes(['tickets:read', 'tickets:write'], limit)).toEqual([]);
  });

  it('denies the agent when the policy returns false', async () => {
    await expect(runWagPolicy(() => false, INPUT)).resolves.toEqual({ refusal: 'denied_by_policy' });
  });

  it.each<[string, () => unknown]>([
    [
      'a throw',
      () => {
        throw new Error('policy store down');
      },
    ],
    ['a rejection', () => Promise.reject(new Error('policy store down'))],
    ['an object', () => ({})],
    ['true', () => true],
    ['a string', () => 'tickets:read'],
    ['an array with a number', () => ['tickets:read', 1]],
  ])('fails on %s', async (_name, policy) => {
    const outcome = await runWagPolicy(policy as never, INPUT);
    expect(outcome).toMatchObject({ refusal: 'policy_failed' });
  });

  it('fails when the policy gives no result within 2 s', async () => {
    jest.useFakeTimers();
    const pending = runWagPolicy(() => new Promise<never>(() => undefined), INPUT);
    await jest.advanceTimersByTimeAsync(1_999);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ refusal: 'policy_failed' });
  });

  it('cannot change the claims it was given', () => {
    const context = wagPolicyContext(INPUT);
    expect(() => {
      (context.claims as Record<string, unknown>)['sub'] = 'other';
    }).toThrow(TypeError);
    expect(INPUT.claims['nickname']).toBe('Latency optimizer');
  });
});

describe('intersectWagScopes', () => {
  it('keeps the scopes every set limit holds', () => {
    expect(intersectWagScopes(['a', 'b', 'c'], ['a', 'b'], undefined, ['b', 'c'])).toEqual(['b']);
  });
});
