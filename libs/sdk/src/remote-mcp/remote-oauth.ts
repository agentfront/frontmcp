import {
  authenticateTokenRequest,
  chooseTokenRequestAuth,
  ClientAssertionKey,
  ClientAuthenticationError,
  providerAddressProblem,
  type JWK,
  type SignClientAssertion,
  type TokenEndpointAuthMetadata,
  type TokenEndpointAuthMethod,
  type TokenRequestAuth,
  type TokenRequestClient,
} from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';
import { escapeControlCharacters, fetchWithoutRedirect, SharedRun, shownAddress } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../common';
import { RemoteAuthError } from '../errors/remote.errors';
import {
  ANSWER_TIMEOUT_MS,
  findIssuerMetadata,
  isOnOrigin,
  isSameUrl,
  METADATA_TIMEOUT_MS,
  readJson,
  readResourceMetadata,
} from './remote-discovery';
import { withHeaders, type RemoteTokenSource } from './remote-request-headers';

/** The client a remote app authenticates as (`remoteAuth: { mode: 'oauth', clientId, … }`), with one credential. */
export interface RemoteOAuthClientCredentials {
  clientId: string;
  clientSecret?: string;
  /** The private key the client signs its assertions with, instead of a `clientSecret`. */
  clientKey?: JWK;
  /** Signs the client's assertions with a key FrontMCP never sees, instead of a `clientSecret`. */
  signClientAssertion?: SignClientAssertion;
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  scope?: string;
  tokenUrl?: string;
  issuer?: string;
}

/** A token is renewed this long before it expires, so a request never carries one that expires on the way. */
const EXPIRY_MARGIN_MS = 30_000;

/** Why a client assertion with `tokenUrl` alone is refused: its audience would be a guess. */
export const CLIENT_ASSERTION_NEEDS_ISSUER =
  'remoteAuth.clientKey and remoteAuth.signClientAssertion need remoteAuth.issuer beside remoteAuth.tokenUrl: a client assertion names the issuer it is for';

interface CachedToken {
  accessToken: string;
  expiresAt?: number;
}

interface TokenEndpoint {
  url: string;
  resource: string;
  /** How the client authenticates there, chosen before anything is sent to it. */
  auth: TokenRequestAuth;
  /** The authorization server's issuer as its metadata names it; unknown behind a `tokenUrl` alone. */
  issuer?: string;
}

/**
 * Access tokens for one remote, from the OAuth 2.0 client credentials grant. The token endpoint is `tokenUrl`, else the
 * one `issuer` publishes (RFC 8414), else the one of the authorization server the remote's protected resource metadata
 * names (RFC 9728), or of the remote's origin, when that server and its token endpoint are on the remote's origin.
 * The metadata of an issuer is used only when its `issuer` is exactly that issuer (RFC 8414). Each token request names
 * the remote as its `resource` (RFC 8707): the remote's URL, or its origin when the remote's metadata names that.
 * Metadata requests follow redirects only within the origin they were sent to. In production the remote, the issuer and
 * the token endpoint must be https, or http on a loopback address.
 * The client authenticates in a way its credential and that metadata have in common. With a `clientKey` or a
 * `signClientAssertion`, each token request carries a new assertion for that issuer (RFC 7523, RFC 10070).
 *
 * One source serves one remote with one configuration, so the token it keeps is of that remote, issuer, resource, scope
 * and credential. It is a token of this server's own client: no caller's identity goes into it.
 */
export class RemoteOAuthTokenSource implements RemoteTokenSource {
  private endpoint?: TokenEndpoint;
  private token?: CachedToken;
  private readonly tokenRequest = new SharedRun<CachedToken>();
  private readonly client: TokenRequestClient;

