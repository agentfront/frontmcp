/**
 * `authProvidersVault.onStoreError` (#1676): with `'fail'`, a credential store that can't be read or written fails the
 * call with `CredentialStoreUnavailableError`, and a read error never runs the factory; `'reacquire'`, the default,
 * acquires the credential again as before.
 */
import { MemoryStorageAdapter, type SetMemberOptions, type SetOptions } from '@frontmcp/utils';

import type { AuthLogger } from '../../common/auth-logger.interface';
import { CredentialStoreUnavailableError } from '../../errors/auth-internal.errors';
import type { AuthorizationVault } from '../../session';
import { AuthProvidersAccessorImpl } from '../auth-providers.accessor.impl';
import { AuthProvidersRegistry } from '../auth-providers.registry';
import { authProvidersVaultOptionsSchema, type CredentialUseEvent } from '../auth-providers.types';
import { AuthProvidersVault } from '../auth-providers.vault';
import { CredentialCache } from '../credential-cache';
import { LazyCredentialLoader } from '../credential-loaders/lazy-loader';

const STORE_SECRET = 'store-placeholder-password';
const TOKEN = 'crm-placeholder-token';

type Failing = 'read' | 'write' | 'index';

/** A memory store whose reads, writes or index writes throw, with a connection string in the message. */
class FailingStore extends MemoryStorageAdapter {
  readonly failing = new Set<Failing>();

  private check(operation: Failing): void {
    if (!this.failing.has(operation)) return;
    throw Object.assign(new Error(`redis://default:${STORE_SECRET}@cache.example.com refused`), {
      code: 'ECONNREFUSED',
    });
  }

  override async get(key: string): Promise<string | null> {
    this.check('read');
    return super.get(key);
  }

  protected override async doSet(key: string, value: string, options?: SetOptions): Promise<void> {
    this.check('write');
    return super.doSet(key, value, options);
  }

  override async setIfEquals(key: string, expectedValue: string, value: string): Promise<boolean> {
    this.check('write');
    return super.setIfEquals(key, expectedValue, value);
  }

  override async addToSet(key: string, members: string[], options?: SetMemberOptions): Promise<void> {
    this.check('index');
    return super.addToSet(key, members, options);
  }
}

function recordingLogger() {
  const lines: Array<{ level: keyof AuthLogger; args: unknown[] }> = [];
  const record =
    (level: keyof AuthLogger) =>
    (...args: unknown[]) =>
      void lines.push({ level, args });
  const logger: AuthLogger = {
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
  };
  return { logger, aboveDebug: () => JSON.stringify(lines.filter(({ level }) => level !== 'debug')) };
}

async function setUp(onStoreError?: 'reacquire' | 'fail') {
  const store = new FailingStore({ enableSweeper: false });
  await store.connect();
  const log = recordingLogger();
  const factory = jest.fn(async () => ({ type: 'bearer' as const, token: TOKEN }));
  const registry = new AuthProvidersRegistry({
    providers: [
      { name: 'crm', scope: 'user', loading: 'lazy', factory },
      { name: 'billing', scope: 'global', loading: 'lazy', refreshableByCaller: true, factory },
    ],
  });
  const vault = new AuthProvidersVault(store, {
    pepper: 'store-errors-spec',
    logger: log.logger,
    onStoreError,
    storeName: 'redis',
  });
  const uses: CredentialUseEvent[] = [];
  const accessor = () =>
    new AuthProvidersAccessorImpl(
      registry,
      vault,
      new CredentialCache(),
      new LazyCredentialLoader(log.logger),
      { sessionId: 'alice-session', userSub: 'alice', vault: {} as AuthorizationVault },
      log.logger,
      { user: { sub: 'alice' } },
      undefined,
      undefined,
      (use) => void uses.push(use),
    );
  return { store, factory, accessor, uses, ...log };
}

async function storeErrorOf(call: Promise<unknown>): Promise<CredentialStoreUnavailableError> {
  const error = await call.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(CredentialStoreUnavailableError);
  return error as CredentialStoreUnavailableError;
}

