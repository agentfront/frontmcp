import {
  buildCredentialResumeUrl,
  confirmationCodeMatches,
  connectAccountOf,
  connectConfirmationCode,
  ConnectLinkGuard,
  credentialNameOf,
  credentialSchema,
  credentialUserOwner,
  isCredentialConnection,
  namedConnectionOf,
  storageConnectLinkClaims,
  type AuthProvidersRegistry,
  type AuthProvidersVault,
  type ConnectLinkRef,
  type ConnectLinkRefusal,
  type ConnectRefusalReason,
  type CredentialConnectConfig,
  type CredentialConnectResult,
  type CredentialPrincipal,
} from '@frontmcp/auth';
import type { Token } from '@frontmcp/di';
import { internalZ as z } from '@frontmcp/lazy-zod';
import {
  base64urlDecode,
  base64urlEncode,
  randomUUID,
  signData,
  verifyData,
  type StorageAdapter,
} from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../common/interfaces/logger.interface';
import type { ScopeMetadata } from '../../common/metadata';
import type { FrontMcpContext } from '../../context/frontmcp-context';
import type { NotificationService } from '../../notification/notification.service';
import { credentialUserOf, principalOfAuthInfo } from '../credential-principal.utils';

/** How long a connect link works: ten minutes, as the `this.credentials` links of local mode. */
const CONNECT_LINK_TTL_MS = 600_000;
/** Not 1.x's `authproviders-connect`: a 1.x server, which checks neither the browser nor the code, refuses these. */
const LINK_KIND = 'authproviders-connect.v2';
/** A carried link is reused on a 2026-07-28 retry only while it has this long left, so the user can still open it. */
const CARRIED_LINK_MIN_LIFE_MS = 60_000;

/**
 * What a connect link is signed over: the provider and connection, the signed-in user it was made for, and its
 * single-use id.
 */
export interface AuthProvidersConnectLink {
  kind: typeof LINK_KIND;
  /** The `info.name` of the server that made the link: no other server opens it. */
  server?: string;
  provider: string;
  /** The named connection the page keeps the credential for; absent for the default one (#1678). */
  connection?: string;
  user: CredentialPrincipal;
  /** Who the page says it connects the credential for: the user's email, else name, else subject. */
  account: string;
  jti: string;
  exp: number;
  /** The page asks for the confirmation code the client showed with the link's URL elicitation (#1694). */
  confirm?: true;
}

/** Where a connect link points: the server's public URL and the scope's path, for a request that has no URL. */
export interface AuthProvidersConnectOptions {
  registry: AuthProvidersRegistry;
  vault: AuthProvidersVault;
  /** Where each link's single use is recorded: the vault's store, so every instance on it sees the use. */
  storage: StorageAdapter;
  signingSecret: string;
  serverName?: string;
  scopePath: string;
  fallbackOrigin: string;
  logger: FrontMcpLogger;
  /** `authProvidersVault.confirmationCode`: whether links ask for a code; unset, where no browser binds them. */
  confirmationCode?: boolean;
  /** Whether the client of a request is asked to open a page by URL elicitation, rather than told by the model. */
  asksByUrlElicitation?: (ctx: FrontMcpContext) => boolean;
  /** Whether the client of a request can show the user a form elicitation (#1849). */
  asksByFormElicitation?: (ctx: FrontMcpContext) => boolean;
  /** Whether a link opens only in a browser signed in as its user (`auth.connect.requireSignedInBrowser`). */
  linksBoundToBrowser?: () => boolean;
  /** The issuer the scope's own users are kept under (`userStoreIssuerOf`); none keeps the bare subject. */
  userStoreIssuer?: string;
}

/**
 * The connect pages of `user` providers that declare `connect`, served by `/oauth/connect` in every auth mode: a link
 * signed for one signed-in user and one provider, which works once, for ten minutes.
 */
export class AuthProvidersConnect {
  private readonly linkGuard: ConnectLinkGuard;

  constructor(private readonly options: AuthProvidersConnectOptions) {
    const claims = storageConnectLinkClaims(options.storage, (error) =>
      options.logger.warn(`A connect link could not be checked, so it is refused: ${errorName(error)}`),
    );
    this.linkGuard = new ConnectLinkGuard(claims, 'authproviders-connect');
  }

