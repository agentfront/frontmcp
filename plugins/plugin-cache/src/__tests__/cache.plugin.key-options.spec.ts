/**
 * Cache key options (#1629): `keyBy` adds application context, `partition: 'token'` keys by the bearer token, and
 * `keyByGrants` / `keyByCredential` are helpers. The default `partition: 'grants'` adds the caller's grants (#1644);
 * `partition: 'caller'` names the caller alone.
 */
import 'reflect-metadata';

import { FrontMcpLogger, ScopeEntry, type FlowCtxOf, type ToolContext } from '@frontmcp/sdk';
import { sha256Hex } from '@frontmcp/utils';

import { keyByCredential, keyByGrants } from '../cache.key-helpers';
import CachePlugin from '../cache.plugin';
import { CacheStoreToken } from '../cache.symbol';
import type { CachePluginOptions, CachePluginToolOptions } from '../cache.types';

jest.mock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn() })));

const logger = { warn: jest.fn() };

function createHarness(options: Partial<CachePluginOptions> = {}) {
  const plugin = new CachePlugin({ type: 'memory', toolPatterns: ['test:*'], ...options } as CachePluginOptions);
  const store = { setValue: jest.fn(), getValue: jest.fn(), delete: jest.fn() };
  (plugin as unknown as { get: (token: unknown) => unknown }).get = (token) => {
    if (token === CacheStoreToken) return store;
    if (token === ScopeEntry) return { metadata: { info: { name: 'desk' } } };
    if (token === FrontMcpLogger) return logger;
    return { getStore: () => undefined };
  };
  return { plugin, store };
}

function flowCtx(authInfo: unknown, cache: CachePluginToolOptions | true = true, extra: object = {}) {
  return {
    state: {
      tool: { fullName: 'test:report', name: 'test:report', safeParseOutput: () => ({ success: true }) },
      toolContext: { metadata: { cache }, input: { id: 1 }, output: { ok: true }, authInfo, ...extra },
    },
  } as unknown as FlowCtxOf<'tools:call-tool'>;
}

async function keyOf(options: Partial<CachePluginOptions>, authInfo: unknown, cache?: CachePluginToolOptions) {
  const { plugin, store } = createHarness(options);
  await plugin.willWriteCache(flowCtx(authInfo, cache));
  return store.setValue.mock.calls[0]?.[0] as string | undefined;
}

const alice = { clientId: 'alice', token: 'token-1', user: { sub: 'alice' } };

describe('cache key without key options', () => {
  it('is made of the server, the caller, the tool and its input', async () => {
    const expected = sha256Hex(
      JSON.stringify({ server: 'desk', identity: 'client:alice', tool: 'test:report', input: { id: 1 } }),
    );

    await expect(keyOf({}, alice)).resolves.toBe(expected);
    await expect(keyOf({ partition: 'caller' }, alice)).resolves.toBe(expected);
  });
});

describe("the default key holds the caller's grants (#1644)", () => {
  const grantedTo = (scopes: string[], roles: string[] = [], permissions: string[] = []) => ({
    auth: { scopes, roles, permissions },
  });

  async function keyWithGrants(options: Partial<CachePluginOptions>, grants: object) {
    const { plugin, store } = createHarness(options);
    await plugin.willWriteCache(flowCtx(alice, true, grants));
    return store.setValue.mock.calls[0]?.[0] as string;
  }

  it('keeps one caller with narrower and broader grants apart', async () => {
    const reader = await keyWithGrants({}, grantedTo(['reports:read']));
    const admin = await keyWithGrants({}, grantedTo(['reports:read'], ['admin']));

    expect(reader).not.toBe(admin);
    expect(await keyWithGrants({}, grantedTo(['reports:read']))).toBe(reader);
  });

  it('adds the keyByGrants hash to the caller key', async () => {
    const grants = grantedTo(['b', 'a'], ['viewer'], ['reports:read']);
    const expected = sha256Hex(
      JSON.stringify({
        server: 'desk',
        identity: 'client:alice',
        tool: 'test:report',
        input: { id: 1 },
        surface: undefined,
        grants: keyByGrants(grants as unknown as ToolContext),
      }),
    );

    await expect(keyWithGrants({}, grants)).resolves.toBe(expected);
  });

  it("names the caller alone with partition: 'caller', for the plugin or one tool", async () => {
    const callerOnly = await keyWithGrants({ partition: 'caller' }, grantedTo(['reports:read']));

    expect(await keyWithGrants({ partition: 'caller' }, grantedTo(['reports:read'], ['admin']))).toBe(callerOnly);
    expect(callerOnly).toBe(await keyOf({}, alice));
  });

  it('leaves the grants out of an entry every caller shares', async () => {
    const shared = await keyWithGrants({ keyByIdentity: false }, grantedTo(['reports:read']));

    expect(await keyWithGrants({ keyByIdentity: false }, grantedTo(['admin:all']))).toBe(shared);
  });
});