describe("onStoreError: 'fail'", () => {
  it.each(['crm', 'billing'])('throws on a read error and never runs the factory (%s)', async (provider) => {
    const { store, factory, accessor, uses, aboveDebug } = await setUp('fail');
    store.failing.add('read');

    const error = await storeErrorOf(accessor().get(provider));

    expect(factory).not.toHaveBeenCalled();
    expect(error).toMatchObject({ provider, store: 'redis', operation: 'read', statusCode: 503, isPublic: true });
    expect(error.code).toBe('CREDENTIAL_STORE_UNAVAILABLE');
    expect(error.getPublicMessage()).toBe(
      `The credential store (redis) could not be read for auth provider "${provider}". Retry shortly (error ID: ${error.errorId})`,
    );
    expect(error.publicData()).toEqual({ provider, store: 'redis', operation: 'read', retryable: true });
    expect(error.failure).toEqual({ name: 'Error', code: 'ECONNREFUSED' });
    expect(uses).toMatchObject([
      { type: 'store-error', providers: [provider], reason: 'read', errorId: error.errorId },
    ]);
    expect(aboveDebug()).toContain(error.errorId);
    expect(aboveDebug()).not.toContain(STORE_SECRET);
  });

  it('throws on a change mark it cannot read before a forced load, without running the factory', async () => {
    const { store, factory, accessor } = await setUp('fail');
    store.failing.add('read');

    const error = await storeErrorOf(accessor().get('crm', { forceRefresh: true }));

    expect(error.operation).toBe('read');
    expect(factory).not.toHaveBeenCalled();
  });

  it('throws on a write error, and hands out nothing it could not keep', async () => {
    const { store, factory, accessor, uses } = await setUp('fail');
    store.failing.add('write');

    const error = await storeErrorOf(accessor().get('crm'));

    expect(error).toMatchObject({ operation: 'write', provider: 'crm' });
    expect(error.getPublicMessage()).toContain('could not be written');
    expect(uses.map(({ type }) => type)).toEqual(['acquired', 'store-error']);
    store.failing.clear();
    expect((await accessor().get('crm'))?.credential).toMatchObject({ token: TOKEN });
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('throws from set() and rotate() when the store cannot be written', async () => {
    const { store, accessor, uses } = await setUp('fail');
    store.failing.add('write');

    const error = await storeErrorOf(accessor().set('crm', { type: 'bearer', token: TOKEN }));

    expect(error).toMatchObject({ provider: 'crm', store: 'redis', operation: 'write' });
    expect((await storeErrorOf(accessor().rotate('crm', { type: 'bearer', token: TOKEN }))).operation).toBe('write');
    expect(uses).toEqual([]);
  });

  it('throws when the per-caller index cannot be written', async () => {
    const { store, accessor } = await setUp('fail');
    store.failing.add('index');

    expect((await storeErrorOf(accessor().get('crm'))).operation).toBe('write');
  });

  it('throws from refresh() and has() instead of answering null or false', async () => {
    const { store, accessor } = await setUp('fail');
    await accessor().get('billing');
    store.failing.add('write');

    expect((await storeErrorOf(accessor().refresh('billing'))).operation).toBe('write');
    store.failing.clear();
    store.failing.add('read');
    expect((await storeErrorOf(accessor().has('billing'))).operation).toBe('read');
  });

  it('answers a credential the store keeps, and nothing changes while the store works', async () => {
    const { factory, accessor, uses } = await setUp('fail');

    await accessor().get('crm');
    await accessor().get('crm');

    expect(factory).toHaveBeenCalledTimes(1);
    expect(uses.map(({ type }) => type)).toEqual(['acquired']);
  });
});

describe("onStoreError: 'reacquire' (default)", () => {
  it.each([undefined, 'reacquire' as const])('runs the factory again on a read error (%s)', async (mode) => {
    const { store, factory, accessor, uses } = await setUp(mode);
    await accessor().get('billing');
    store.failing.add('read');

    expect((await accessor().get('billing'))?.credential).toMatchObject({ token: TOKEN });
    expect(factory).toHaveBeenCalledTimes(2);
    expect(uses.map(({ type }) => type)).toEqual(['acquired', 'acquired']);
  });

  it('still hands out a credential it could not store', async () => {
    const { store, accessor } = await setUp();
    store.failing.add('write');

    expect((await accessor().get('billing'))?.credential).toMatchObject({ token: TOKEN });
  });
});

describe('authProvidersVaultOptionsSchema onStoreError', () => {
  it('takes reacquire and fail, and refuses anything else', () => {
    expect(authProvidersVaultOptionsSchema.parse({ onStoreError: 'fail' }).onStoreError).toBe('fail');
    expect(authProvidersVaultOptionsSchema.parse({ onStoreError: 'reacquire' }).onStoreError).toBe('reacquire');
    expect(authProvidersVaultOptionsSchema.safeParse({ onStoreError: 'ignore' }).success).toBe(false);
  });
});