  /**
   * The connect page of a provider for the caller of a request: its link, or `signInRequired` for a caller who isn't
   * signed in. Undefined when the provider has no connect page, or a named `connection` and no `connections: true`.
   * Where links are not bound to a signed-in browser, `url` asks for `confirmationCode`, unless the option is `false`:
   * a URL elicitation shows it, and a client without URL elicitation that can show a form gets `codeKey`: shown the code
   * by {@link connectCodePromptOf} under that key, it may give the model `url` (#1849). On a 2026-07-28 retry that link
   * is the one the first round made, so the code the user saw still opens it. Where a browser binds links, a link asks
   * for a code only with `confirmationCode: true` and for a client that is asked to open pages by URL elicitation, and
   * `codeFreeUrl` is a second link that asks for none: the one an answer that asks the client nothing gives the model.
   */
  linkFor(
    providerName: string,
    ctx: FrontMcpContext | undefined,
    connection?: string,
  ):
    | { url: string; confirmationCode?: string; codeFreeUrl?: string; codeKey?: string }
    | { signInRequired: true }
    | undefined {
    const config = this.options.registry.get(providerName);
    if (!config?.connect || config.scope !== 'user') return undefined;
    const named = namedConnectionOf(connection);
    if (named !== undefined && !config.connections) return undefined;
    const user = credentialUserOf(ctx?.authInfo);
    if (!ctx || !user) return { signInRequired: true };

    const link = (confirm: boolean): AuthProvidersConnectLink => ({
      kind: LINK_KIND,
      server: this.options.serverName,
      provider: providerName,
      ...(named !== undefined && { connection: named }),
      user: principalOf(user.sub, ctx, this.options.userStoreIssuer),
      account: connectAccountOf(user),
      jti: randomUUID(),
      exp: Date.now() + CONNECT_LINK_TTL_MS,
      ...(confirm && { confirm: true as const }),
    });
    const bound = this.options.linksBoundToBrowser?.() === true;
    const byUrl = this.options.asksByUrlElicitation?.(ctx) === true;
    const asksForCode = this.options.confirmationCode ?? !bound;
    if (!asksForCode || (bound && !byUrl)) {
      return { url: this.urlOf(link(false), ctx) };
    }
    const byForm = !bound && !byUrl && this.options.asksByFormElicitation?.(ctx) === true;
    const fresh = link(true);
    const confirmed = byForm
      ? { ...fresh, ...carriedConnectLink(ctx, credentialNameOf(providerName, named), fresh) }
      : fresh;
    return {
      url: this.urlOf(confirmed, ctx),
      confirmationCode: connectConfirmationCode(this.options.signingSecret, confirmed.jti),
      ...(bound && { codeFreeUrl: this.urlOf(link(false), ctx) }),
      ...(byForm && { codeKey: connectCodeKeyOf(providerName, confirmed.jti) }),
    };
  }

  /** The URL of a signed connect link. */
  private urlOf(link: AuthProvidersConnectLink, ctx: FrontMcpContext): string {
    const token = base64urlEncode(new TextEncoder().encode(signData(link, { secret: this.options.signingSecret })));
    const origin = ctx.metadata.serverUrl ?? this.options.fallbackOrigin;
    return buildCredentialResumeUrl(`${origin}${this.options.scopePath}`, token);
  }

  /** The link a token carries, when this server signed it, it is a connect link, and it has not expired. */
  verify(token: string): AuthProvidersConnectLink | undefined {
    const link = this.signedLinkOf(token);
    return link && Date.now() < link.exp ? link : undefined;
  }

  /** The link a token carries when this server signed it and it has expired: refused, and reported as `expired`. */
  expiredLink(token: string): AuthProvidersConnectLink | undefined {
    const link = this.signedLinkOf(token);
    return link && Date.now() >= link.exp ? link : undefined;
  }