  constructor(
    private readonly appId: string,
    private readonly remoteUrl: string,
    private readonly credentials: RemoteOAuthClientCredentials,
    private readonly logger?: Pick<FrontMcpLogger, 'warn'>,
  ) {
    const { clientId, clientSecret, clientKey, signClientAssertion, tokenEndpointAuthMethod } = credentials;
    const key = clientKey && remoteClientKey(appId, clientKey, 'remoteAuth.clientKey');
    this.client = { clientId, clientSecret, clientKey: key, signClientAssertion, tokenEndpointAuthMethod };
    if (this.signs && credentials.tokenUrl && !credentials.issuer) {
      throw new RemoteAuthError(appId, CLIENT_ASSERTION_NEEDS_ISSUER);
    }
  }

  /** Whether the client authenticates with an assertion, and has no secret. */
  private get signs(): boolean {
    return this.client.clientKey !== undefined || this.client.signClientAssertion !== undefined;
  }

  /** The `Authorization` header value for the next request: the cached token, or a new one once it is about to expire. */
  async authorization(): Promise<string> {
    return `Bearer ${(await this.currentToken()).accessToken}`;
  }

  /** Sends a request with the token; a request the remote refuses with 401 is sent once more with a new token. */
  async send(
    input: string | URL | Request,
    init: RequestInit | undefined,
    extra: Record<string, string>,
    _authInfo?: Partial<AuthInfo>,
    sent?: Set<string>,
  ): Promise<Response> {
    const sendWith = ({ accessToken }: CachedToken) =>
      fetch(input, withHeaders(init, { authorization: `Bearer ${accessToken}`, ...extra }, sent));
    const token = await this.currentToken();
    const response = await sendWith(token);
    if (response.status !== 401) return response;
    await response.body?.cancel().catch(() => undefined);
    // Another request may have renewed it meanwhile
    if (this.token === token) this.token = undefined;
    return sendWith(await this.currentToken());
  }

  private async currentToken(): Promise<CachedToken> {
    if (this.token && isFresh(this.token)) return this.token;
    return this.tokenRequest.join(async () => {
      this.token = await this.askForToken();
      return this.token;
    });
  }

  private async askForToken(): Promise<CachedToken> {
    const endpoint = (this.endpoint ??= await this.findTokenEndpoint());
    const { scope } = this.credentials;
    const body = new URLSearchParams({ grant_type: 'client_credentials', resource: endpoint.resource });
    if (scope) body.set('scope', scope);
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    };
    const { auth, issuer } = endpoint;
    await authenticateTokenRequest({ headers, body }, this.client, { ...auth, issuer }).catch((error: Error) => {
      this.logger?.warn(`Remote app "${this.appId}": ${escapeControlCharacters(error.message).slice(0, 500)}`);
      throw new RemoteAuthError(this.appId, 'remoteAuth.signClientAssertion gave no client assertion that can be sent');
    });

