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
  AuthInvalidInputError,
  AuthProvidersAccessorImpl,
  AuthProvidersRegistry,
  AuthProvidersVault,
  connectAuthProvidersVaultStorage,
  createUpstreamRevoker,
  CredentialCache,
  credentialUserOwner,
  InMemoryAuthorizationVault,
  isOrchestratedMode,
  isPublicMode,
  isQualifiedUser,
  LazyCredentialLoader,
  secretFromEnv,
  UNIDENTIFIED_SESSION_PREFIX,
  VaultSecretRequiredError,
  type AuthorizationVault,
  type AuthProvidersVaultKey,
  type AuthProvidersVaultOptions,
  type CredentialChangeCaller,
  type CredentialFactoryContext,
  type CredentialPrincipal,
} from '@frontmcp/auth';
import { ProviderScope, type Token } from '@frontmcp/di';
import {
  bytesToHex,
  createStorage,
  getEnv,
  hkdfSha256,
  isProduction,
  randomBytes,
  randomUUID,
  type StorageAdapter,
} from '@frontmcp/utils';

import { defaultHttpPort, FrontMcpLogger, getPinnedPublicUrl, type ProviderType } from '../../common';
import { getVercelProductionUrl } from '../../common/utils/vercel-url.utils';
import type { FrontMcpContext } from '../../context/frontmcp-context';
import { FRONTMCP_CONTEXT } from '../../context/frontmcp-context.provider';
import { oauthBasePath } from '../../flows/flow.http-path';
import type ProviderRegistry from '../../provider/provider.registry';
import { credentialUserOf } from '../credential-principal.utils';
import { sessionScopeIdentity } from '../session-scope-identity';
import { isJwtSecretPassedOver, signingSecretFromEnv } from '../signing-secret';
import {
  AUTH_PROVIDERS_CONNECT,
  AuthProvidersConnect,
  clientAsksByFormElicitation,
  clientAsksByUrlElicitation,
  noteUnboundConnectLinks,
  principalOf,
} from './auth-providers.connect';
import { CREDENTIAL_CACHE } from './credential-cache';
import type { CredentialChanges } from './credential-changes';
import { CREDENTIAL_CHANGES } from './credential-changes.token';
import { noteHandedOutCredential } from './credential-exposure';
import { registeredToolOwner } from './registered-tool-owner';

/**
 * Token for lazy loader (internal use)
 */
export const LAZY_CREDENTIAL_LOADER = Symbol.for('frontmcp:LAZY_CREDENTIAL_LOADER') as Token<LazyCredentialLoader>;

/** Where the vault keeps credentials between requests, and the secrets their encryption keys are derived from */
export interface AuthProvidersVaultStore {
  storage: StorageAdapter;
  /** The store a `CredentialStoreUnavailableError` names: `memory`, `redis`, `sqlite`, `adapter`, `auth.tokenStorage`... */
  name?: string;
  pepper?: string;
  /** Earlier secrets, which still decrypt what was written under them */
  previousPeppers?: string[];
  /** `authProvidersVault.keys`, in place of `pepper` and `previousPeppers` */
  keys?: AuthProvidersVaultKey[];
}

type VaultSecrets = Omit<AuthProvidersVaultStore, 'storage' | 'name'>;

const CONNECT_LINK_KEY_INFO = new TextEncoder().encode('frontmcp-authproviders-connect-link-v1');