  /** The connect link a token carries, when this server signed it, whether or not it has expired. */
  private signedLinkOf(token: string): AuthProvidersConnectLink | undefined {
    let signed: string;
    try {
      signed = new TextDecoder().decode(base64urlDecode(token));
    } catch {
      return undefined;
    }
    const link = verifyData<AuthProvidersConnectLink>(signed, { secret: this.options.signingSecret });
    if (link?.server !== this.options.serverName) return undefined;
    if (link?.kind !== LINK_KIND || typeof link.provider !== 'string' || typeof link.jti !== 'string') return undefined;
    if (typeof link.user?.sub !== 'string' || typeof link.account !== 'string') return undefined;
    if (link.confirm !== undefined && link.confirm !== true) return undefined;
    if (link.connection !== undefined && !isCredentialConnection(link.connection)) return undefined;
    return Number.isFinite(link.exp) ? link : undefined;
  }

  /** The label of the page's field. */
  labelOf(link: AuthProvidersConnectLink): string {
    return this.options.registry.get(link.provider)?.connect?.label ?? link.provider;
  }

  /**
   * Turn what the user entered into their credential with the provider's `connect.verify`, use the link up, and keep
   * the credential for the user the link was made for. A refusal leaves the link usable, so the user can try again. A
   * link that asks for a confirmation code takes `confirmationCode` first: a wrong one uses an attempt. A refusal says
   * why in `reason`.
   */
  async complete(
    link: AuthProvidersConnectLink,
    value: string,
    confirmationCode = '',
  ): Promise<{ ok: true } | { ok: false; message: string; reason: ConnectRefusalReason }> {
    const config = this.options.registry.get(link.provider);
    const connection = namedConnectionOf(link.connection);
    if (!config?.connect || config.scope !== 'user' || (connection !== undefined && !config.connections)) {
      return { ok: false, message: 'This provider has no connect page.', reason: 'no_connect_page' };
    }
    const refused = await this.linkGuard.admit(link);
    if (refused) return { ok: false, message: REFUSAL_MESSAGES[refused], reason: refused };
    if (link.confirm && !confirmationCodeMatches(this.options.signingSecret, link.jti, confirmationCode)) {
      return { ok: false, message: WRONG_CONFIRMATION_CODE, reason: 'confirmation_code_mismatch' };
    }

    const result = await this.verifyValue(config.connect, link, value);
    if (!result || typeof result !== 'object')
      return { ok: false, message: COULD_NOT_CONNECT, reason: 'value_rejected' };
    if (!result.ok) return { ok: false, message: result.message, reason: 'value_rejected' };
    if (!credentialSchema.safeParse(result.credential).success) {
      this.options.logger.warn(`connect.verify of auth provider "${link.provider}" returned no known credential type`);
      return { ok: false, message: COULD_NOT_CONNECT, reason: 'value_rejected' };
    }
    const unredeemable = await this.linkGuard.redeem(link);
    if (unredeemable) return { ok: false, message: REFUSAL_MESSAGES[unredeemable], reason: unredeemable };

    await this.options.vault.replaceCredential(
      '',
      credentialNameOf(link.provider, connection),
      result.credential,
      'user',
      credentialUserOwner(link.user),
      {
        type: 'set',
        caller: { user: link.user },
        storedTtl: config.storedTtl,
      },
    );
    return { ok: true };
  }

  /** The provider's answer to a submitted value, or undefined when `verify` throws or rejects. */
  private async verifyValue(
    connect: CredentialConnectConfig,
    link: AuthProvidersConnectLink,
    value: string,
  ): Promise<CredentialConnectResult | undefined> {
    try {
      return await connect.verify({
        value,
        userSub: link.user.sub,
        ...(link.user.tenantId !== undefined && { tenantId: link.user.tenantId }),
      });
    } catch (error) {
      this.options.logger.warn(`connect.verify of auth provider "${link.provider}" failed: ${errorName(error)}`);
      return undefined;
    }
  }
}

const COULD_NOT_CONNECT = 'Could not connect. Please try again.';

export const WRONG_CONFIRMATION_CODE =
  'The confirmation code does not match this link. Enter the code your MCP client showed with it.';

