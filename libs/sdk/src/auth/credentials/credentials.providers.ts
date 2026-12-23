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
  tenantOf,
  type SessionCredentialVault,
  type UserStoreOwner,
} from '@frontmcp/auth';
import { ProviderScope, type Token } from '@frontmcp/di';

import { FrontMcpLogger, resolveIssuer, type ProviderType } from '../../common';
import { type FrontMcpContext } from '../../context/frontmcp-context';
import { FRONTMCP_CONTEXT } from '../../context/frontmcp-context.provider';
import { carriedConnectLink } from '../vault/auth-providers.connect';

/**
 * GLOBAL DI token for the per-session credential vault singleton. Provided by
 * LocalPrimaryAuth once its storage backend is initialized.
 */
export const SESSION_CREDENTIAL_VAULT = Symbol.for(
  'frontmcp:SESSION_CREDENTIAL_VAULT',
) as Token<SessionCredentialVault>;

/**
 * Resolve the authenticated subject for the current request from the verified
 * auth info. The HTTP request flow stores the verified JWT user under
 * `authInfo.extra.user`; the JWT `sub` is the credential-vault key. Anonymous
 * sessions (`sub` empty or `anon:` prefixed) yield undefined so no credentials
 * are exposed. A caller with a tenant (`auth.tenant`) is a qualified user (its
 * issuer, tenant and subject together), which every store keeps apart from all
 * bare subjects, and so is a caller whose token comes from another issuer than the
 * server's own (`principalIssuer`), and any user a scope signs in, under its sign-in's issuer (`userStoreIssuer`);
 * without either (public mode), the subject alone.
 */
export function resolveRequestSub(ctx: FrontMcpContext, userStoreIssuer?: string): UserStoreOwner | undefined {
  const extra = ctx.authInfo?.extra as { user?: { sub?: unknown } } | undefined;
  const sub = extra?.user?.sub;
  if (typeof sub !== 'string' || sub.length === 0 || sub.startsWith('anon:')) {
    return undefined;
  }
  const principalIssuer = ctx.authInfo?.extra?.['principalIssuer'];
  return userStoreOwnerOf(
    sub,
    resolveIssuer(ctx.authInfo as Partial<Record<string, unknown>>),
    tenantOf(ctx.authInfo),
    typeof principalIssuer === 'string' && principalIssuer !== '' ? principalIssuer : userStoreIssuer,
  );
}

/**
 * Who `this.credentials` and the secure store keep a signed-in caller's records for: with a tenant, the qualified user
 * of its issuer, tenant and subject; for a token of another issuer than the server's own, the qualified user of that
 * issuer and the subject; otherwise the subject alone (`credentialUserOwner`).
 */
export function userStoreOwnerOf(
  sub: string,
  issuer: string,
  tenant: string | undefined,
  principalIssuer?: string,
): UserStoreOwner {
  return credentialUserOwner({ sub, issuer, tenantId: tenant, principalIssuer });
}

/**
 * Build the DI providers that back `this.credentials`.
 *
 * @param vault - the GLOBAL credential vault singleton.
 * @param signingSecret - server HMAC secret used to sign resume tokens.
 * @param basePath - auth scope base path used to build resume URLs.
 * @param resumeTtlMs - optional resume-token TTL override.
 * @param asksForConnectCode - whether the connect page asks for a confirmation code (`asksForConnectCode()`).
 */
export function createCredentialsProviders(opts: {
  vault: SessionCredentialVault;
  signingSecret: string;
  basePath: string;
  resumeTtlMs?: number;
  asksForConnectCode?: boolean;
  /** The issuer the scope's own users are kept under (`userStoreIssuerOf`); none keeps the bare subject. */
  userStoreIssuer?: string;
}): ProviderType[] {
  const { vault, signingSecret, basePath, resumeTtlMs, asksForConnectCode, userStoreIssuer } = opts;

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
          const user = ctx.authInfo?.user;
          return user?.sub ? connectAccountOf({ ...user, sub: user.sub }) : undefined;
        },
        signingSecret,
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
