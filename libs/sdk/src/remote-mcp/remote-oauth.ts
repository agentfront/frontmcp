import {
  authenticateTokenRequest,
  ClientAssertionKey,
  providerAddressProblem,
  takesSecretInBody,
  type JWK,
} from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';
import { fetchWithoutRedirect, readTextWithLimit, SharedRun, shownAddress } from '@frontmcp/utils';

import { RemoteAuthError } from '../errors/remote.errors';
import { DEFAULT_MAX_RESPONSE_BYTES } from '../transport/mcp-20260728/client/mcp-stateless.client';
import { fetchWithinOrigin } from '../utils/same-origin-fetch.utils';
import { withHeaders, type RemoteTokenSource } from './remote-request-headers';

/** The client credentials a remote app authenticates with (`remoteAuth: { mode: 'oauth', clientId, clientSecret }`). */
export interface RemoteOAuthClientCredentials {
  clientId: string;
  clientSecret?: string;
  /** The private key the client signs its assertions with, instead of a `clientSecret`. */
  clientKey?: JWK;
  scope?: string;
  tokenUrl?: string;
  issuer?: string;
}

/** A token is renewed this long before it expires, so a request never carries one that expires on the way. */
const EXPIRY_MARGIN_MS = 30_000;

/** How long an authorization server or a remote may take for a token or a metadata document, to the end of its answer. */
const ANSWER_TIMEOUT_MS = 30_000;
/** How long finding the token endpoint may take, over all addresses that are tried. */
export const METADATA_TIMEOUT_MS = 60_000;

/** Why `clientKey` with `tokenUrl` alone is refused: the assertion's audience would be a guess. */
export const CLIENT_KEY_NEEDS_ISSUER =
  'remoteAuth.clientKey needs remoteAuth.issuer beside remoteAuth.tokenUrl: a client assertion names the issuer it is for';

interface CachedToken {
  accessToken: string;
  expiresAt?: number;
}

interface TokenEndpoint {
  url: string;
  resource: string;
  secretInBody: boolean;
  /** The authorization server's issuer as its metadata names it; unknown behind a `tokenUrl` alone. */
  issuer?: string;
}

/**
 * Access tokens for one remote, from the OAuth 2.0 client credentials grant. The token endpoint is `tokenUrl`, else the
 * one `issuer` publishes (RFC 8414), else the one of the authorization server the remote's protected resource metadata
 * names (RFC 9728), or of the remote's origin, when that server and its token endpoint are on the remote's origin.
 * The metadata of an issuer is used only when its `issuer` is that issuer (RFC 8414). Each token request names the
 * remote as its `resource` (RFC 8707): the remote's URL, or its origin when the remote's metadata names that.
 * Metadata requests follow redirects only within the origin they were sent to. In production the remote, the issuer and
 * the token endpoint must be https, or http on a loopback address.
 * With a `clientKey`, each token request carries a new assertion for the issuer the metadata names (RFC 7523, RFC 10070).
 */
export class RemoteOAuthTokenSource implements RemoteTokenSource {
  private endpoint?: TokenEndpoint;
  private token?: CachedToken;
  private tokenRequest = new SharedRun<CachedToken>();
  private readonly clientKey?: ClientAssertionKey;

  constructor(
    private readonly appId: string,
    private readonly remoteUrl: string,
    private readonly credentials: RemoteOAuthClientCredentials,
  ) {
    const { clientKey, issuer, tokenUrl } = credentials;
    if (clientKey && tokenUrl && !issuer) throw new RemoteAuthError(appId, CLIENT_KEY_NEEDS_ISSUER);
    this.clientKey = clientKey && remoteClientKey(appId, clientKey, 'remoteAuth.clientKey');
  }

  /** The `Authorization` header value for the next request: the cached token, or a new one once it is about to expire. */
  async authorization(): Promise<string> {
    const token = this.token && isFresh(this.token) ? this.token : await this.requestToken();
    return `Bearer ${token.accessToken}`;
  }

  /** Drops the cached token, after the remote refused it. */
  invalidate(): void {
    this.token = undefined;
    this.tokenRequest = new SharedRun();
  }

