/**
 * The secrets authProvidersVault encrypts credentials in a shared store with: `authProvidersVault.keys`, else
 * `VAULT_SECRET` with `VAULT_SECRET_PREVIOUS` (#1670), never `JWT_SECRET` (BC2-025).
 */
import 'reflect-metadata';

import {
  AUTH_PROVIDERS_VAULT,
  AuthProvidersVault,
  type AuthProvidersVaultOptions,
  type CredentialProviderConfig,
} from '@frontmcp/auth';
import { MemoryStorageAdapter } from '@frontmcp/utils';

import type { FrontMcpLogger, ProviderType } from '../../../common';
import type ProviderRegistry from '../../../provider/provider.registry';
import { registerAuthProvidersVault } from '../auth-providers.providers';

const OLD_SECRET = 'old-vault-secret-for-rotation';
const NEW_SECRET = 'new-vault-secret-for-rotation';
const RANDOM_KEY_WARNING = /VAULT_SECRET is not set: they are encrypted with a random key/;

const jira: CredentialProviderConfig = {
  name: 'jira',
  scope: 'user',
  loading: 'lazy',
  origins: ['https://jira.example.com'],
  factory: async () => null,
};

const envNames = ['VAULT_SECRET', 'VAULT_SECRET_PREVIOUS', 'JWT_SECRET', 'NODE_ENV'] as const;
const savedEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));

type Env = Partial<Record<(typeof envNames)[number], string>>;

function mockLogger(): FrontMcpLogger & { warn: jest.Mock } {
  return { warn: jest.fn(), info: jest.fn(), debug: jest.fn(), error: jest.fn(), verbose: jest.fn() } as never;
}

/** Register the vault on a shared store with the given environment, and build it as the server would. */
async function vaultWith(
  storage: MemoryStorageAdapter,
  env: Env,
  options: Partial<AuthProvidersVaultOptions> = {},
  logger = mockLogger(),
): Promise<AuthProvidersVault> {
  for (const name of envNames) {
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }
  const registered: ProviderType[] = [];
  const registry = {
    addDynamicProviders: async (providers: ProviderType[]) => void registered.push(...providers),
  } as unknown as ProviderRegistry;
  await registerAuthProvidersVault(registry, { providers: [jira], ...options }, storage, logger);
  const vaultProvider = registered.find(
    (provider) => (provider as { provide?: unknown }).provide === AUTH_PROVIDERS_VAULT,
  );
  return (vaultProvider as unknown as { useFactory: (...args: unknown[]) => AuthProvidersVault }).useFactory(
    logger,
    undefined,
  );
}

async function connectedStorage(): Promise<MemoryStorageAdapter> {
  const storage = new MemoryStorageAdapter({ enableSweeper: false });
  await storage.connect();
  return storage;
}

async function storedKid(storage: MemoryStorageAdapter): Promise<string> {
  const [key] = (await storage.keys('authproviders:user:*')).filter((each) => !each.includes('#'));
  return JSON.parse((await storage.get(key)) as string).kid;
}

const token = { type: 'bearer', token: 'jira-token-of-alice' } as const;

