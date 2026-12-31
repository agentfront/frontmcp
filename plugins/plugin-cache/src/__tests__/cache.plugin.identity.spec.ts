/**
 * Cache entries are keyed to the caller, not just to the tool and its arguments
 * (GHSA-r6v6-p4r8-p936).
 *
 * The key was `hashObject({ tool: tool.fullName, input: toolContext.input })` — no caller
 * identity anywhere in it. Any tool whose output depends on who is asking (a profile, an
 * account balance, a tenant's records, anything filtered by the caller's own permissions)
 * served the first caller's response to every later one. `getProfile({})` is the same key for
 * everybody.
 *
 * Read and write built the key at two separate call sites, so they must also be shown to
 * agree; a key that differs between them silently disables the cache instead.
 */
import 'reflect-metadata';

import { ScopeEntry, STATELESS_SESSION_ID, type FlowCtxOf } from '@frontmcp/sdk';

import CachePlugin from '../cache.plugin';
import { CacheStoreToken } from '../cache.symbol';

jest.mock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn() })));

function createHarness(options: { keyByIdentity?: boolean } = {}) {
  const plugin = new CachePlugin({ type: 'memory', toolPatterns: ['test:*'], ...options });
  const store = {
    getValue: jest.fn().mockResolvedValue(undefined),
    setValue: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn().mockResolvedValue(undefined),
  };
  const resolve = (token: unknown): unknown => {
    if (token === CacheStoreToken) return store;
    if (token === ScopeEntry) return { metadata: { info: { name: 'desk' } } };
    return { getStore: () => ({ metadata: {} }) };
  };
  (plugin as unknown as { get: (token: unknown) => unknown }).get = resolve;
  return { plugin, store };
}

function createFlowCtx(
  authInfo: unknown,
  sessionId = 'session-1',
  verifiedSessionId?: string,
): FlowCtxOf<'tools:call-tool'> {
  return {
    state: {
      tool: {
        fullName: 'test:getProfile',
        name: 'test:getProfile',
        safeParseOutput: () => ({ success: true }),
      },
      toolContext: {
        metadata: { cache: true },
        input: {},
        output: { email: 'someone@example.com' },
        authInfo,
        tryGetContext: () => ({ sessionId, verifiedSessionId, authInfo }),
        respond: jest.fn(),
      },
    },
  } as unknown as FlowCtxOf<'tools:call-tool'>;
}

function toolContextOf(ctx: FlowCtxOf<'tools:call-tool'>) {
  const { toolContext } = ctx.state;
  if (!toolContext) throw new Error('flow context has no toolContext');
  return toolContext;
}

// The SAME clientId with different subjects: varying both would let the test pass even if
// the implementation keyed only by clientId.
const USER_A = { extra: { sub: 'user-a' }, clientId: 'shared-client' };
const USER_B = { extra: { sub: 'user-b' }, clientId: 'shared-client' };