/** Where the connect pages of the providers that declare `connect` are served, and the secret their links are signed with */
export interface AuthProvidersConnectSite {
  scopePath: string;
  /** The origin a link names when the request that makes it has no URL (stdio, `createDirect()`) */
  fallbackOrigin: string;
  signingSecret: string;
  serverName: string;
  /** `authProvidersVault.confirmationCode`; unset, links ask for a code where no browser binds them */
  confirmationCode?: boolean;
  /** Whether the client of a request is asked to open a page by URL elicitation */
  asksByUrlElicitation: (ctx: FrontMcpContext) => boolean;
  /** Whether the client of a request can show the user a form elicitation */
  asksByFormElicitation: (ctx: FrontMcpContext) => boolean;
  /** Whether a link opens only in a browser signed in as its user (`auth.connect.requireSignedInBrowser`) */
  linksBoundToBrowser: () => boolean;
  /** The issuer the scope's own users are kept under, on a server whose apps sign in apart. */
  userStoreIssuer?: string;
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
  /** The issuer the scope's own users are kept under (`userStoreIssuerOf`); none keeps the bare subject. */
  userStoreIssuer?: string,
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
    useFactory: (logger: FrontMcpLogger, changes?: CredentialChanges, registry?: AuthProvidersRegistry) =>
      new AuthProvidersVault(store.storage, {
        namespace: options.namespace,
        defaultCacheTtl: options.defaultCacheTtl,
        pepper: store.pepper,
        previousPeppers: store.previousPeppers,
        keys: store.keys,
        logger,
        onChange: (event) => changes?.emit(event),
        source: options.source,
        legacyKeyScan: options.legacyKeyScan,
        onStoreError: options.onStoreError,
        storeName: store.name,
        userStoreIssuer,
        ...(registry && {
          knownProviders: () => registry.getNames(),
          connectionProviders: (scope) =>
            registry
              .getByScope(scope)
              .filter(({ connections }) => connections)
              .map(({ name }) => name),
          upstreamRevoker: createUpstreamRevoker(registry, logger, changes && ((use) => changes.emitUse(use))),
        }),
      }),
    inject: () => [FrontMcpLogger, CREDENTIAL_CHANGES, AUTH_PROVIDERS_REGISTRY] as const,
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
      changes?: CredentialChanges,
    ) => {
      // Build factory context from FrontMcpContext. `sessionId` keys `session`-scoped credentials:
      // the verified session, else the signed-in caller; an anonymous caller without a verified
      // session gets an id of its own that no other request has, so nothing is shared or kept.
      // Never `ctx.sessionId`, which under MCP 2026-07-28 is the `mcp-session-id` the client sent.
      const signedIn = credentialUserOf(ctx.authInfo);
      const principal = signedIn && principalOf(signedIn.sub, ctx, userStoreIssuer);
      const userKey = principal ? userKeyOf(principal) : undefined;
      // A `global` provider's factory gets none of this but `vault` (LazyCredentialLoader): its credential is the server's
      const factoryContext = {
        sessionId: sessionScopeIdentity(ctx) ?? `${UNIDENTIFIED_SESSION_PREFIX}${randomUUID()}`,
        userSub: signedIn?.sub,
        ...(userKey !== undefined && { userKey }),
        userEmail: signedIn?.email,
        userName: signedIn?.name,
        // appId and toolId are not available in FrontMcpContext,
        // they can be set by the tool flow when calling the accessor
        vault: baseVault,
      } satisfies CredentialFactoryContext;

      const caller: CredentialChangeCaller = {
        ...(principal && { user: principal }),
        ...(ctx.verifiedSessionId !== undefined && { sessionId: ctx.verifiedSessionId }),
      };
      return new AuthProvidersAccessorImpl(
        registry,
        vault,
        cache,
        loader,
        factoryContext,
        logger,
        caller,
        options.source,
        options.redactToolResults === false
          ? undefined
          : (providerName, credential) => noteHandedOutCredential(ctx, providerName, credential),
        changes && ((use) => changes.emitUse(use)),
      );
    },
    inject: () =>
      [
        AUTH_PROVIDERS_REGISTRY,
        AUTH_PROVIDERS_VAULT,
        CREDENTIAL_CACHE,
        LAZY_CREDENTIAL_LOADER,
        FRONTMCP_CONTEXT,
        FrontMcpLogger,
        CREDENTIAL_CHANGES,
      ] as const,
  });

  return providers;
}

/**
 * The caller's subject qualified for `user`-scoped credentials, when they are not kept for the bare subject: with the
 * caller's tenant, or with the issuer of a token from another issuer than the server's own (`additionalIssuers`,
 * `verifyIssuer: false`), whose subject names a user only together with it. The vault keeps a qualified user apart
 * from every bare subject; tokens of the server's own issuer keep the subject's key.
 */
function userKeyOf(principal: CredentialPrincipal): string | undefined {
  const owner = credentialUserOwner(principal);
  return isQualifiedUser(owner) ? owner.qualified : undefined;
}

