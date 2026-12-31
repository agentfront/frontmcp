/**
 * The secrets authProvidersVault encrypts credentials in a shared store with: `authProvidersVault.keys`, else
 * `VAULT_SECRET` (else `JWT_SECRET`) with `VAULT_SECRET_PREVIOUS` (#1670).
 */
import 'reflect-metadata';

import {
  AUTH_PROVIDERS_VAULT,
  type AuthProvidersVault,
  type AuthProvidersVaultOptions,
  type CredentialProviderConfig,
} from '@frontmcp/auth';
import { MemoryStorageAdapter } from '@frontmcp/utils';

import type { FrontMcpLogger, ProviderType } from '../../../common';
import type ProviderRegistry from '../../../provider/provider.registry';
import { registerAuthProvidersVault } from '../auth-providers.providers';

const OLD_SECRET = 'old-vault-secret-for-rotation';
const NEW_SECRET = 'new-vault-secret-for-rotation';
const JWT_FALLBACK = /JWT_SECRET.*2\.0 requires VAULT_SECRET/;

const jira: CredentialProviderConfig = {
  name: 'jira',
  scope: 'user',
  loading: 'lazy',
  origins: ['https://jira.example.com'],
  factory: async () => null,
};

const envNames = ['VAULT_SECRET', 'VAULT_SECRET_PREVIOUS', 'JWT_SECRET'] as const;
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
  { registerAuthProvidersVault: register } = { registerAuthProvidersVault },
): Promise<AuthProvidersVault> {
  for (const name of envNames) {
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }
  const registered: ProviderType[] = [];
  const registry = {
    addDynamicProviders: async (providers: ProviderType[]) => void registered.push(...providers),
  } as unknown as ProviderRegistry;
  await register(registry, { providers: [jira], ...options }, storage, logger);
  const vaultProvider = registered.find(
    (provider) => String((provider as { provide?: unknown }).provide) === String(AUTH_PROVIDERS_VAULT),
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

describe('authProvidersVault falling back to JWT_SECRET', () => {
  it('warns once per process that 2.0 requires VAULT_SECRET, and keeps encrypting with JWT_SECRET', async () => {
    const storage = await connectedStorage();
    const first = mockLogger();
    const second = mockLogger();

    const vault = await vaultWith(storage, { JWT_SECRET: OLD_SECRET }, {}, first);
    await vault.storeCredential('s', 'jira', token, 'user', 'alice');
    await vaultWith(storage, { JWT_SECRET: OLD_SECRET }, {}, second);

    expect(first.warn.mock.calls.filter(([message]) => JWT_FALLBACK.test(message))).toHaveLength(1);
    expect(second.warn).not.toHaveBeenCalled();
    expect(JSON.stringify(first.warn.mock.calls)).not.toContain(OLD_SECRET);
    expect(await storedKid(storage)).toBe('authproviders-v1');
    expect(
      await (await vaultWith(storage, { VAULT_SECRET: OLD_SECRET })).getCredential('s', 'jira', 'user', 'alice'),
    ).toEqual(token);
  });

  it.each(['under-32-bytes', 'under,32,bytes'])(
    'names the way to a long VAULT_SECRET that keeps what a shorter JWT_SECRET encrypted (%s)',
    async (short) => {
      const storage = await connectedStorage();
      const logger = mockLogger();
      await jest.isolateModulesAsync(async () => {
        const vault = await vaultWith(
          storage,
          { JWT_SECRET: short },
          {},
          logger,
          await import('../auth-providers.providers'),
        );
        await vault.storeCredential('s', 'jira', token, 'user', 'alice');
        await vault.storeCredential('s', 'jira', token, 'user', 'bob');
      });
      const [message] = logger.warn.mock.calls[0];
      expect(message).toContain('set it to a long value, and VAULT_SECRET_PREVIOUS to the value of JWT_SECRET,');
      expect(message).toContain('If JWT_SECRET contains a comma, set authProvidersVault.keys instead');
      expect(message).not.toContain(short);

      const moved = { JWT_SECRET: short, VAULT_SECRET: NEW_SECRET };
      const without = await vaultWith(storage, moved);
      const withPrevious = short.includes(',')
        ? await vaultWith(storage, moved, { keys: [{ secret: NEW_SECRET }, { secret: short }] })
        : await vaultWith(storage, { ...moved, VAULT_SECRET_PREVIOUS: short });

      expect(await without.getCredential('s', 'jira', 'user', 'alice')).toBeNull();
      expect(await withPrevious.getCredential('s', 'jira', 'user', 'alice')).toEqual(token);
      expect(await withPrevious.getCredential('s', 'jira', 'user', 'bob')).toEqual(token);
    },
  );
});