describe('keyBy (#1629)', () => {
  it("keeps entries apart for each value the plugin's keyBy returns", async () => {
    const first = await keyOf({ keyBy: () => 'account-1' }, alice);
    const second = await keyOf({ keyBy: () => 'account-2' }, alice);

    expect(first).not.toBe(second);
    expect(first).not.toBe(await keyOf({}, alice));
    expect(await keyOf({ keyBy: async () => 'account-1' }, alice)).toBe(first);
  });

  it("applies the plugin's and the tool's keyBy together, with the tool context", async () => {
    const toolKeyBy = jest.fn((ctx: ToolContext) => (ctx.input as { id: number }).id);
    const both = await keyOf({ keyBy: () => 'account-1' }, alice, { keyBy: toolKeyBy });

    expect(toolKeyBy).toHaveBeenCalledWith(expect.objectContaining({ input: { id: 1 } }));
    expect(both).not.toBe(await keyOf({ keyBy: () => 'account-1' }, alice));
  });
});

describe('arguments no key can hold', () => {
  it('leave the call uncached, and say why once per tool', async () => {
    logger.warn.mockClear();
    const { plugin, store } = createHarness();
    const input = { account: new (class Account {})() };

    await plugin.willReadCache(flowCtx(alice, true, { input }));
    await plugin.willWriteCache(flowCtx(alice, true, { input }));

    expect(store.getValue).not.toHaveBeenCalled();
    expect(store.setValue).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]).toEqual([
      'CachePlugin does not cache a call of "test:report"',
      { error: expect.stringContaining('a Account in the arguments') },
    ]);
  });
});

describe('keyBy values', () => {
  const keyFor = (value: unknown) => keyOf({ keyBy: () => value }, alice);

  beforeEach(() => logger.warn.mockClear());

  it('keys bigints, Dates and non-finite numbers apart, at the top and nested', async () => {
    const keys = await Promise.all([
      keyFor(1n),
      keyFor(2n),
      keyFor('1'),
      keyFor(new Date('2026-12-01')),
      keyFor(new Date('2026-12-02')),
      keyFor(new Date('invalid')),
      keyFor({ at: new Date('2026-12-01') }),
      keyFor({ at: new Date('2026-12-02') }),
      keyFor([new Date('2026-12-01')]),
      keyFor(Number.NaN),
      keyFor(null),
    ]);

    expect(keys.every((key) => typeof key === 'string')).toBe(true);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('keys plain objects by content, whatever the order of their keys', async () => {
    expect(await keyFor({ a: 1, b: { c: 2, d: 3 } })).toBe(await keyFor({ b: { d: 3, c: 2 }, a: 1 }));
  });

  it.each([
    ['a Map', new Map([['a', 1]])],
    ['a Set', new Set([1])],
    ['a typed array', new Uint8Array([1])],
    ['a class instance', new (class Account {})()],
    ['a function', () => 1],
    ['undefined', undefined],
    ['undefined in an array', ['a', undefined]],
    ['undefined in an object', { account: undefined }],
  ])('leaves a call uncached when keyBy returns %s, and says why once', async (_kind, value) => {
    const { plugin, store } = createHarness({ keyBy: () => value });

    await plugin.willWriteCache(flowCtx(alice));
    await plugin.willWriteCache(flowCtx(alice));

    expect(store.setValue).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][1]).toMatchObject({ error: expect.stringContaining('cannot key by') });
  });

  it('observes every keyBy when one throws before it returns a promise', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { plugin, store } = createHarness({ keyBy: () => Promise.reject(new Error('plugin keyBy failed')) });
      const toolKeyBy = () => {
        throw new Error('tool keyBy failed');
      };

      await plugin.willReadCache(flowCtx(alice, { keyBy: toolKeyBy }));
      await new Promise((settle) => setImmediate(settle));

      expect(store.getValue).not.toHaveBeenCalled();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('leaves a call uncached when keyBy throws', async () => {
    const { plugin, store } = createHarness({
      keyBy: () => {
        throw new Error('no account selected');
      },
    });

    await plugin.willReadCache(flowCtx(alice));

    expect(store.getValue).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('test:report'), {
      error: 'no account selected',
    });
  });
});