const REFUSAL_MESSAGES: Record<ConnectLinkRefusal, string> = {
  used: 'This connect link was already used. Run the tool again to get a new one.',
  exhausted: 'This connect link was tried too many times. Run the tool again to get a new one.',
  expired: 'This connect link expired. Run the tool again to get a new one.',
};

/**
 * A signed-in caller as their credentials are kept: their subject, with their token's issuer and their tenant. A user
 * of the scope's own issuer is kept under `userStoreIssuer` when the scope has one (`userStoreIssuerOf`).
 */
export function principalOf(sub: string, ctx: FrontMcpContext, userStoreIssuer?: string): CredentialPrincipal {
  return principalOfAuthInfo(sub, ctx.authInfo, userStoreIssuer);
}

/**
 * Whether the client of a request is asked to open a page by URL elicitation, as `toMcpAnswer` asks it: on a server
 * with `elicitation.enabled`, a 2026-07-28 request that declares URL mode, or a session whose client declared it.
 */
export function clientAsksByUrlElicitation(
  notifications: Pick<NotificationService, 'elicitationEnabled' | 'getClientCapabilities'>,
  ctx: FrontMcpContext,
): boolean {
  if (!notifications.elicitationEnabled) return false;
  const exchange = ctx.getMrtrExchange();
  if (exchange) return exchange.supportsElicitation?.('url') === true;
  return notifications.getClientCapabilities(ctx.sessionId, ctx.authInfo)?.elicitation?.url !== undefined;
}

/**
 * Whether the client of a request can show a form elicitation: on a server with `elicitation.enabled`, a 2026-07-28
 * request that declares form mode, or a session whose client declared it (`elicitation: {}` means form).
 */
export function clientAsksByFormElicitation(
  notifications: Pick<NotificationService, 'elicitationEnabled' | 'getClientCapabilities'>,
  ctx: FrontMcpContext,
): boolean {
  if (!notifications.elicitationEnabled) return false;
  const exchange = ctx.getMrtrExchange();
  if (exchange) return exchange.supportsElicitation?.('form') === true;
  const declared = notifications.getClientCapabilities(ctx.sessionId, ctx.authInfo)?.elicitation;
  return declared !== undefined && (declared.form !== undefined || declared.url === undefined);
}

/**
 * Says at startup what the connect links of `pages`, which no signed-in browser binds, do when the user gets none or
 * needs no code: with `option` set to false, without elicitation to show the code, or without the sessions that tell
 * the server what a client before protocol 2026-07-28 can show.
 */
export function noteUnboundConnectLinks(
  { option, pages }: { option: string; pages: string },
  confirmationCode: boolean | undefined,
  { elicitation, transport }: Pick<ScopeMetadata, 'elicitation' | 'transport'>,
  logger: Pick<FrontMcpLogger, 'warn'>,
): void {
  if (confirmationCode === false) {
    logger.warn(
      `${option} is false, and no signed-in browser binds the connect links of this server: whoever opens an unused ` +
        'link, within its 10 minutes, connects a credential for its user. Remove confirmationCode: false to have the ' +
        'page ask for a code that only the user is shown.',
    );
    return;
  }
  if (elicitation?.enabled !== true) {
    logger.warn(
      `${pages} ask for a confirmation code, which the client shows by elicitation, and elicitation is not enabled: a ` +
        'call that needs a credential is refused without a connect link. Set elicitation: { enabled: true }.',
    );
  } else if (transport?.protocol === 'stateless-api') {
    logger.warn(
      `${pages} ask for a confirmation code, which without sessions (transport.protocol: 'stateless-api') only a client ` +
        'of protocol 2026-07-28 is shown: a call of an older client that needs a credential is refused without a ' +
        `connect link. Serve those clients with sessions, or set ${option} to false.`,
    );
  }
}

/** Shows the user the confirmation code of a provider's connect page: whether the user accepted it. */
export type ConnectCodePrompt = (page: { provider: string; code: string; key: string }) => Promise<boolean>;

/**
 * How a request's client is shown a confirmation code before the model is given the link that asks for it (#1849): by
 * form elicitation. Undefined for a client that is asked to open the page itself, which the code then comes with, and
 * for one that shows no form.
 */
