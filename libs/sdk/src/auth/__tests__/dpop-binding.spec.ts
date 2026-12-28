import { createStorage } from '@frontmcp/utils';

import type { ScopeEntry, ServerRequest } from '../../common';
import { dpopClaimOnce, dpopRequestUrl } from '../dpop-binding';

jest.mock('@frontmcp/utils', () => ({ ...jest.requireActual('@frontmcp/utils'), createStorage: jest.fn() }));

const createStorageMock = createStorage as jest.MockedFunction<typeof createStorage>;

function memoryStore() {
  const values = new Map<string, string>();
  return {
    set: jest.fn(async (key: string, value: string, options?: { ifNotExists?: boolean }) => {
      if (!options?.ifNotExists || !values.has(key)) values.set(key, value);
    }),
    get: jest.fn(async (key: string) => values.get(key) ?? null),
    disconnect: jest.fn(async () => undefined),
  };
}

function scopeWithoutAuthGuard() {
  const disposers: Array<() => unknown> = [];
  const scope = {
    auth: undefined,
    metadata: { redis: { host: 'redis.invalid', port: 6379 } },
    onDispose: jest.fn((callback: () => unknown) => {
      disposers.push(callback);
      return () => undefined;
    }),
  };
  return { scope: scope as unknown as ScopeEntry, dispose: () => Promise.all(disposers.map((run) => run())) };
}

describe('dpopClaimOnce without an authorization server guard', () => {
  beforeEach(() => createStorageMock.mockReset());

  it('refuses the proof while the replay store is unreachable, and connects again on the next proof', async () => {
    const store = memoryStore();
    createStorageMock
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED'))
      .mockResolvedValueOnce(store as unknown as Awaited<ReturnType<typeof createStorage>>);
    const { scope } = scopeWithoutAuthGuard();
    const claimOnce = dpopClaimOnce(scope);

    await expect(claimOnce('dpop:a', 1000)).resolves.toBe(false);
    await expect(claimOnce('dpop:a', 1000)).resolves.toBe(true);
    await expect(claimOnce('dpop:a', 1000)).resolves.toBe(false);
    expect(createStorageMock).toHaveBeenCalledTimes(2);
  });

  it('disconnects the replay store when the scope is disposed', async () => {
    const store = memoryStore();
    createStorageMock.mockResolvedValue(store as unknown as Awaited<ReturnType<typeof createStorage>>);
    const { scope, dispose } = scopeWithoutAuthGuard();

    await dpopClaimOnce(scope)('dpop:b', 1000);
    await dispose();

    expect(store.disconnect).toHaveBeenCalledTimes(1);
  });
});

describe('dpopRequestUrl', () => {
  const requestFor = (target: string) =>
    ({ url: target, protocol: 'https', headers: { host: 'desk.example.com' } }) as unknown as ServerRequest;

  it.each([
    ['/mcp', 'https://desk.example.com/mcp'],
    ['/mcp?page=2', 'https://desk.example.com/mcp?page=2'],
    ['//', 'https://desk.example.com//'],
    ['//mcp', 'https://desk.example.com//mcp'],
    ['//other.example.com/mcp', 'https://desk.example.com//other.example.com/mcp'],
    ['https://desk.example.com/mcp', 'https://desk.example.com/mcp'],
  ])('names the host of the request and the target %s as sent', (target, address) => {
    expect(dpopRequestUrl(requestFor(target))).toBe(address);
  });
});