describe("partition: 'token' (#1629)", () => {
  it('keeps two tokens of the same caller apart', async () => {
    const first = await keyOf({ partition: 'token' }, alice);
    const second = await keyOf({ partition: 'token' }, { ...alice, token: 'token-2' });

    expect(first).not.toBe(second);
    expect(first).not.toBe(await keyOf({}, alice));
  });

  it('is taken from the tool over the plugin, and even with keyByIdentity: false', async () => {
    expect(await keyOf({}, alice, { partition: 'token' })).toBe(await keyOf({ partition: 'token' }, alice));
    expect(await keyOf({ keyByIdentity: false, partition: 'token' }, alice)).toBe(
      await keyOf({ partition: 'token' }, alice),
    );
  });

  it('does not cache a call without a token', async () => {
    await expect(keyOf({ partition: 'token' }, { clientId: 'alice' })).resolves.toBeUndefined();
  });
});

describe('keyByGrants', () => {
  const contextWith = (scopes: string[], roles: string[] = [], permissions: string[] = []) =>
    ({ auth: { scopes, roles, permissions } }) as unknown as ToolContext;

  it('is the same for the same grants in any order, and differs for other grants', () => {
    expect(keyByGrants(contextWith(['read', 'write'], ['admin']))).toBe(
      keyByGrants(contextWith(['write', 'read'], ['admin'])),
    );
    expect(keyByGrants(contextWith(['read']))).not.toBe(keyByGrants(contextWith(['read', 'write'])));
    expect(keyByGrants(contextWith([], [], ['a']))).not.toBe(keyByGrants(contextWith([], ['a'])));
  });

  it("differs for other apps in the caller's token, in any order, and for a token that names none", () => {
    const withApps = (apps?: string[]) =>
      ({
        ...contextWith(['read']),
        authInfo: { user: { sub: 'ada', authorized_apps: apps } },
      }) as unknown as ToolContext;

    expect(keyByGrants(withApps(['notes', 'payroll']))).toBe(keyByGrants(withApps(['payroll', 'notes'])));
    expect(keyByGrants(withApps(['notes']))).not.toBe(keyByGrants(withApps(['notes', 'payroll'])));
    expect(keyByGrants(withApps([]))).not.toBe(keyByGrants(withApps()));
    expect(keyByGrants(withApps())).toBe(keyByGrants(contextWith(['read'])));
  });
});

describe('keyByCredential', () => {
  const contextWith = (credential: unknown) =>
    ({
      authProviders: { get: jest.fn(async () => (credential ? { credential } : null)) },
    }) as unknown as ToolContext;

  it('is a hash of the credential the provider gives the caller, never the credential', async () => {
    const value = await keyByCredential('github')(contextWith({ type: 'bearer', token: 'secret' }));

    expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(await keyByCredential('github')(contextWith({ token: 'secret', type: 'bearer' }))).toBe(value);
    expect(await keyByCredential('github')(contextWith({ type: 'bearer', token: 'other' }))).not.toBe(value);
  });

  it('is undefined when the caller has no credential', async () => {
    await expect(keyByCredential('github')(contextWith(undefined))).resolves.toBeUndefined();
  });
});