export function connectCodePromptOf(
  ctx: FrontMcpContext | undefined,
  notifications: Pick<NotificationService, 'elicitationEnabled' | 'getClientCapabilities'>,
  toolId: string,
  logger: Pick<FrontMcpLogger, 'warn'>,
): ConnectCodePrompt | undefined {
  if (!ctx || clientAsksByUrlElicitation(notifications, ctx) || !clientAsksByFormElicitation(notifications, ctx)) {
    return undefined;
  }
  return (page) => showConfirmationCode(ctx, { ...page, toolId }, logger);
}

/**
 * Show the user the confirmation code of a link by form elicitation, a message the client shows the user and not the
 * model: in-band on a session, an `input_required` round on 2026-07-28. True when the user accepted it, so the model
 * may be given the link: whoever reads the link there lacks the code.
 */
export async function showConfirmationCode(
  ctx: FrontMcpContext,
  page: { provider: string; toolId: string; code: string; key: string },
  logger: Pick<FrontMcpLogger, 'warn'>,
): Promise<boolean> {
  const message =
    `To connect ${page.provider} for "${page.toolId}", the connect page asks for this confirmation code: ` +
    `${page.code}. Keep it, then open the link you are given.`;
  const exchange = ctx.getMrtrExchange();
  if (exchange) {
    const answer = exchange.resolveElicitation(
      { message, requestedSchema: { type: 'object', properties: {} }, mode: 'form' },
      page.key,
    );
    return answer.status === 'accept';
  }
  const transport = ctx.transport;
  if (!transport) return false;
  try {
    // Inside the request's turn: on a runtime without AsyncContext, the elicitation flow reads the request context
    return (await transport.elicit(message, z.object({}), { mode: 'form' })).status === 'accept';
  } catch (error) {
    logger.warn(`The confirmation code of a connect link could not be shown: ${errorName(error)}`);
    return false;
  }
}

/** The input key a code is shown under: a new link's code is a question of its own. */
export function connectCodeKeyOf(provider: string, linkId: string): string {
  return `connect-code-${provider}-${linkId.slice(0, 8)}`;
}

/**
 * The id and expiry of the link a 2026-07-28 request's previous round carried as `name`, while it has time left; else
 * those of `fresh`. Either one is carried on to the next round. The `requestState` that carries it is signed and bound
 * to the caller, who is the link's user.
 */
export function carriedConnectLink(ctx: FrontMcpContext, name: string, fresh: ConnectLinkRef): ConnectLinkRef {
  const { jti, exp } = fresh;
  const exchange = ctx.getMrtrExchange();
  if (!exchange?.carry) return { jti, exp };
  const [carriedJti, carriedExp] = (exchange.carried?.(`connect-link:${name}`) ?? '').split(' ');
  const link =
    carriedJti && Number(carriedExp) - Date.now() > CARRIED_LINK_MIN_LIFE_MS
      ? { jti: carriedJti, exp: Number(carriedExp) }
      : { jti, exp };
  exchange.carry(`connect-link:${name}`, `${link.jti} ${link.exp}`);
  return link;
}

/**
 * Until when a carried answer may give these links again: the first of them then has as long left as a carried link
 * needs. A URL that is no signed connect link counts as one made now.
 */
export function connectLinksUsableUntil(urls: string[]): number {
  const made = Date.now() + CONNECT_LINK_TTL_MS;
  return Math.min(made, ...urls.map((url) => connectLinkExpiryOf(url) ?? made)) - CARRIED_LINK_MIN_LIFE_MS;
}

/** The expiry a connect link of either page is signed over. The page checks the signature. */
function connectLinkExpiryOf(url: string): number | undefined {
  try {
    const token = new URL(url).searchParams.get('token') ?? '';
    const { data } = JSON.parse(new TextDecoder().decode(base64urlDecode(token))) as { data?: { exp?: unknown } };
    return typeof data?.exp === 'number' ? data.exp : undefined;
  } catch {
    return undefined;
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** The server's {@link AuthProvidersConnect}, when a provider declares `connect`. */
export const AUTH_PROVIDERS_CONNECT = Symbol.for('frontmcp:AUTH_PROVIDERS_CONNECT') as Token<AuthProvidersConnect>;
