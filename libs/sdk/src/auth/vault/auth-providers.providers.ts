/**
 * AuthProviders DI Providers
 *
 * Defines dependency injection providers for the AuthProviders vault system.
 * These providers are registered at scope initialization when AuthProviders is enabled.
 */

import {
  AUTH_PROVIDERS_ACCESSOR,
  AUTH_PROVIDERS_REGISTRY,
  AUTH_PROVIDERS_VAULT,
  AuthProvidersAccessorImpl,
  AuthProvidersRegistry,
  AuthProvidersVault,
  connectAuthProvidersVaultStorage,
  CredentialCache,
  InMemoryAuthorizationVault,
  isAnonymousSubject,
  LazyCredentialLoader,
  tenantOf,
  UNIDENTIFIED_SESSION_PREFIX,
  type AuthorizationVault,
  type AuthProvidersVaultOptions,
  type CredentialChangeCaller,
  type CredentialFactoryContext,
  type CredentialPrincipal,
} from '@frontmcp/auth';
import { ProviderScope, type Token } from '@frontmcp/di';
import { createStorage, getEnv, randomUUID, type StorageAdapter } from '@frontmcp/utils';

import {
  FrontMcpLogger,
  issuerSubjectKey,
  issuerTenantSubjectKey,
  resolveIssuer,
  type ProviderType,
} from '../../common';
import type { FrontMcpContext } from '../../context/frontmcp-context';
import { FRONTMCP_CONTEXT } from '../../context/frontmcp-context.provider';
import type ProviderRegistry from '../../provider/provider.registry';
import { sessionScopeIdentity } from '../session-scope-identity';
import { CREDENTIAL_CACHE } from './credential-cache';
import type { CredentialChanges } from './credential-changes';
import { CREDENTIAL_CHANGES } from './credential-changes.token';

/**
 * Token for lazy loader (internal use)
 */
export const LAZY_CREDENTIAL_LOADER = Symbol.for('frontmcp:LAZY_CREDENTIAL_LOADER') as Token<LazyCredentialLoader>;

/** Where the vault keeps credentials between requests, and the secret their encryption key is derived from */
export interface AuthProvidersVaultStore {
  storage: StorageAdapter;
  pepper?: string;
}

/**
 * Create providers for AuthProviders vault system
 *
 * @param options - Vault configuration options
 * @param store - Where the vault keeps credentials between requests
 * @param baseVault - AuthorizationVault handed to credential factories
 * @returns Array of provider definitions
 */
export function createAuthProvidersProviders(
  options: AuthProvidersVaultOptions,
  store: AuthProvidersVaultStore,
  baseVault: AuthorizationVault = new InMemoryAuthorizationVault(),
): ProviderType[] {
  const providers: ProviderType[] = [];

  // 1. AuthProvidersRegistry - GLOBAL scope (singleton)
  providers.push({
    provide: AUTH_PROVIDERS_REGISTRY,
    scope: ProviderScope.GLOBAL,
    name: 'AuthProvidersRegistry',
    useFactory: () => new AuthProvidersRegistry(options),
  });

  // 2. AuthProvidersVault - GLOBAL scope (singleton)
  providers.push({
    provide: AUTH_PROVIDERS_VAULT,
    scope: ProviderScope.GLOBAL,
    name: 'AuthProvidersVault',
    useFactory: (logger: FrontMcpLogger, changes?: CredentialChanges) =>
      new AuthProvidersVault(store.storage, {
        namespace: options.namespace,
        defaultCacheTtl: options.defaultCacheTtl,
        pepper: store.pepper,
        logger,
        onChange: (event) => changes?.emit(event),
      }),
    inject: () => [FrontMcpLogger, CREDENTIAL_CHANGES] as const,
  });

  // 3. CredentialCache - one per request: built from the request context, so a session never keeps a revoked copy
  providers.push({
    provide: CREDENTIAL_CACHE,
    scope: ProviderScope.CONTEXT,
    name: 'CredentialCache',
    useFactory: (_requestContext: FrontMcpContext) => new CredentialCache(options.maxCredentialsPerSession ?? 100),
    inject: () => [FRONTMCP_CONTEXT] as const,
  });

  // 4. LazyCredentialLoader - CONTEXT scope (per request/session)
  providers.push({
    provide: LAZY_CREDENTIAL_LOADER,
    scope: ProviderScope.CONTEXT,
    name: 'LazyCredentialLoader',
    useFactory: (logger: FrontMcpLogger) => new LazyCredentialLoader(logger),
    inject: () => [FrontMcpLogger] as const,
  });

  // 5. AuthProvidersAccessor - CONTEXT scope (main API)
  providers.push({
    provide: AUTH_PROVIDERS_ACCESSOR,
    scope: ProviderScope.CONTEXT,
    name: 'AuthProvidersAccessor',
    useFactory: (
      registry: AuthProvidersRegistry,
      vault: AuthProvidersVault,
      cache: CredentialCache,
      loader: LazyCredentialLoader,
      ctx: FrontMcpContext,
      logger: FrontMcpLogger,
    ) => {
      // Build factory context from FrontMcpContext. `sessionId` keys `session`-scoped credentials:
      // the verified session, else the signed-in caller; an anonymous caller without a verified
      // session gets an id of its own that no other request has, so nothing is shared or kept.
      // Never `ctx.sessionId`, which under MCP 2026-07-28 is the `mcp-session-id` the client sent.
      const user = ctx.authInfo?.user;
      const signedIn = user && !isAnonymousSubject(user.sub) ? user : undefined;
      const principal = signedIn && principalOf(signedIn.sub, ctx);
      const userKey = signedIn ? userKeyOf(ctx.authInfo, tenantOf(ctx.authInfo), signedIn.sub) : undefined;
      const factoryContext: CredentialFactoryContext = {
        sessionId: sessionScopeIdentity(ctx) ?? `${UNIDENTIFIED_SESSION_PREFIX}${randomUUID()}`,
        userSub: signedIn?.sub,
        ...(userKey !== undefined && { userKey }),
        userEmail: signedIn?.email,
        userName: signedIn?.name,
        // appId and toolId are not available in FrontMcpContext,
        // they can be set by the tool flow when calling the accessor
        vault: baseVault,
      };

      const caller: CredentialChangeCaller = {
        ...(principal && { user: principal }),
        ...(ctx.verifiedSessionId !== undefined && { sessionId: ctx.verifiedSessionId }),
      };
      return new AuthProvidersAccessorImpl(registry, vault, cache, loader, factoryContext, logger, caller);
    },
    inject: () =>
      [
        AUTH_PROVIDERS_REGISTRY,
        AUTH_PROVIDERS_VAULT,
        CREDENTIAL_CACHE,
        LAZY_CREDENTIAL_LOADER,
        FRONTMCP_CONTEXT,
        FrontMcpLogger,
      ] as const,
  });

  return providers;
}

