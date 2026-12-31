/**
 * The limiter of `dcr.rateLimit` on a server without a scope guard: it counts on `throttle.storage`, so instances that
 * share it share the registration limit, and it is destroyed with the server.
 */
import 'reflect-metadata';

import { remoteAuthSchema } from '@frontmcp/auth';
import { createGuardManager, type GuardManager } from '@frontmcp/guard';

import { serverKeyPart } from '../../../common/utils/server-keys.utils';
import { LocalPrimaryAuth } from '../instance.local-primary-auth';

jest.mock('@frontmcp/guard', () => {
  const actual = jest.requireActual<typeof import('@frontmcp/guard')>('@frontmcp/guard');
  return { ...actual, createGuardManager: jest.fn(actual.createGuardManager) };
});

const createGuardManagerMock = createGuardManager as jest.MockedFunction<typeof createGuardManager>;

function createProviders() {
  const logger: Record<string, unknown> = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  logger['child'] = () => logger;
  return {
    getActiveScope: () => ({
      logger,
      metadata: { http: { port: 3001 } },
      registryFlows: jest.fn().mockResolvedValue(undefined),
    }),
    injectProvider: jest.fn(),
    addDynamicProviders: jest.fn().mockResolvedValue(undefined),
  } as never;
}

async function remoteAuth(scope: Record<string, unknown>) {
  const options = remoteAuthSchema.parse({
    mode: 'remote',
    provider: 'https://idp.example.com',
    clientId: 'remote-client',
    providerConfig: { discoveryEnabled: false },
    dcr: { rateLimit: { maxRequests: 1, windowMs: 60_000 } },
  });
  const disposers: Array<() => Promise<void>> = [];
  const auth = new LocalPrimaryAuth(
    {
      fullPath: '',
      onDispose: (dispose: () => Promise<void>) => void disposers.push(dispose),
      metadata: { info: { name: 'Test Server' } },
      ...scope,
    } as never,
    createProviders(),
    options as never,
  );
  await auth.ready;
  return { auth, dispose: () => Promise.all(disposers.map((dispose) => dispose())) };
}

describe('the dcr.rateLimit limiter', () => {
  const env = { JWT_SECRET: process.env['JWT_SECRET'] };
  beforeEach(() => {
    process.env['JWT_SECRET'] = 'dcr-limiter-spec-signing-key-of-32-chars';
    createGuardManagerMock.mockClear();
  });
  afterEach(() => {
    if (env.JWT_SECRET === undefined) delete process.env['JWT_SECRET'];
    else process.env['JWT_SECRET'] = env.JWT_SECRET;
  });

  it('counts on throttle.storage when throttle is off, and turns on no other limit', async () => {
    const storage = { type: 'memory' as const, memory: { enableSweeper: false } };
    const { auth, dispose } = await remoteAuth({
      metadata: { info: { name: 'Test' }, throttle: { enabled: false, storage } },
    });

    expect((await auth.checkDcrRegistrationRate('203.0.113.7'))?.allowed).toBe(true);

    expect(createGuardManagerMock).toHaveBeenCalledTimes(1);
    expect(createGuardManagerMock.mock.calls[0][0].config).toEqual({
      enabled: true,
      storage,
      keyPrefix: `mcp:guard:${serverKeyPart('Test')}:`,
    });
    await dispose();
  });

  it('counts in memory without throttle.storage, and is destroyed with the server', async () => {
    const { auth, dispose } = await remoteAuth({});
    await auth.checkDcrRegistrationRate('203.0.113.7');
    const manager = (await createGuardManagerMock.mock.results[0].value) as GuardManager;
    const destroy = jest.spyOn(manager, 'destroy');

    expect(createGuardManagerMock.mock.calls[0][0].config.storage).toEqual({ type: 'memory' });
    await dispose();

    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('keeps no closer of a limiter it failed to create, and retries the creation on the next registration', async () => {
    const { auth, dispose } = await remoteAuth({});
    const closers = (auth as unknown as { storageClosers: unknown[] }).storageClosers;
    const before = closers.length;
    createGuardManagerMock
      .mockRejectedValueOnce(new Error('store down'))
      .mockRejectedValueOnce(new Error('store down'));

    await expect(auth.checkDcrRegistrationRate('203.0.113.7')).rejects.toThrow('store down');
    await expect(auth.checkDcrRegistrationRate('203.0.113.7')).rejects.toThrow('store down');
    expect(closers).toHaveLength(before);
    expect((await auth.checkDcrRegistrationRate('203.0.113.7'))?.allowed).toBe(true);

    expect(createGuardManagerMock).toHaveBeenCalledTimes(3);
    expect(closers).toHaveLength(before + 1);
    await dispose();
  });

  it("uses the scope's guard when it has one, and leaves it to the scope", async () => {
    const scopeGuard = { checkRateLimit: jest.fn(async () => ({ allowed: true })), destroy: jest.fn() };
    const { auth, dispose } = await remoteAuth({ rateLimitManager: scopeGuard });

    await auth.checkDcrRegistrationRate('203.0.113.7');
    await dispose();

    expect(scopeGuard.checkRateLimit).toHaveBeenCalledTimes(1);
    expect(createGuardManagerMock).not.toHaveBeenCalled();
    expect(scopeGuard.destroy).not.toHaveBeenCalled();
  });
});
