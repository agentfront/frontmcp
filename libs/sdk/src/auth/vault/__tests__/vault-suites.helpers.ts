/**
 * Server instances and request contexts for the vault's owner isolation, race and boundary suites (#1677): each
 * instance has its own vault on a store that several instances can share, and an accessor per request, as the SDK
 * builds them.
 */
import {
  type AuthProvidersLifecycleAccessor,
  type AuthProvidersRegistry,
  type AuthProvidersVault,
  type CredentialProviderConfig,
  type CredentialSource,
} from '@frontmcp/auth';
import { MemoryStorageAdapter, type StorageAdapter } from '@frontmcp/utils';

import { authInfoFromAuthorization } from '../../../common/utils/auth-info.utils';
import { type FrontMcpContext } from '../../../context/frontmcp-context';
import { FrontMcpContextStorage } from '../../../context/frontmcp-context-storage';
import { AuthProvidersConnect, type AuthProvidersConnectLink } from '../auth-providers.connect';
import { createAuthProvidersProviders } from '../auth-providers.providers';

/** Who sends a request: a subject, with the issuer of a token from another issuer and a tenant, or no one. */
export interface Caller {
  sub: string;
  principalIssuer?: string;
  tenant?: string;
}

export const logger = {
  child: () => logger,
  debug: () => undefined,
  verbose: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

type Def = { useFactory: (...args: unknown[]) => unknown };

export interface ServerInstance {
  registry: AuthProvidersRegistry;
  vault: AuthProvidersVault;
  connect: AuthProvidersConnect;
  /** The accessor of one request of the caller; no caller is a request without a token. */
  accessor(caller?: Caller): Promise<AuthProvidersLifecycleAccessor>;
}

export async function memoryStore(): Promise<MemoryStorageAdapter> {
  const storage = new MemoryStorageAdapter({ enableSweeper: false });
  await storage.connect();
  return storage;
}

/** A request's context, signed in as the caller with a token of the server's issuer unless it names another. */
export async function requestOf(caller?: Caller): Promise<FrontMcpContext> {
  const contexts = new FrontMcpContextStorage();
  const ctx = await contexts.runForHttpRequest({ headers: {} }, 'scope', () => contexts.getStoreOrThrow());
  if (caller) {
    ctx.updateAuthInfo(
      authInfoFromAuthorization({
        token: 'token',
        user: { iss: caller.principalIssuer ?? 'https://idp.example.com', sub: caller.sub },
        ...(caller.principalIssuer !== undefined && { principalIssuer: caller.principalIssuer }),
        ...(caller.tenant !== undefined && { tenant: caller.tenant }),
      }),
    );
  }
  return ctx;
}

/** One server instance on the store: one vault, and an accessor per request. */
export function serverOn(
  storage: StorageAdapter,
  providers: CredentialProviderConfig[],
  source?: CredentialSource,
): ServerInstance {
  const [registryDef, vaultDef, cacheDef, loaderDef, accessorDef] = createAuthProvidersProviders(
    { providers, ...(source && { source }) },
    { storage, pepper: 'vault-suites' },
  ) as unknown as Def[];
  const registry = registryDef.useFactory() as AuthProvidersRegistry;
  const vault = vaultDef.useFactory(logger) as AuthProvidersVault;
  const connect = new AuthProvidersConnect({
    registry,
    vault,
    storage,
    logger: logger as never,
    signingSecret: 's'.repeat(64),
    scopePath: '',
    fallbackOrigin: 'http://localhost',
  });
  return {
    registry,
    vault,
    connect,
    accessor: async (caller) =>
      accessorDef.useFactory(
        registry,
        vault,
        cacheDef.useFactory(),
        loaderDef.useFactory(logger),
        await requestOf(caller),
        logger,
      ) as AuthProvidersLifecycleAccessor,
  };
}

/** The link a connect page answers the caller of a request with, verified as the page would on submit. */
export async function connectLinkOf(
  server: ServerInstance,
  provider: string,
  caller?: Caller,
): Promise<AuthProvidersConnectLink | { signInRequired: true } | undefined> {
  const answer = server.connect.linkFor(provider, await requestOf(caller));
  if (!answer || 'signInRequired' in answer) return answer;
  const token = new URL(answer.url).searchParams.get('token') ?? '';
  return server.connect.verify(token);
}

export const apiKey = (key: string) => ({ type: 'api_key' as const, key, headerName: 'X-Api-Key' });

/** The key of an API key credential an accessor answers, or null. */
export async function keyOf(accessor: AuthProvidersLifecycleAccessor, provider: string): Promise<string | null> {
  const resolved = await accessor.get(provider);
  return resolved?.credential.type === 'api_key' ? resolved.credential.key : null;
}

/** How a call ended: its value, or the class and message of what it threw. */
export async function settle<T>(call: Promise<T>): Promise<{ value: T } | { error: string }> {
  try {
    return { value: await call };
  } catch (error) {
    return { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}