    const response = await fetchWithoutRedirect(endpoint.url, {
      method: 'POST',
      headers,
      body: body.toString(),
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    });
    const answer = ((await readJson(response)) ?? {}) as Record<string, unknown>;
    if (!response.ok || typeof answer['access_token'] !== 'string') {
      const reason = typeof answer['error'] === 'string' ? `: ${answer['error']}` : '';
      throw new RemoteAuthError(this.appId, `the token endpoint answered HTTP ${response.status}${reason}`);
    }
    const expiresIn = answer['expires_in'];
    return {
      accessToken: answer['access_token'],
      expiresAt: typeof expiresIn === 'number' ? Date.now() + expiresIn * 1000 : undefined,
    };
  }

  private assertAddress(what: string, url: string): void {
    const problem = providerAddressProblem(url);
    if (problem) throw new RemoteAuthError(this.appId, `${what} ${shownAddress(url, { path: true })} ${problem}`);
  }

  private async findTokenEndpoint(): Promise<TokenEndpoint> {
    const { tokenUrl: configuredTokenUrl, issuer: configuredIssuer } = this.credentials;
    this.assertAddress('the remote URL', this.remoteUrl);
    if (configuredTokenUrl) this.assertAddress('remoteAuth.tokenUrl', configuredTokenUrl);
    else if (configuredIssuer) this.assertAddress('remoteAuth.issuer', configuredIssuer);
    const notSentElsewhere = this.signs
      ? 'no client assertion goes there; set remoteAuth.issuer to the server your client key is for'
      : 'the client secret is not sent there; set remoteAuth.issuer (or remoteAuth.tokenUrl) to the server your client credentials are for';
    const remote = new URL(this.remoteUrl);
    const endsAt = Date.now() + METADATA_TIMEOUT_MS;
    const resourceMetadata = (await readResourceMetadata(remote, endsAt))?.metadata;
    const resource = typeof resourceMetadata?.['resource'] === 'string' ? resourceMetadata['resource'] : this.remoteUrl;
    if (!isResourceOf(resource, remote)) {
      throw new RemoteAuthError(
        this.appId,
        `the remote's protected resource metadata names the resource ${resource}, which is not the configured address or ${remote.origin}, so no token is asked for it`,
      );
    }
    if (configuredTokenUrl && !configuredIssuer) {
      return { url: configuredTokenUrl, resource, auth: this.chooseAuth(configuredTokenUrl) };
    }

    const servers = resourceMetadata?.['authorization_servers'];
    const namedByRemote = Array.isArray(servers) && typeof servers[0] === 'string' ? servers[0] : undefined;
    const issuer = configuredIssuer ?? namedByRemote ?? remote.origin;
    if (!configuredIssuer && !isOnOrigin(issuer, remote.origin)) {
      throw new RemoteAuthError(
        this.appId,
        `the remote names the authorization server ${issuer}, which is not on ${remote.origin}, so ${notSentElsewhere}`,
      );
    }
    const serverMetadata = await findIssuerMetadata(issuer, endsAt);
    if (!serverMetadata && configuredTokenUrl && !this.signs) {
      return { url: configuredTokenUrl, resource, auth: this.chooseAuth(configuredTokenUrl) };
    }
    const tokenUrl = serverMetadata && (configuredTokenUrl ?? serverMetadata['token_endpoint']);
    if (typeof tokenUrl !== 'string') {
      const remedy = this.signs ? '' : '; set remoteAuth.tokenUrl';
      throw new RemoteAuthError(
        this.appId,
        `no token endpoint found for ${issuer} (metadata is used only when its issuer is exactly that, a trailing slash included)${remedy}`,
      );
    }
    if (!configuredIssuer && !isOnOrigin(tokenUrl, remote.origin)) {
      throw new RemoteAuthError(
        this.appId,
        `the authorization server of ${remote.origin} publishes the token endpoint ${tokenUrl}, which is not on that origin, so ${notSentElsewhere}`,
      );
    }
    this.assertAddress('the published token endpoint', tokenUrl);
    return { url: tokenUrl, resource, auth: this.chooseAuth(issuer, serverMetadata), issuer };
  }

  private chooseAuth(server: string, metadata?: TokenEndpointAuthMetadata): TokenRequestAuth {
    try {
      return chooseTokenRequestAuth(this.client, metadata);
    } catch (error) {
      if (!(error instanceof ClientAuthenticationError)) throw error;
      throw new RemoteAuthError(this.appId, `remoteAuth does not fit ${server}: ${error.message}`);
    }
  }
}

/** The key that signs the client assertions of a remote app, from the option at `optionPath`. */
export function remoteClientKey(appId: string, key: JWK, optionPath: string): ClientAssertionKey {
  try {
    return new ClientAssertionKey(key, optionPath);
  } catch (error) {
    throw new RemoteAuthError(appId, (error as Error).message);
  }
}

/** True when `resource` is the remote's URL, or its origin (the resource of metadata at the origin's root). */
function isResourceOf(resource: string, remote: URL): boolean {
  return isSameUrl(resource, remote.href) || isSameUrl(resource, remote.origin);
}

function isFresh(token: CachedToken): boolean {
  return token.expiresAt === undefined || token.expiresAt - EXPIRY_MARGIN_MS > Date.now();
}