  /** Sends a request with the token; a request the remote refuses with 401 is sent once more with a new token. */
  async send(
    input: string | URL | Request,
    init: RequestInit | undefined,
    extra: Record<string, string>,
    _authInfo?: Partial<AuthInfo>,
    sent?: Set<string>,
  ): Promise<Response> {
    const sendOnce = async () =>
      fetch(input, withHeaders(init, { authorization: await this.authorization(), ...extra }, sent));
    let response = await sendOnce();
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      this.invalidate();
      response = await sendOnce();
    }
    return response;
  }

  private requestToken(): Promise<CachedToken> {
    const { tokenRequest } = this;
    return tokenRequest.join(async () => {
      const token = await this.askForToken();
      if (this.tokenRequest === tokenRequest) this.token = token;
      return token;
    });
  }

  private async askForToken(): Promise<CachedToken> {
    const endpoint = (this.endpoint ??= await this.findTokenEndpoint());
    const { clientId, clientSecret, scope } = this.credentials;
    const body = new URLSearchParams({ grant_type: 'client_credentials', resource: endpoint.resource });
    if (scope) body.set('scope', scope);
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    };
    await authenticateTokenRequest({ headers, body }, { clientId, clientSecret, clientKey: this.clientKey }, endpoint);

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
    const notSentElsewhere = this.clientKey
      ? 'no client assertion goes there; set remoteAuth.issuer to the server your client key is for'
      : 'the client secret is not sent there; set remoteAuth.issuer (or remoteAuth.tokenUrl) to the server your client credentials are for';
    const remote = new URL(this.remoteUrl);
    const endsAt = Date.now() + METADATA_TIMEOUT_MS;
    const resourceMetadata = await firstJson(wellKnownUrls(remote, 'oauth-protected-resource'), undefined, endsAt);
    const resource = typeof resourceMetadata?.['resource'] === 'string' ? resourceMetadata['resource'] : this.remoteUrl;
    if (!isResourceOf(resource, remote)) {
      throw new RemoteAuthError(
        this.appId,
        `the remote's protected resource metadata names the resource ${resource}, which is not the configured address or ${remote.origin}, so no token is asked for it`,
      );
    }
    if (configuredTokenUrl && !this.clientKey) return { url: configuredTokenUrl, resource, secretInBody: false };

    const servers = resourceMetadata?.['authorization_servers'];
    const namedByRemote = Array.isArray(servers) && typeof servers[0] === 'string' ? servers[0] : undefined;
    const named = namedByRemote ?? remote.origin;
    if (!configuredIssuer && !isOnOrigin(named, remote.origin)) {
      throw new RemoteAuthError(
        this.appId,
        `the remote names the authorization server ${named}, which is not on ${remote.origin}, so ${notSentElsewhere}`,
      );
    }
    const issuer = new URL(configuredIssuer ?? named);
    const expectedIssuer = configuredIssuer ?? named;
    const serverMetadata = await firstJson(
      [
        ...wellKnownUrls(issuer, 'oauth-authorization-server'),
        ...wellKnownUrls(issuer, 'openid-configuration'),
        new URL(`${issuer.href.replace(/\/$/, '')}/.well-known/openid-configuration`),
      ],
      (metadata) => isSameUrl(metadata['issuer'], expectedIssuer),
      endsAt,
    );
    const unsupported = serverMetadata && this.clientKey?.unsupportedBy(serverMetadata);
    if (unsupported) {
      throw new RemoteAuthError(this.appId, `the authorization server ${expectedIssuer} ${unsupported}`);
    }
    const tokenUrl = (serverMetadata && configuredTokenUrl) ?? serverMetadata?.['token_endpoint'];
    if (typeof tokenUrl !== 'string') {
      const remedy = this.clientKey ? '' : '; set remoteAuth.tokenUrl';
      throw new RemoteAuthError(
        this.appId,
        `no token endpoint found for ${issuer.href} (metadata whose issuer is another one is not used)${remedy}`,
      );
    }
    if (!configuredIssuer && !isOnOrigin(tokenUrl, remote.origin)) {
      throw new RemoteAuthError(
        this.appId,
        `the authorization server of ${remote.origin} publishes the token endpoint ${tokenUrl}, which is not on that origin, so ${notSentElsewhere}`,
      );
    }
    this.assertAddress('the published token endpoint', tokenUrl);
    return {
      url: tokenUrl,
      resource,
      secretInBody: takesSecretInBody(serverMetadata),
      issuer: String(serverMetadata?.['issuer']),
    };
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

/** True when `value` is a URL on `origin`. */
function isOnOrigin(value: string, origin: string): boolean {
  try {
    return new URL(value).origin === origin;
  } catch {
    return false;
  }
}

/** True when `resource` is the remote's URL, or its origin (the resource of metadata at the origin's root). */
export function isResourceOf(resource: string, remote: URL): boolean {
  return isSameUrl(resource, remote.href) || isSameUrl(resource, remote.origin);
}

/** True when `value` and `expected` are the same URL, but for a trailing slash and a fragment. */
export function isSameUrl(value: unknown, expected: string): boolean {
  if (typeof value !== 'string') return false;
  const spelling = (url: string) => {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}${parsed.search}`;
  };
  try {
    return spelling(value) === spelling(expected);
  } catch {
    return false;
  }
}

function isFresh(token: CachedToken): boolean {
  return token.expiresAt === undefined || token.expiresAt - EXPIRY_MARGIN_MS > Date.now();
}

/** `/.well-known/<name>` for `url`: with its path appended, then at its origin's root. */
export function wellKnownUrls(url: URL, name: string): URL[] {
  const path = url.pathname.replace(/\/$/, '');
  const root = new URL(`/.well-known/${name}`, url.origin);
  return path ? [new URL(`/.well-known/${name}${path}`, url.origin), root] : [root];
}

/** The JSON value of an answer; undefined when it is not JSON, or larger than 16 MiB. Throws at the time limit. */
async function readJson(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await readTextWithLimit(response, DEFAULT_MAX_RESPONSE_BYTES));
  } catch (error) {
    if ((error as Error).name === 'TimeoutError') throw error;
    return undefined;
  }
}

/** The JSON object of the first of `urls` that answers with one that `accept` takes. */
export async function firstJson(
  urls: URL[],
  accept: (json: Record<string, unknown>) => boolean = () => true,
  endsAt = Date.now() + METADATA_TIMEOUT_MS,
): Promise<Record<string, unknown> | undefined> {
  for (const url of urls) {
    const remainingMs = endsAt - Date.now();
    if (remainingMs <= 0) break;
    const signal = AbortSignal.timeout(Math.min(ANSWER_TIMEOUT_MS, remainingMs));
    const response = await fetchWithinOrigin(url, { headers: { accept: 'application/json' }, signal }).catch(
      () => undefined,
    );
    if (!response) continue;
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      continue;
    }
    const json = await readJson(response).catch(() => undefined);
    if (json && typeof json === 'object' && accept(json as Record<string, unknown>)) {
      return json as Record<string, unknown>;
    }
  }
  return undefined;
}
