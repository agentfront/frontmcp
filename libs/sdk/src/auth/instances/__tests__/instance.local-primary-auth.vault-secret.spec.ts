/**
 * LocalPrimaryAuth — the secret the credential vault and the secure store derive their keys from is
 * `VAULT_SECRET`, else `JWT_SECRET`. A `VAULT_SECRET` that is set but empty counts as unset (with a
 * warning): it used to give both an empty pepper, or stop the server when the secure store is on SQLite.
 */
import 'reflect-metadata';

import { LocalPrimaryAuth } from '../instance.local-primary-auth';

const JWT_SECRET = 'jwt-secret-for-the-vault-spec-32-bytes-min';
const VAULT_SECRET = 'vault-secret-for-the-vault-spec-32-bytes';

const savedEnv = { VAULT_SECRET: process.env['VAULT_SECRET'], JWT_SECRET: process.env['JWT_SECRET'] };

function setEnv(values: { VAULT_SECRET?: string; JWT_SECRET?: string }): void {
  for (const name of ['VAULT_SECRET', 'JWT_SECRET'] as const) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

afterEach(() => setEnv(savedEnv));

/** The peppers the credential vault and the secure store were built with, and the warnings logged. */
async function startWith(env: { VAULT_SECRET?: string; JWT_SECRET?: string }) {
  setEnv(env);
  const warn = jest.fn();
  const logger: Record<string, unknown> = {
    info: jest.fn(),
    warn,
    error: jest.fn(),
    debug: jest.fn(),
    verbose: jest.fn(),
  };
  logger['child'] = () => logger;
  const providers = {
    getActiveScope: () => ({
      logger,
      metadata: { http: { port: 3001 } },
      registryFlows: jest.fn().mockResolvedValue(undefined),
    }),
    injectProvider: jest.fn(),
    addDynamicProviders: jest.fn().mockResolvedValue(undefined),
  } as never;
  const auth = new LocalPrimaryAuth({ fullPath: '', onDispose: jest.fn() } as never, providers, {
    mode: 'local',
    secureStore: { scope: 'user' },
  } as never);
  await auth.ready;
  const pepperOf = (holder: unknown) =>
    new TextDecoder().decode((holder as { encryption: { pepper: Uint8Array } }).encryption.pepper);
  const internals = auth as unknown as { credentialVaultImpl: unknown; secureStoreBackendImpl: unknown };
  return {
    vaultPepper: pepperOf(internals.credentialVaultImpl),
    secureStorePepper: pepperOf(internals.secureStoreBackendImpl),
    warnings: warn.mock.calls.map(([message]) => String(message)),
  };
}

describe('LocalPrimaryAuth — VAULT_SECRET', () => {
  it('derives the vault and secure store keys from VAULT_SECRET when it is set', async () => {
    const started = await startWith({ VAULT_SECRET, JWT_SECRET });

    expect(started.vaultPepper).toBe(VAULT_SECRET);
    expect(started.secureStorePepper).toBe(VAULT_SECRET);
  });

  it.each([
    ['an empty', ''],
    ['a blank', '   '],
  ])('treats %s VAULT_SECRET as unset: JWT_SECRET is used, with a warning', async (_label, value) => {
    const started = await startWith({ VAULT_SECRET: value, JWT_SECRET });

    expect(started.vaultPepper).toBe(JWT_SECRET);
    expect(started.secureStorePepper).toBe(JWT_SECRET);
    expect(started.warnings.filter((message) => message.includes('VAULT_SECRET is set but empty'))).toHaveLength(1);
  });

  it('does not warn when VAULT_SECRET is not set', async () => {
    const started = await startWith({ JWT_SECRET });

    expect(started.vaultPepper).toBe(JWT_SECRET);
    expect(started.warnings.some((message) => message.includes('VAULT_SECRET is set but empty'))).toBe(false);
  });
});
