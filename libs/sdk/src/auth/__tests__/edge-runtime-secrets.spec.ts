/**
 * The server's secrets on Vercel's edge runtime, which gets the browser build of @frontmcp/utils and has a process.env:
 * they are read there, and mean what they mean on Node.
 */
import 'reflect-metadata';

import { AUTH_PROVIDERS_VAULT, type AuthProvidersVault, type CredentialProviderConfig } from '@frontmcp/auth';
import { MemoryStorageAdapter } from '@frontmcp/utils';

import { resolveApiKey } from '../../agent/adapters/adapter.factory';
import { App, type FrontMcpConfigInput, type FrontMcpLogger } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import type ProviderRegistry from '../../provider/provider.registry';
import type { Scope } from '../../scope/scope.instance';
import {
  getRequestStateKey,
  getRequestStateKeySource,
  resetRequestStateKey,
} from '../../transport/mcp-20260728/request-state';
import { registerAuthProvidersVault } from '../vault/auth-providers.providers';

jest.mock('#env', () => jest.requireActual('../../../../utils/src/env/browser-env'));

const NAMES = ['NODE_ENV', 'JWT_SECRET', 'VAULT_SECRET', 'VAULT_SECRET_PREVIOUS', 'MODEL_API_KEY'] as const;
const LONG_SECRET = 'a-made-up-secret-of-more-than-32-bytes';

@App({ id: 'desk', name: 'Desk' })
class DeskApp {}

async function start(auth: FrontMcpConfigInput['auth']): Promise<void> {
  const config = { info: { name: 'edge-secrets', version: '1.0.0' }, apps: [DeskApp], auth };
  const instance = await FrontMcpInstance.createForGraph(config);
  await Promise.all((instance.getScopes() as Scope[]).map((scope) => scope.dispose()));
}

const local = { mode: 'local', login: { unverified: true } } as const;

describe('the secrets of a server on an edge runtime', () => {
  const saved = new Map(NAMES.map((name) => [name, process.env[name]]));
  const runtime = globalThis as { EdgeRuntime?: string };

  function setEnv(env: Partial<Record<(typeof NAMES)[number], string>>): void {
    for (const name of NAMES) delete process.env[name];
    Object.assign(process.env, env);
    resetRequestStateKey();
  }

  beforeEach(() => {
    runtime.EdgeRuntime = 'edge-runtime';
  });

  afterEach(() => {
    delete runtime.EdgeRuntime;
    setEnv(Object.fromEntries([...saved].filter(([, value]) => value !== undefined)));
  });

  it.each([
    ['local', local],
    [
      'remote',
      {
        mode: 'remote',
        provider: 'https://idp.example.com',
        clientId: 'desk',
        providerConfig: { discoveryEnabled: false },
      },
    ],
  ] as const)('starts %s sign-in in production with JWT_SECRET, and not with an empty one', async (_mode, auth) => {
    setEnv({ NODE_ENV: 'production', JWT_SECRET: LONG_SECRET });
    await expect(start(auth as FrontMcpConfigInput['auth'])).resolves.toBeUndefined();

    setEnv({ NODE_ENV: 'production', JWT_SECRET: '' });
    await expect(start(auth as FrontMcpConfigInput['auth'])).rejects.toThrow('JWT_SECRET is required in production');
  });

  it.each([
    ['public', { mode: 'public' }],
    ['static', { mode: 'static', tokens: ['s'.repeat(40)] }],
  ] as const)('starts no %s server in production with a short JWT_SECRET', async (_mode, auth) => {
    setEnv({ NODE_ENV: 'production', JWT_SECRET: 'short' });
    await expect(start(auth as FrontMcpConfigInput['auth'])).rejects.toThrow('JWT_SECRET');

    setEnv({ NODE_ENV: 'production', JWT_SECRET: LONG_SECRET });
    await expect(start(auth as FrontMcpConfigInput['auth'])).resolves.toBeUndefined();
  });

  it('does not sign the state of a call with a short JWT_SECRET', () => {
    setEnv({ JWT_SECRET: 'short' });
    expect(getRequestStateKeySource()).toBe('per-process');
    expect(getRequestStateKey()).not.toEqual(new TextEncoder().encode('short'));
  });

  it('signs the state of a call with a secret that every instance has', () => {
    setEnv({ JWT_SECRET: LONG_SECRET });
    expect(getRequestStateKeySource()).toBe('JWT_SECRET');
  });

  it("finds the key of an agent's model", () => {
    setEnv({ MODEL_API_KEY: 'a-made-up-key' });
    expect(resolveApiKey({ env: 'MODEL_API_KEY' })).toBe('a-made-up-key');
    setEnv({ MODEL_API_KEY: '' });
    expect(() => resolveApiKey({ env: 'MODEL_API_KEY' })).toThrow('MODEL_API_KEY is not set');
  });

  describe('authProvidersVault in a shared store', () => {
    const jira: CredentialProviderConfig = {
      name: 'jira',
      scope: 'user',
      loading: 'lazy',
      origins: ['https://jira.example.com'],
      factory: async () => null,
    };
    const token = { type: 'bearer', token: 'a-made-up-token' } as const;
    const warn = jest.fn();

    async function vaultWith(storage: MemoryStorageAdapter, env: Parameters<typeof setEnv>[0]) {
      setEnv(env);
      const logger = { warn, info: jest.fn(), debug: jest.fn(), error: jest.fn() } as unknown as FrontMcpLogger;
      const registered: Array<{ provide?: unknown; useFactory?: unknown }> = [];
      const registry = { addDynamicProviders: async (added: typeof registered) => void registered.push(...added) };
      await registerAuthProvidersVault(registry as unknown as ProviderRegistry, { providers: [jira] }, storage, logger);
      const { useFactory } = registered.find(({ provide }) => provide === AUTH_PROVIDERS_VAULT) ?? {};
      return (useFactory as (...args: unknown[]) => AuthProvidersVault)(logger, undefined);
    }

    let storage: MemoryStorageAdapter;
    beforeEach(async () => {
      warn.mockClear();
      storage = new MemoryStorageAdapter({ enableSweeper: false });
      await storage.connect();
    });

    it('reads what an earlier VAULT_SECRET encrypted', async () => {
      const earlier = await vaultWith(storage, { NODE_ENV: 'production', VAULT_SECRET: LONG_SECRET });
      await earlier.storeCredential('s', 'jira', token, 'user', 'ada');

      const env = {
        NODE_ENV: 'production',
        VAULT_SECRET: 'the-next-made-up-secret',
        VAULT_SECRET_PREVIOUS: LONG_SECRET,
      };
      const rotated = await vaultWith(storage, env);

      await expect(rotated.getCredential('s', 'jira', 'user', 'ada')).resolves.toEqual(token);
    });

    it('needs a current secret beside an earlier one, in development too', async () => {
      const env = { NODE_ENV: 'development', VAULT_SECRET_PREVIOUS: LONG_SECRET };

      await expect(vaultWith(storage, env)).rejects.toThrow('VAULT_SECRET_PREVIOUS needs a current secret');
    });
  });
});