/** The provider behind the connect pages of the providers that declare `connect`, built after the vault it keeps to. */
function createAuthProvidersConnectProvider(
  storage: StorageAdapter,
  connectSite: AuthProvidersConnectSite,
): ProviderType {
  return {
    provide: AUTH_PROVIDERS_CONNECT,
    scope: ProviderScope.GLOBAL,
    name: 'AuthProvidersConnect',
    useFactory: (registry: AuthProvidersRegistry, vault: AuthProvidersVault, logger: FrontMcpLogger) =>
      new AuthProvidersConnect({ registry, vault, storage, logger, ...connectSite }),
    inject: () => [AUTH_PROVIDERS_REGISTRY, AUTH_PROVIDERS_VAULT, FrontMcpLogger] as const,
  };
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
 * @throws VaultSecretRequiredError in production, for a shared store without `VAULT_SECRET` or `authProvidersVault.keys`
 */
export async function registerAuthProvidersVault(
  providers: ProviderRegistry,
  options: AuthProvidersVaultOptions | undefined,
  tokenStorage: StorageAdapter | undefined,
  logger: FrontMcpLogger,
  /** The issuer the scope's own users are kept under (`userStoreIssuerOf`); none keeps the bare subject. */
  userStoreIssuer?: string,
): Promise<(() => Promise<void>) | undefined> {
  if (!isAuthProvidersEnabled(options)) return undefined;
  if (options.source !== undefined && typeof options.source?.get !== 'function') {
    throw new AuthInvalidInputError('authProvidersVault.source must implement CredentialSource: get(request) at least');
  }
  if (options.source?.deleteIf && !options.source.delete) {
    throw new AuthInvalidInputError(
      'authProvidersVault.source has deleteIf() without delete(): it deletes the credentials deleteIf() is not used for',
    );
  }
  noteUnappliedProviderOptions(options, logger);
  const { close, ...store } = await vaultStoreOf(options, tokenStorage, logger);
  try {
    // Credential factories' vault binds a consented tool to the app that registered it
    const baseVault = new InMemoryAuthorizationVault({
      toolOwner: registeredToolOwner(() => providers.getActiveScope()),
    });
    await providers.addDynamicProviders(createAuthProvidersProviders(options, store, baseVault, userStoreIssuer));
    const connectSite = connectSiteOf(providers, options, logger);
    if (connectSite) {
      await providers.addDynamicProviders([
        createAuthProvidersConnectProvider(store.storage, { ...connectSite, userStoreIssuer }),
      ]);
    }
  } catch (error) {
    // A store the vault opened is closed when its providers cannot be registered
    await close?.();
    throw error;
  }
  return close;
}

/** Say at startup, per provider, which of its options are accepted but not applied yet (`loading: 'eager'`, `required`). */
function noteUnappliedProviderOptions(options: AuthProvidersVaultOptions, logger: FrontMcpLogger): void {
  for (const provider of options.providers ?? []) {
    const unapplied = [
      ...(provider.loading === 'eager' ? ["loading: 'eager' (it loads on first access, as a lazy provider does)"] : []),
      ...(provider.required !== undefined ? ["required (a tool's own authProviders entry decides)"] : []),
    ];
    if (unapplied.length === 0) continue;
    logger.warn(
      `authProvidersVault provider "${provider.name}" sets options not applied yet: ${unapplied.join('; ')}.`,
    );
  }
}

/** The store the vault keeps credentials in, the secret they are encrypted with, and what closes a store it opened. */
async function vaultStoreOf(
  options: AuthProvidersVaultOptions,
  tokenStorage: StorageAdapter | undefined,
  logger: FrontMcpLogger,
): Promise<AuthProvidersVaultStore & { close?: () => Promise<void> }> {
  if (options.storage !== undefined) {
    const secrets =
      options.storage === 'memory' ? {} : sharedStoreSecrets(options, 'authProvidersVault.storage', logger);
    const { storage, ownedByServer } = await connectAuthProvidersVaultStorage(options.storage);
    const name = options.storage === 'memory' ? 'memory' : Object.keys(options.storage)[0];
    return { storage, name, ...secrets, close: ownedByServer ? () => storage.disconnect() : undefined };
  }
  if (tokenStorage && options.useSharedStorage !== false) {
    return {
      storage: tokenStorage,
      name: 'auth.tokenStorage',
      ...sharedStoreSecrets(options, 'auth.tokenStorage', logger),
    };
  }
  const storage = await createStorage({ type: 'memory' });
  return { storage, name: 'memory', close: () => storage.disconnect() };
}

/**
 * Where the scope serves connect pages, and the secret their links are signed with: `VAULT_SECRET`, else a `JWT_SECRET`
 * of 32 bytes or more, else a random key of this process, with a warning. Undefined when no provider declares `connect`. Unlike the
 * credentials' key, it may come from `JWT_SECRET`: a link lives minutes, keeps nothing at rest, and gets a key of its own.
 */
function connectSiteOf(
  providers: ProviderRegistry,
  options: AuthProvidersVaultOptions,
  logger: FrontMcpLogger,
): AuthProvidersConnectSite | undefined {
  if (!options.providers?.some((provider) => provider.connect)) return undefined;
  const scope = providers.getActiveScope();
  const secret = signingSecretFromEnv()?.secret;
  // A server says so itself when it starts, for all it signs
  if (!secret && !isJwtSecretPassedOver()) {
    logger.warn(
      'authProvidersVault connect links are signed with a random key of this process, since neither VAULT_SECRET nor ' +
        'JWT_SECRET is set: a link works only on the instance that made it, until it restarts.',
    );
  }
  const keyMaterial = secret ? new TextEncoder().encode(secret) : randomBytes(32);
  const port = scope.metadata.http?.port ?? defaultHttpPort();
  const linksBoundToBrowser = () =>
    (scope.auth as { requiresSignedInBrowser?: boolean } | undefined)?.requiresSignedInBrowser === true;
  const signsUsersIn = scope.metadata.auth !== undefined && !isPublicMode(scope.metadata.auth);
  if (signsUsersIn && !linksBoundToBrowser()) {
    noteUnboundConnectLinks(
      { option: 'authProvidersVault.confirmationCode', pages: 'The connect pages of authProvidersVault' },
      options.confirmationCode,
      scope.metadata,
      logger,
    );
  }
  const { auth } = scope.metadata;
  const issuer = auth && isOrchestratedMode(auth) ? auth.local?.issuer : undefined;
  const configuredOrigin = getPinnedPublicUrl() ?? URL.parse(issuer ?? '')?.origin;
  const vercelUrl = getEnv('FRONTMCP_PUBLIC_HOST')?.trim() ? undefined : getVercelProductionUrl();
  return {
    serverName: scope.metadata.info.name,
    scopePath: oauthBasePath(scope),
    fallbackOrigin: configuredOrigin ?? vercelUrl ?? `http://localhost:${port}`,
    // A key of its own, so a connect link is never a token anything else signed with the same secret accepts
    signingSecret: bytesToHex(hkdfSha256(keyMaterial, new Uint8Array(0), CONNECT_LINK_KEY_INFO, 32)),
    ...(options.confirmationCode !== undefined && { confirmationCode: options.confirmationCode }),
    asksByUrlElicitation: (ctx) => clientAsksByUrlElicitation(scope.notifications, ctx),
    asksByFormElicitation: (ctx) => clientAsksByFormElicitation(scope.notifications, ctx),
    linksBoundToBrowser,
  };
}

/**
 * The secrets credentials in a shared store are encrypted with: `authProvidersVault.keys`, else `VAULT_SECRET` with the
 * comma-separated `VAULT_SECRET_PREVIOUS`, never `JWT_SECRET`. Without one, production refuses to start, and
 * development and tests encrypt with a random key of the process, with a warning.
 *
 * @throws VaultSecretRequiredError in production without `VAULT_SECRET` or `keys`
 */
function sharedStoreSecrets(options: AuthProvidersVaultOptions, store: string, logger: FrontMcpLogger): VaultSecrets {
  if (options.keys?.length) return { keys: options.keys };
  const pepper = secretFromEnv('VAULT_SECRET');
  // Without a current secret an edge runtime starts in development, as it does not see the earlier ones
  const previous = pepper ? secretFromEnv('VAULT_SECRET_PREVIOUS') : getEnv('VAULT_SECRET_PREVIOUS');
  const previousPeppers = (previous ?? '')
    .split(',')
    .map((secret) => secret.trim())
    .filter(Boolean);
  if (!pepper && previousPeppers.length > 0) {
    throw new AuthInvalidInputError(
      'VAULT_SECRET_PREVIOUS needs a current secret: set VAULT_SECRET to the secret to encrypt with',
    );
  }
  if (pepper) return { pepper, previousPeppers };
  if (isProduction()) throw new VaultSecretRequiredError(store);
  logger.warn(
    `authProvidersVault keeps credentials in ${store}, but VAULT_SECRET is not set: they are encrypted with a random ` +
      'key of this process, so other instances and a restart do not find them, and production refuses to start.' +
      (secretFromEnv('JWT_SECRET')
        ? ' 2.0 no longer derives the key from JWT_SECRET: set VAULT_SECRET to its value to read what 1.x stored.'
        : '') +
      ' (https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-025-the-authproviders-vault-requires-vault_secret)',
  );
  return {};
}