/** A signed-in caller as their credentials are kept: their subject, with their token's issuer and their tenant. */
function principalOf(sub: string, ctx: FrontMcpContext): CredentialPrincipal {
  const issuer = resolveIssuer(ctx.authInfo);
  const tenantId = tenantOf(ctx.authInfo);
  return { sub, ...(issuer && { issuer }), ...(tenantId !== undefined && { tenantId }) };
}

/**
 * The caller's subject qualified for `user`-scoped credentials, when they are not kept for the bare subject: with the
 * caller's tenant, or with the issuer of a token from another issuer than the server's own (`additionalIssuers`,
 * `verifyIssuer: false`), whose subject names a user only together with it. The vault keeps a qualified user apart
 * from every bare subject; tokens of the server's own issuer keep the subject's key.
 */
function userKeyOf(
  authInfo: FrontMcpContext['authInfo'],
  tenant: string | undefined,
  subject: string,
): string | undefined {
  if (tenant !== undefined) {
    return issuerTenantSubjectKey(resolveIssuer(authInfo as Partial<Record<string, unknown>>), tenant, subject);
  }
  const principalIssuer = authInfo?.extra?.['principalIssuer'];
  return typeof principalIssuer === 'string' && principalIssuer !== ''
    ? issuerSubjectKey(principalIssuer, subject)
    : undefined;
}

/**
 * Check if AuthProviders should be enabled based on options
 */
export function isAuthProvidersEnabled(options?: AuthProvidersVaultOptions): options is AuthProvidersVaultOptions {
  if (options?.enabled === false) {
    return false;
  }

  if (options?.enabled === true) {
    return true;
  }

  // Auto-enable if providers are registered
  return (options?.providers?.length ?? 0) > 0;
}

/**
 * Register the providers behind `this.authProviders` in a scope, when `@FrontMcp({ authProvidersVault })` enables them.
 *
 * Credentials go to `authProvidersVault.storage` when it is set. Otherwise, to the store of a Redis or SQLite
 * `auth.tokenStorage` unless `useSharedStorage` is false, else to an in-memory store of the scope.
 *
 * @param tokenStorage - The connected store of the scope's `auth.tokenStorage`, when it is Redis or SQLite
 * @returns Closes the store the vault opened, or undefined when it uses a store the server or you close
 */
export async function registerAuthProvidersVault(
  providers: ProviderRegistry,
  options: AuthProvidersVaultOptions | undefined,
  tokenStorage: StorageAdapter | undefined,
  logger: FrontMcpLogger,
): Promise<(() => Promise<void>) | undefined> {
  if (!isAuthProvidersEnabled(options)) return undefined;

  if (options.storage !== undefined) {
    const { storage, ownedByServer } = await connectAuthProvidersVaultStorage(options.storage);
    const pepper = options.storage === 'memory' ? undefined : sharedStorePepper('authProvidersVault.storage', logger);
    return registerOn(providers, options, { storage, pepper }, ownedByServer ? () => storage.disconnect() : undefined);
  }

  if (tokenStorage && options.useSharedStorage !== false) {
    const pepper = sharedStorePepper('auth.tokenStorage', logger);
    return registerOn(providers, options, { storage: tokenStorage, pepper }, undefined);
  }

  const storage = await createStorage({ type: 'memory' });
  return registerOn(providers, options, { storage }, () => storage.disconnect());
}

/** Register the providers on a store; a store the vault opened is closed when that fails. */
async function registerOn(
  providers: ProviderRegistry,
  options: AuthProvidersVaultOptions,
  store: AuthProvidersVaultStore,
  close: (() => Promise<void>) | undefined,
): Promise<(() => Promise<void>) | undefined> {
  try {
    await providers.addDynamicProviders(createAuthProvidersProviders(options, store));
  } catch (error) {
    await close?.();
    throw error;
  }
  return close;
}

/** The secret credentials in a shared store are encrypted with: `VAULT_SECRET`, else `JWT_SECRET`; warns without one. */
function sharedStorePepper(store: string, logger: FrontMcpLogger): string | undefined {
  const pepper = getEnv('VAULT_SECRET') || getEnv('JWT_SECRET');
  if (!pepper) {
    logger.warn(
      `authProvidersVault keeps credentials in ${store}, but neither VAULT_SECRET nor JWT_SECRET is set: ` +
        'they are encrypted with a random key of this process, so other instances and a restart do not find them.',
    );
  }
  return pepper;
}
