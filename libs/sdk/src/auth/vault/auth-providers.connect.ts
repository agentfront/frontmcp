import {
  buildCredentialResumeUrl,
  credentialSchema,
  credentialUserOwner,
  isAnonymousSubject,
  tenantOf,
  type AuthProvidersRegistry,
  type AuthProvidersVault,
  type CredentialPrincipal,
} from '@frontmcp/auth';
import type { Token } from '@frontmcp/di';
import {
  base64urlDecode,
  base64urlEncode,
  randomUUID,
  signData,
  verifyData,
  type StorageAdapter,
} from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../common/interfaces/logger.interface';
import { resolveIssuer } from '../../common/utils/issuer-subject.utils';
import type { FrontMcpContext } from '../../context/frontmcp-context';

/** How long a connect link works: ten minutes, as the `this.credentials` links of local mode. */
const CONNECT_LINK_TTL_MS = 600_000;
const LINK_KIND = 'authproviders-connect';

/** What a connect link is signed over: the provider, the signed-in user it was made for, and its single-use id. */
export interface AuthProvidersConnectLink {
  kind: typeof LINK_KIND;
  provider: string;
  user: CredentialPrincipal;
  jti: string;
  exp: number;
}

/** Where a connect link points: the server's public URL and the scope's path, for a request that has no URL. */
export interface AuthProvidersConnectOptions {
  registry: AuthProvidersRegistry;
  vault: AuthProvidersVault;
  /** Where each link's single use is recorded: the vault's store, so every instance on it sees the use. */
  storage: StorageAdapter;
  signingSecret: string;
  scopePath: string;
  fallbackOrigin: string;
  logger: FrontMcpLogger;
}

/**
 * The connect pages of `user` providers that declare `connect`, served by `/oauth/connect` in every auth mode: a link
 * signed for one signed-in user and one provider, which works once, for ten minutes.
 */
export class AuthProvidersConnect {
  constructor(private readonly options: AuthProvidersConnectOptions) {}

  /**
   * The connect page of a provider for the caller of a request: its link, or `signInRequired` for a caller who isn't
   * signed in. Undefined when the provider has no connect page.
   */
  linkFor(
    providerName: string,
    ctx: FrontMcpContext | undefined,
  ): { url: string } | { signInRequired: true } | undefined {
    const config = this.options.registry.get(providerName);
    if (!config?.connect || config.scope !== 'user') return undefined;
    const user = ctx?.authInfo?.user;
    if (!ctx || !user || isAnonymousSubject(user.sub)) return { signInRequired: true };

    const link: AuthProvidersConnectLink = {
      kind: LINK_KIND,
      provider: providerName,
      user: principalOf(user.sub, ctx),
      jti: randomUUID(),
      exp: Date.now() + CONNECT_LINK_TTL_MS,
    };
    const token = base64urlEncode(new TextEncoder().encode(signData(link, { secret: this.options.signingSecret })));
    const origin = ctx.metadata.serverUrl ?? this.options.fallbackOrigin;
    return { url: buildCredentialResumeUrl(`${origin}${this.options.scopePath}`, token) };
  }

  /** The link a token carries, when this server signed it, it is a connect link, and it has not expired. */
  verify(token: string): AuthProvidersConnectLink | undefined {
    let signed: string;
    try {
      signed = new TextDecoder().decode(base64urlDecode(token));
    } catch {
      return undefined;
    }
    const link = verifyData<AuthProvidersConnectLink>(signed, { secret: this.options.signingSecret });
    if (link?.kind !== LINK_KIND || typeof link.provider !== 'string' || typeof link.jti !== 'string') return undefined;
    if (typeof link.user?.sub !== 'string' || !Number.isFinite(link.exp) || Date.now() >= link.exp) return undefined;
    return link;
  }

  /** The label of the page's field. */
  labelOf(link: AuthProvidersConnectLink): string {
    return this.options.registry.get(link.provider)?.connect?.label ?? link.provider;
  }

  /**
   * Turn what the user entered into their credential with the provider's `connect.verify`, use the link up, and keep
   * the credential for the user the link was made for. A refusal leaves the link usable, so the user can try again.
   */
  async complete(
    link: AuthProvidersConnectLink,
    value: string,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const config = this.options.registry.get(link.provider);
    if (!config?.connect || config.scope !== 'user') {
      return { ok: false, message: 'This provider has no connect page.' };
    }

    const result = await config.connect
      .verify({
        value,
        userSub: link.user.sub,
        ...(link.user.tenantId !== undefined && { tenantId: link.user.tenantId }),
      })
      .catch((error: unknown) => {
        this.options.logger.warn(`connect.verify of auth provider "${link.provider}" failed: ${errorName(error)}`);
        return undefined;
      });
    if (!result || typeof result !== 'object') return { ok: false, message: 'Could not connect. Please try again.' };
    if (!result.ok) return { ok: false, message: result.message };
    if (!credentialSchema.safeParse(result.credential).success) {
      this.options.logger.warn(`connect.verify of auth provider "${link.provider}" returned no known credential type`);
      return { ok: false, message: 'Could not connect. Please try again.' };
    }
    if (!(await this.useUp(link))) {
      return { ok: false, message: 'This connect link was already used. Run the tool again to get a new one.' };
    }

    await this.options.vault.replaceCredential(
      '',
      link.provider,
      result.credential,
      'user',
      credentialUserOwner(link.user),
      {
        type: 'set',
        caller: { user: link.user },
        cacheTtl: config.cacheTtl,
      },
    );
    return { ok: true };
  }

  /** Record the link's use, once: only the first of concurrent submissions wins, on every instance of the store. */
  private async useUp(link: AuthProvidersConnectLink): Promise<boolean> {
    const key = `authproviders-connect-link:${link.jti}`;
    const nonce = randomUUID();
    const ttlSeconds = Math.max(1, Math.ceil((link.exp - Date.now()) / 1000));
    try {
      await this.options.storage.set(key, nonce, { ifNotExists: true, ttlSeconds });
      return (await this.options.storage.get(key)) === nonce;
    } catch (error) {
      this.options.logger.warn(`A connect link could not be used up, so it is refused: ${errorName(error)}`);
      return false;
    }
  }
}

/** A signed-in caller as their credentials are kept: their subject, with their token's issuer and their tenant. */
export function principalOf(sub: string, ctx: FrontMcpContext): CredentialPrincipal {
  const issuer = resolveIssuer(ctx.authInfo);
  const tenantId = tenantOf(ctx.authInfo);
  const principalIssuer = ctx.authInfo?.extra?.['principalIssuer'];
  return {
    sub,
    ...(issuer && { issuer }),
    ...(tenantId !== undefined && { tenantId }),
    ...(typeof principalIssuer === 'string' && principalIssuer !== '' && { principalIssuer }),
  };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** The server's {@link AuthProvidersConnect}, when a provider declares `connect`. */
export const AUTH_PROVIDERS_CONNECT = Symbol.for('frontmcp:AUTH_PROVIDERS_CONNECT') as Token<AuthProvidersConnect>;