describe('CachePlugin — caller identity in the key (GHSA-r6v6-p4r8-p936)', () => {
  it('does not serve one user a value cached for another', async () => {
    const { plugin, store } = createHarness();

    await plugin.willWriteCache(createFlowCtx(USER_A));
    expect(store.setValue).toHaveBeenCalledTimes(1);
    const keyForA = store.setValue.mock.calls[0][0];

    const ctxB = createFlowCtx(USER_B);
    await plugin.willReadCache(ctxB);
    const keyReadForB = store.getValue.mock.calls[0][0];

    expect(keyReadForB).not.toBe(keyForA);
    expect(ctxB.state.toolContext?.respond).not.toHaveBeenCalled();
  });

  it('does not serve a user of one issuer a value cached for the same subject of another issuer', async () => {
    const { plugin, store } = createHarness();
    const fromIssuerA = { user: { iss: 'https://a.example.com', sub: 'alice' }, clientId: 'alice' };
    const fromIssuerB = { user: { iss: 'https://b.example.com', sub: 'alice' }, clientId: 'alice' };

    await plugin.willWriteCache(createFlowCtx(fromIssuerA));
    const ctxB = createFlowCtx(fromIssuerB);
    await plugin.willReadCache(ctxB);

    expect(store.getValue.mock.calls[0][0]).not.toBe(store.setValue.mock.calls[0][0]);
    expect(ctxB.state.toolContext?.respond).not.toHaveBeenCalled();
  });

  it("shares a subject's entries across its sessions under one issuer", async () => {
    const { plugin, store } = createHarness();
    const alice = { user: { iss: 'https://a.example.com', sub: 'alice' }, clientId: 'alice' };

    await plugin.willWriteCache(createFlowCtx(alice, 'session-1', 'session-1'));
    await plugin.willReadCache(createFlowCtx(alice, 'session-2', 'session-2'));

    expect(store.getValue.mock.calls[0][0]).toBe(store.setValue.mock.calls[0][0]);
  });

  it('uses the same key on read and write for one caller, so the cache still works', async () => {
    const { plugin, store } = createHarness();

    await plugin.willWriteCache(createFlowCtx(USER_A));
    await plugin.willReadCache(createFlowCtx(USER_A));

    expect(store.getValue.mock.calls[0][0]).toBe(store.setValue.mock.calls[0][0]);
  });

  it('separates two anonymous sessions', async () => {
    const { plugin, store } = createHarness();

    await plugin.willWriteCache(createFlowCtx({ clientId: 'anon:first' }, 'session-1', 'session-1'));
    await plugin.willReadCache(createFlowCtx({ clientId: 'anon:second' }, 'session-2', 'session-2'));

    expect(store.getValue.mock.calls[0][0]).not.toBe(store.setValue.mock.calls[0][0]);
  });

  it('keys an anonymous caller in a verified session by that session', async () => {
    const { plugin, store } = createHarness();

    await plugin.willWriteCache(createFlowCtx({ clientId: 'anon:first' }, 'session-1', 'session-1'));
    await plugin.willReadCache(createFlowCtx({ clientId: 'anon:first' }, 'session-1', 'session-1'));

    expect(store.getValue.mock.calls[0][0]).toBe(store.setValue.mock.calls[0][0]);
  });

  it('still separates different inputs for the same caller', async () => {
    const { plugin, store } = createHarness();

    const first = createFlowCtx(USER_A);
    toolContextOf(first).input = { id: 1 };
    const second = createFlowCtx(USER_A);
    toolContextOf(second).input = { id: 2 };

    await plugin.willWriteCache(first);
    await plugin.willWriteCache(second);

    expect(store.setValue.mock.calls[0][0]).not.toBe(store.setValue.mock.calls[1][0]);
  });

  it('shares the key across callers only when identity keying is turned off', async () => {
    const { plugin, store } = createHarness({ keyByIdentity: false });

    await plugin.willWriteCache(createFlowCtx(USER_A));
    await plugin.willReadCache(createFlowCtx(USER_B));

    expect(store.getValue.mock.calls[0][0]).toBe(store.setValue.mock.calls[0][0]);
  });

  it('gives one subject the same key across different sessions', async () => {
    const { plugin, store } = createHarness();

    await plugin.willWriteCache(createFlowCtx(USER_A, 'session-1'));
    await plugin.willWriteCache(createFlowCtx(USER_A, 'session-2'));

    expect(store.setValue.mock.calls[0][0]).toBe(store.setValue.mock.calls[1][0]);
  });

  it('falls back to the client id when no subject is present', async () => {
    const { plugin, store } = createHarness();

    await plugin.willWriteCache(createFlowCtx({ clientId: 'client-a' }));
    await plugin.willWriteCache(createFlowCtx({ clientId: 'client-b' }));

    expect(store.setValue.mock.calls[0][0]).not.toBe(store.setValue.mock.calls[1][0]);
  });

  it('neither reads nor stores an entry for a call with no identity at all', async () => {
    const { plugin, store } = createHarness();

    // A shared identity-less bucket would serve one caller's response to another, and a key of
    // its own could never be built again, so such a call skips the cache.
    const ctx = createFlowCtx(undefined);

    await plugin.willReadCache(ctx);
    await plugin.willWriteCache(ctx);

    expect(store.getValue).not.toHaveBeenCalled();
    expect(store.setValue).not.toHaveBeenCalled();
    expect(toolContextOf(ctx).respond).not.toHaveBeenCalled();
  });

  it('does not key by an anonymous subject or client id, which is minted per request', async () => {
    const { plugin, store } = createHarness();

    await plugin.willReadCache(createFlowCtx({ extra: { sub: 'anon:1' }, clientId: 'anon:1' }));
    await plugin.willWriteCache(createFlowCtx({ extra: { sub: 'anon:1' }, clientId: 'anon:1' }));

    expect(store.getValue).not.toHaveBeenCalled();
    expect(store.setValue).not.toHaveBeenCalled();
  });

  it('keys by the client id the SDK sets from the verified subject', async () => {
    const { plugin, store } = createHarness();
    const alice = { token: 'token-a', clientId: 'alice', user: { sub: 'alice' }, extra: { user: { sub: 'alice' } } };
    const bob = { token: 'token-b', clientId: 'bob', user: { sub: 'bob' }, extra: { user: { sub: 'bob' } } };

    await plugin.willWriteCache(createFlowCtx(alice, STATELESS_SESSION_ID));
    await plugin.willWriteCache(createFlowCtx(bob, STATELESS_SESSION_ID));
    await plugin.willWriteCache(createFlowCtx(alice, 'session-2'));

    expect(store.setValue.mock.calls[0][0]).not.toBe(store.setValue.mock.calls[1][0]);
    expect(store.setValue.mock.calls[0][0]).toBe(store.setValue.mock.calls[2][0]);
  });

  it('does not treat the shared stateless session id as an identity', async () => {
    const { plugin, store } = createHarness();

    await plugin.willWriteCache(createFlowCtx({ clientId: '' }, STATELESS_SESSION_ID));
    await plugin.willWriteCache(createFlowCtx({ clientId: '' }, STATELESS_SESSION_ID));

    expect(store.setValue).not.toHaveBeenCalled();
  });

  it('keys array and nested-object arguments stably, whatever the key order', async () => {
    const { plugin, store } = createHarness();

    const a = createFlowCtx(USER_A);
    toolContextOf(a).input = { filters: ['x', 'y'], page: { size: 10, index: 1 } };
    const b = createFlowCtx(USER_A);
    // Same data, different key insertion order: the key must not depend on it.
    toolContextOf(b).input = { page: { index: 1, size: 10 }, filters: ['x', 'y'] };
    const c = createFlowCtx(USER_A);
    // Array order IS meaningful, so this must differ.
    toolContextOf(c).input = { filters: ['y', 'x'], page: { size: 10, index: 1 } };

    await plugin.willWriteCache(a);
    await plugin.willWriteCache(b);
    await plugin.willWriteCache(c);

    expect(store.setValue.mock.calls[0][0]).toBe(store.setValue.mock.calls[1][0]);
    expect(store.setValue.mock.calls[2][0]).not.toBe(store.setValue.mock.calls[0][0]);
  });

  it('produces a fixed-length digest rather than a concatenation of the inputs', async () => {
    const { plugin, store } = createHarness();

    const ctx = createFlowCtx(USER_A);
    toolContextOf(ctx).input = { note: 'a'.repeat(5000) };
    await plugin.willWriteCache(ctx);

    const key = store.setValue.mock.calls[0][0] as string;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain('user-a');
  });

  it('does not serve a call from one surface a value cached for a call from another', async () => {
    const { plugin, store } = createHarness();
    const onSurface = (surface: string) =>
      Object.assign(createFlowCtx(USER_A), { rawInput: { ctx: { surface } } }) as FlowCtxOf<'tools:call-tool'>;

    await plugin.willWriteCache(onSurface('mcp'));
    await plugin.willReadCache(onSurface('agent'));
    await plugin.willReadCache(onSurface('mcp'));

    const writtenKey = store.setValue.mock.calls[0][0];
    expect(store.getValue.mock.calls[0][0]).not.toBe(writtenKey);
    expect(store.getValue.mock.calls[1][0]).toBe(writtenKey);
  });
});
