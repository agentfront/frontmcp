/**
 * A `global` provider's credential is the server's: its factory and refresh get no caller identity, and a request can
 * refresh it only when the provider sets `refreshableByCaller: true` (#1692).
 */
import { MemoryStorageAdapter } from '@frontmcp/utils';

import { CredentialChangeRefusedError } from '../../errors/auth-internal.errors';
import type { AuthorizationVault } from '../../session';
import { AuthProvidersAccessorImpl } from '../auth-providers.accessor.impl';
import { AuthProvidersRegistry } from '../auth-providers.registry';
import {
  credentialProviderConfigSchema,
  type CredentialFactoryContext,
  type CredentialProviderConfig,
  type CredentialScope,
} from '../auth-providers.types';
import { AuthProvidersVault } from '../auth-providers.vault';
import { CredentialCache } from '../credential-cache';
import { LazyCredentialLoader } from '../credential-loaders/lazy-loader';

const CALLER_FIELDS = ['sessionId', 'userSub', 'userKey', 'userEmail', 'userName', 'appId', 'toolId'] as const;
const baseVault = {} as AuthorizationVault;
const alice = {
  sessionId: 'alice-session',
  userSub: 'alice',
  userKey: 'issuer|alice',
  userEmail: 'alice@example.com',
  userName: 'Alice',
  appId: 'crm',
  toolId: 'read_key',
  vault: baseVault,
};

const bearer = (token: string) => ({ type: 'bearer' as const, token });
const tokenOf = (resolved: { credential: unknown } | null) => (resolved?.credential as { token?: string })?.token;
const callerFieldsOf = (context: CredentialFactoryContext) => CALLER_FIELDS.filter((field) => field in context);

/** A server with one provider whose factory and refresh record the context they got. */
async function serverWith(scope: CredentialScope, extra: Partial<CredentialProviderConfig> = {}) {
  const seen: { factory: CredentialFactoryContext[]; refresh: CredentialFactoryContext[] } = {
    factory: [],
    refresh: [],
  };
  let issued = 0;
  const provider: CredentialProviderConfig = {
    name: 'api',
    scope,
    loading: 'lazy',
    metadata: { region: 'eu' },
    factory: async (context) => {
      seen.factory.push(context);
      return bearer(`factory-${++issued}`);
    },
    refresh: async (context) => {
      seen.refresh.push(context);
      return bearer(`refreshed-${++issued}`);
    },
    ...extra,
  };
  const storage = new MemoryStorageAdapter({ enableSweeper: false });
  await storage.connect();
  const vault = new AuthProvidersVault(storage, { pepper: 'global-caller-spec' });
  const registry = new AuthProvidersRegistry({ providers: [provider] });
  const request = () =>
    new AuthProvidersAccessorImpl(registry, vault, new CredentialCache(), new LazyCredentialLoader(), alice);
  return { seen, vault, request };
}

describe('the caller a provider sees, by scope', () => {
  it('gives its factory no caller identity, only the vault and its metadata', async () => {
    const server = await serverWith('global');

    await server.request().get('api');

    expect(server.seen.factory).toEqual([{ vault: baseVault, metadata: { region: 'eu' } }]);
  });

  it.each(['user', 'session'] as const)('gives a %s provider the caller identity', async (scope) => {
    const server = await serverWith(scope);

    await server.request().get('api');

    expect(callerFieldsOf(server.seen.factory[0])).toEqual(CALLER_FIELDS);
    expect(server.seen.factory[0]).toMatchObject({ userSub: 'alice', userEmail: 'alice@example.com' });
  });

  it('refuses refresh() from a request and leaves the stored credential unchanged', async () => {
    const server = await serverWith('global');
    await server.request().get('api');

    const refusal = server.request().refresh('api');

    await expect(refusal).rejects.toBeInstanceOf(CredentialChangeRefusedError);
    await expect(refusal).rejects.toThrow('set refreshableByCaller: true');
    expect(server.seen.refresh).toEqual([]);
    expect(await server.vault.getCredential('other-session', 'api', 'global')).toEqual(bearer('factory-1'));
    expect(tokenOf(await server.request().get('api'))).toBe('factory-1');
  });

  it('refuses get() with forceRefresh from a request, and runs no factory', async () => {
    const server = await serverWith('global');
    await server.request().get('api');

    await expect(server.request().get('api', { forceRefresh: true })).rejects.toBeInstanceOf(
      CredentialChangeRefusedError,
    );
    expect(server.seen.factory).toHaveLength(1);
    expect(await server.vault.getCredential('other-session', 'api', 'global')).toEqual(bearer('factory-1'));
  });

  it('lets a request refresh it with refreshableByCaller: true, with no caller identity', async () => {
    const server = await serverWith('global', { refreshableByCaller: true });
    await server.request().get('api');

    const refreshed = await server.request().refresh('api');

    expect(tokenOf(refreshed)).toBe('refreshed-2');
    expect(server.seen.refresh).toEqual([
      { vault: baseVault, metadata: { region: 'eu' }, existingCredential: bearer('factory-1') },
    ]);
    expect(await server.vault.getCredential('other-session', 'api', 'global')).toEqual(bearer('refreshed-2'));
  });

  it.each(['user', 'session'] as const)('lets the caller refresh a %s provider without opting in', async (scope) => {
    const server = await serverWith(scope);
    await server.request().get('api');

    expect(tokenOf(await server.request().refresh('api'))).toBe('refreshed-2');
    expect(server.seen.refresh[0]).toMatchObject({ userSub: 'alice', sessionId: 'alice-session' });
  });

  it('takes refreshableByCaller in the provider schema', () => {
    const parsed = credentialProviderConfigSchema.safeParse({
      name: 'api',
      scope: 'global',
      loading: 'lazy',
      factory: async () => null,
      refreshableByCaller: true,
    });

    expect(parsed.success).toBe(true);
  });
});
