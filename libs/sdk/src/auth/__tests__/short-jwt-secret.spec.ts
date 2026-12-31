/** The startup warning of a server that uses a JWT_SECRET under 32 bytes in place of a VAULT_SECRET. */
import 'reflect-metadata';

import { type CredentialProviderConfig } from '@frontmcp/auth';
import { MemoryStorageAdapter } from '@frontmcp/utils';

import { serveWithWarnings } from '../../__test-utils__/helpers/logged-warnings.helpers';
import { App } from '../../common';
import { resetShortJwtSecretWarning } from '../short-jwt-secret';

@App({ id: 'desk', name: 'Desk' })
class DeskApp {}

const SHORT = 'under-32-bytes';
const transparent = {
  mode: 'transparent',
  provider: 'https://idp.example.com',
  expectedAudience: 'https://desk.example.com',
};
const github: CredentialProviderConfig = {
  name: 'github',
  scope: 'user',
  loading: 'lazy',
  origins: ['https://api.github.com'],
  factory: async () => null,
};
const connect = { label: 'GitHub token', verify: async () => ({ ok: false as const, message: 'not used' }) };

describe('a JWT_SECRET under 32 bytes', () => {
  const NAMES = ['NODE_ENV', 'JWT_SECRET', 'VAULT_SECRET'] as const;
  const saved = NAMES.map((name) => [name, process.env[name]] as const);

  function setEnv(entries: ReadonlyArray<readonly [string, string | undefined]>): void {
    for (const [name, value] of entries) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  beforeEach(resetShortJwtSecretWarning);
  afterEach(() => setEnv(saved));

  async function warningsOf(
    config: object,
    env: { NODE_ENV?: string; JWT_SECRET?: string; VAULT_SECRET?: string } = { JWT_SECRET: SHORT },
  ): Promise<string[]> {
    setEnv(NAMES.map((name) => [name, env[name] ?? (name === 'NODE_ENV' ? 'production' : undefined)]));
    const { server, warnings } = await serveWithWarnings({ apps: [DeskApp], ...config });
    await server.dispose();
    return warnings.filter((message) => message.startsWith('JWT_SECRET is'));
  }

  it('is named once by a transparent server, with what it signs and what 2.0 does', async () => {
    const [warning, ...others] = await warningsOf({ auth: transparent });

    expect(others).toEqual([]);
    expect(warning).toContain('JWT_SECRET is under 32 bytes');
    expect(warning).toContain('signs requestState (elicit/sample) with it');
    expect(warning).toContain('2.0 does not use it for that');
    expect(warning).toContain('Set VAULT_SECRET to a long value');
    expect(warning).not.toContain('VAULT_SECRET_PREVIOUS');
    expect(warning).not.toContain(SHORT);
    expect(await warningsOf({ auth: transparent })).toEqual([]);
  });

  it('is named with the connect links and the stored credentials it is used for, and how to keep these', async () => {
    const [warning] = await warningsOf({
      auth: transparent,
      authProvidersVault: { storage: { adapter: new MemoryStorageAdapter() }, providers: [{ ...github, connect }] },
    });

    expect(warning).toContain(
      'signs requestState (elicit/sample), signs connect links, encrypts the credentials in authProvidersVault.storage',
    );
    expect(warning).toContain('Set VAULT_SECRET_PREVIOUS to the value of JWT_SECRET');
    expect(warning).toContain('If JWT_SECRET contains a comma, set authProvidersVault.keys instead');
  });

  it.each([
    ['in memory', { storage: 'memory' }],
    [
      'under secrets of their own',
      { storage: { adapter: new MemoryStorageAdapter() }, keys: [{ secret: 'k'.repeat(32) }] },
    ],
  ])('is not named for credentials %s', async (_where, vault) => {
    const [warning] = await warningsOf({
      auth: transparent,
      authProvidersVault: { ...vault, providers: [github] },
    });

    expect(warning).toContain('signs requestState');
    expect(warning).not.toContain('credentials');
  });

  it.each([
    ['a JWT_SECRET of 32 bytes', { JWT_SECRET: 'j'.repeat(32) }],
    ['a VAULT_SECRET beside it', { JWT_SECRET: SHORT, VAULT_SECRET: 'a-made-up-vault-secret' }],
    ['neither', {}],
  ])('is not named with %s', async (_case, env) => {
    expect(await warningsOf({ auth: transparent }, env)).toEqual([]);
  });

  it('is left to a sign-in mode that checks it itself', async () => {
    const warnings = await warningsOf(
      { auth: { mode: 'local', login: { unverified: true } } },
      { NODE_ENV: 'development', JWT_SECRET: SHORT },
    );

    expect(warnings).toEqual([expect.stringContaining('HS256 wants at least 32')]);
  });
});