afterEach(() => {
  for (const name of envNames) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

describe('authProvidersVault secrets on a shared store', () => {
  it('is unchanged with only VAULT_SECRET set: the constant kid, and no warning', async () => {
    const storage = await connectedStorage();
    const logger = mockLogger();
    const vault = await vaultWith(storage, { VAULT_SECRET: OLD_SECRET, JWT_SECRET: 'jwt' }, {}, logger);

    await vault.storeCredential('s', 'jira', token, 'user', 'alice');

    expect(await storedKid(storage)).toBe('authproviders-v1');
    expect(
      await (await vaultWith(storage, { VAULT_SECRET: OLD_SECRET })).getCredential('s', 'jira', 'user', 'alice'),
    ).toEqual(token);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('reads credentials of the secret listed in VAULT_SECRET_PREVIOUS, and encrypts them again under VAULT_SECRET', async () => {
    const storage = await connectedStorage();
    await (await vaultWith(storage, { VAULT_SECRET: OLD_SECRET })).storeCredential('s', 'jira', token, 'user', 'alice');

    const rotated = await vaultWith(storage, {
      VAULT_SECRET: NEW_SECRET,
      VAULT_SECRET_PREVIOUS: ` unrelated-secret , ${OLD_SECRET} `,
    });

    expect(await rotated.getCredential('s', 'jira', 'user', 'alice')).toEqual(token);
    expect(await storedKid(storage)).toMatch(/^ap-/);
    expect(
      await (await vaultWith(storage, { VAULT_SECRET: NEW_SECRET })).getCredential('s', 'jira', 'user', 'alice'),
    ).toEqual(token);
  });

  it('reads none of them without VAULT_SECRET_PREVIOUS, and logs one warning naming it', async () => {
    const storage = await connectedStorage();
    const oldVault = await vaultWith(storage, { VAULT_SECRET: OLD_SECRET });
    for (const user of ['alice', 'bob']) await oldVault.storeCredential('s', 'jira', token, 'user', user);
    const logger = mockLogger();

    const vault = await vaultWith(storage, { VAULT_SECRET: NEW_SECRET }, {}, logger);

    expect(await vault.getCredential('s', 'jira', 'user', 'alice')).toBeNull();
    expect(await vault.getCredential('s', 'jira', 'user', 'bob')).toBeNull();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/VAULT_SECRET_PREVIOUS/);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(OLD_SECRET);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(NEW_SECRET);
  });

  it('refuses VAULT_SECRET_PREVIOUS without a current secret when it registers', async () => {
    const storage = await connectedStorage();

    await expect(vaultWith(storage, { VAULT_SECRET_PREVIOUS: OLD_SECRET })).rejects.toThrow(
      'VAULT_SECRET_PREVIOUS needs a current secret',
    );
  });

  it('takes authProvidersVault.keys over the environment', async () => {
    const storage = await connectedStorage();
    await (await vaultWith(storage, { VAULT_SECRET: OLD_SECRET })).storeCredential('s', 'jira', token, 'user', 'alice');
    const logger = mockLogger();

    const vault = await vaultWith(
      storage,
      { VAULT_SECRET: 'unrelated' },
      { keys: [{ kid: '2026-12', secret: NEW_SECRET }, { secret: OLD_SECRET }] },
      logger,
    );

    expect(await vault.getCredential('s', 'jira', 'user', 'alice')).toEqual(token);
    expect(await storedKid(storage)).toBe('2026-12');
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('authProvidersVault without VAULT_SECRET (BC2-025)', () => {
  it('never derives the key from JWT_SECRET in development: a random key, and a warning naming both', async () => {
    const storage = await connectedStorage();
    const logger = mockLogger();

    const vault = await vaultWith(storage, { JWT_SECRET: OLD_SECRET, NODE_ENV: 'development' }, {}, logger);
    await vault.storeCredential('s', 'jira', token, 'user', 'alice');

    expect(logger.warn.mock.calls.filter(([message]) => RANDOM_KEY_WARNING.test(message))).toHaveLength(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/set VAULT_SECRET to its value to read what 1\.x stored/);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(OLD_SECRET);
    expect(
      await (await vaultWith(storage, { VAULT_SECRET: OLD_SECRET })).getCredential('s', 'jira', 'user', 'alice'),
    ).toBeNull();
  });

  it('reads what 1.x encrypted under JWT_SECRET with VAULT_SECRET set to that value, or listed as previous', async () => {
    const storage = await connectedStorage();
    await new AuthProvidersVault(storage, { pepper: OLD_SECRET }).storeCredential('s', 'jira', token, 'user', 'alice');

    expect(
      await (await vaultWith(storage, { VAULT_SECRET: OLD_SECRET })).getCredential('s', 'jira', 'user', 'alice'),
    ).toEqual(token);
    expect(
      await (
        await vaultWith(storage, { VAULT_SECRET: NEW_SECRET, VAULT_SECRET_PREVIOUS: OLD_SECRET })
      ).getCredential('s', 'jira', 'user', 'alice'),
    ).toEqual(token);
  });

  it('refuses to start in production, with JWT_SECRET set, before it connects the store', async () => {
    const storage = new MemoryStorageAdapter({ enableSweeper: false });
    const connect = jest.spyOn(storage, 'connect');

    const failure = vaultWith(
      storage,
      { JWT_SECRET: OLD_SECRET, NODE_ENV: 'production' },
      { storage: { adapter: storage } },
    );

    await expect(failure).rejects.toMatchObject({
      code: 'VAULT_SECRET_REQUIRED',
      message: expect.stringContaining('authProvidersVault keeps credentials in authProvidersVault.storage'),
    });
    await expect(failure).rejects.not.toThrow(OLD_SECRET);
    expect(connect).not.toHaveBeenCalled();
  });

  it('refuses to start in production on a shared auth.tokenStorage too', async () => {
    await expect(vaultWith(await connectedStorage(), { NODE_ENV: 'production' })).rejects.toThrow(
      /VAULT_SECRET is required in production: authProvidersVault keeps credentials in auth\.tokenStorage/,
    );
  });

  it('starts in production with VAULT_SECRET or authProvidersVault.keys', async () => {
    const logger = mockLogger();

    await vaultWith(await connectedStorage(), { VAULT_SECRET: NEW_SECRET, NODE_ENV: 'production' }, {}, logger);
    await vaultWith(
      await connectedStorage(),
      { NODE_ENV: 'production' },
      { keys: [{ kid: '2026-12', secret: NEW_SECRET }] },
      logger,
    );

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('starts in production on a store of its own process, which needs no secret', async () => {
    const logger = mockLogger();
    const registry = { addDynamicProviders: async () => undefined } as unknown as ProviderRegistry;
    process.env['NODE_ENV'] = 'production';
    delete process.env['VAULT_SECRET'];

    for (const storage of [undefined, 'memory' as const]) {
      const close = await registerAuthProvidersVault(registry, { providers: [jira], storage }, undefined, logger);
      await close?.();
    }

    expect(logger.warn).not.toHaveBeenCalled();
  });
});
