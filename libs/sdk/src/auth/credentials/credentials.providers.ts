/**
 * Credentials DI Providers (Checkpoint 3b)
 *
 * Registers the per-request {@link CredentialsAccessor} (`this.credentials`).
 * The vault itself is a GLOBAL singleton owned by LocalPrimaryAuth; the accessor
 * is CONTEXT-scoped because it must resolve the CURRENT request's authenticated
 * subject (from {@link FrontMcpContext}) before reading the vault.
 */

import {
  connectAccountOf,
  CREDENTIALS_ACCESSOR,
  CredentialsAccessorImpl,
  credentialUserOwner,
  type SessionCredentialVault,
  type UserStoreOwner,
} from '@frontmcp/auth';
import { ProviderScope, type Token } from '@frontmcp/di';

import { FrontMcpLogger, type ProviderType } from '../../common';
import { type FrontMcpContext } from '../../context/frontmcp-context';
import { FRONTMCP_CONTEXT } from '../../context/frontmcp-context.provider';
import { credentialUserOf, principalOfAuthInfo } from '../credential-principal.utils';
import { carriedConnectLink } from '../vault/auth-providers.connect';

/**
 * GLOBAL DI token for the per-session credential vault singleton. Provided by
 * LocalPrimaryAuth once its storage backend is initialized.
 */
export const SESSION_CREDENTIAL_VAULT = Symbol.for(
  'frontmcp:SESSION_CREDENTIAL_VAULT',
) as Token<SessionCredentialVault>;

/**
 * Who `this.credentials` and the secure store keep the records of the current request's caller for; undefined for an
 * anonymous caller, so no credentials are exposed to one. A caller with a tenant (`auth.tenant`) is a qualified user (its
 * issuer, tenant and subject together), which every store keeps apart from all bare subjects, and so is a caller of
 * another issuer than the server's own (`principalIssuer`, or one a host names in process), and any user a scope signs
 * in, under its sign-in's issuer (`userStoreIssuer`); without either (public mode), the subject alone.
 */
export function resolveRequestSub(ctx: FrontMcpContext, userStoreIssuer?: string): UserStoreOwner | undefined {
  const user = credentialUserOf(ctx.authInfo);
  return user && credentialUserOwner(principalOfAuthInfo(user.sub, ctx.authInfo, userStoreIssuer));
}

/**
 * Build the DI providers that back `this.credentials`.
 *
 * @param vault - the GLOBAL credential vault singleton.
 * @param signingSecret - server HMAC secret used to sign resume tokens.
 * @param serverName - the server's `info.name`, which its resume tokens carry.
 * @param basePath - auth scope base path used to build resume URLs.
 * @param resumeTtlMs - optional resume-token TTL override.
 * @param asksForConnectCode - whether the connect page asks for a confirmation code (`asksForConnectCode()`).
 */
export function createCredentialsProviders(opts: {
  vault: SessionCredentialVault;
  signingSecret: string;
  serverName?: string;
  basePath: string;
  resumeTtlMs?: number;
  asksForConnectCode?: boolean;
  /** The issuer the scope's own users are kept under (`userStoreIssuerOf`); none keeps the bare subject. */
  userStoreIssuer?: string;
}): ProviderType[] {
  const { vault, signingSecret, serverName, basePath, resumeTtlMs, asksForConnectCode, userStoreIssuer } = opts;

  // GLOBAL: the vault singleton (so other features can resolve it too).
  const vaultProvider: ProviderType = {
    provide: SESSION_CREDENTIAL_VAULT as Token,
    useValue: vault,
    scope: ProviderScope.GLOBAL,
    name: 'SessionCredentialVault',
  };

  // CONTEXT: the per-request accessor bound to the request's subject.
  const accessorProvider: ProviderType = {
    provide: CREDENTIALS_ACCESSOR as Token,
    inject: () => [FRONTMCP_CONTEXT, FrontMcpLogger] as const,
    useFactory: (ctx: FrontMcpContext, logger: FrontMcpLogger) =>
      new CredentialsAccessorImpl({
        vault,
        resolveSub: () => resolveRequestSub(ctx, userStoreIssuer),
        resolveAccount: () => {
          const user = credentialUserOf(ctx.authInfo);
          return user && connectAccountOf(user);
        },
        signingSecret,
        serverName,
        basePath,
        resumeTtlMs,
        ...(asksForConnectCode && {
          confirmedLink: (key, fresh) => carriedConnectLink(ctx, `credentials:${key}`, fresh),
        }),
        logger: logger.child('CredentialsAccessor'),
      }),
    scope: ProviderScope.CONTEXT,
    name: 'CredentialsAccessor',
  };

  return [vaultProvider, accessorProvider];
}
