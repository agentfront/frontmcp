import {
  dpopFetch,
  DpopKey,
  JWT_BEARER_GRANT_TYPE,
  MAX_ASSERTION_LENGTH,
  redeemWag,
  WAG_GRANT_PROFILE,
  WagTokenEndpointError,
  wagTokenEndpointProblem,
} from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';
import { isProduction, SharedRun } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../common';
import type { RemoteDpopKey, RemoteWagAuthConfig } from '../common/metadata/app.metadata';
import { RemoteAuthError } from '../errors/remote.errors';
import { firstJson, isSameUrl, METADATA_TIMEOUT_MS, wellKnownUrls } from './remote-oauth';
import { withHeaders, type RemoteTokenSource } from './remote-request-headers';

/** The identity a token is cached under when the config names none. */
export const DEFAULT_WAG_IDENTITY = 'gateway';

/** How long a token without `expires_in` is taken to live, in seconds. */
const DEFAULT_EXPIRES_IN_SECONDS = 60;

/** The longest renewal margin, in milliseconds. */
const MAX_EXPIRY_MARGIN_MS = 30_000;

/** The first wait after the remote refused a new token, in milliseconds. */
const FIRST_BACKOFF_MS = 1_000;

/** The longest wait between new tokens the remote keeps refusing, in milliseconds. */
const MAX_BACKOFF_MS = 60_000;

/** The most tokens one remote keeps, one per cache key; refusal records are capped at the same count. */
const MAX_CACHED_TOKENS = 1_000;

/** A token endpoint's answer to a grant, with the `DPoP-Nonce` it sent. */
type WagTokenAnswer = Awaited<ReturnType<typeof redeemWag>>;

/** The authorization server a grant is presented to, found once per remote. */
interface WagServer {
  tokenEndpoint: string;
  audience: string;
  resource: string;
}

/** A token from the authorization server, and how it is presented. */
interface WagToken {
  accessToken: string;
  /** Sends a request with a DPoP-bound token; undefined for a Bearer token. */
  dpopSend?: typeof fetch;
  freshUntil: number;
  /** Whether the remote answered a request with it other than 401. */
  accepted: boolean;
}

/** The request for a token, in the request of the caller it is for, and the token once it is issued. */
interface WagCacheEntry {
  request: SharedRun<WagToken>;
  token?: WagToken;
}

/** Repeated refusals of new tokens, per cache key. */
interface WagBackoff {
  refusals: number;
  retryAt: number;
}

/** The dependencies a test replaces. */
export interface RemoteWagTokenSourceDeps {
  logger?: Pick<FrontMcpLogger, 'warn'>;
  /** Whether production rules apply; read from `NODE_ENV` when unset. */
  production?: boolean;
  /** The clock, in milliseconds. */
  now?: () => number;
}

/**
 * Access tokens for one remote from Workload Authorization Grants (`remoteAuth: { mode: 'wag' }`). The authorization
 * server is the one the remote's protected resource metadata names (RFC 9728), used only when its metadata's
 * `issuer` is that name exactly; each token request presents a new grant from the assertion callback.
 * @experimental
 */
export class RemoteWagTokenSource implements RemoteTokenSource {
  private readonly server = new SharedRun<WagServer>({ keepsResult: true });
  private key?: Promise<RemoteDpopKey | undefined>;
  private tokenEndpointNonce?: string;
  private warnedProfile = false;
  private readonly tokens = new Map<string, WagCacheEntry>();
  private readonly backoffs = new Map<string, WagBackoff>();
  private readonly now: () => number;

  constructor(
    private readonly appId: string,
    private readonly remoteUrl: string,
    private readonly config: RemoteWagAuthConfig,
    private readonly deps: RemoteWagTokenSourceDeps = {},
  ) {
    this.now = deps.now ?? Date.now;
  }

  /** Sends a request with the caller's token; a cached token the remote refuses is renewed once with a new grant. */
  async send(
    input: string | URL | Request,
    init: RequestInit | undefined,
    extra: Record<string, string>,
    authInfo?: Partial<AuthInfo>,
    sent?: Set<string>,
  ): Promise<Response> {
    const server = await this.findServer();
    const identity = this.identityOf(authInfo);
    const cacheKey = JSON.stringify([
      server.tokenEndpoint,
      server.audience,
      server.resource,
      this.config.scope ?? '',
      identity,
    ]);
    const first = await this.tokenFor(cacheKey, server, identity, authInfo);
    const response = await this.sendWith(first, input, init, extra, sent);
    if (response.status !== 401) return this.accepted(cacheKey, first, response);
    this.drop(cacheKey, first);
    if (!first.accepted) return this.refusedNew(cacheKey, response);

    await response.body?.cancel().catch(() => undefined);
    const renewed = await this.tokenFor(cacheKey, server, identity, authInfo);
    const retried = await this.sendWith(renewed, input, init, extra, sent);
    if (retried.status !== 401) return this.accepted(cacheKey, renewed, retried);
    this.drop(cacheKey, renewed);
    return this.refusedNew(cacheKey, retried);
  }

  private identityOf(authInfo: Partial<AuthInfo> | undefined): string {
    if (!this.config.identity) return DEFAULT_WAG_IDENTITY;
    const identity = this.config.identity(authInfo);
    if (typeof identity !== 'string' || identity.length === 0) {
      throw new RemoteAuthError(this.appId, 'remoteAuth.identity returned no identity for the call');
    }
    return identity;
  }

  private async sendWith(
    token: WagToken,
    input: string | URL | Request,
    init: RequestInit | undefined,
    extra: Record<string, string>,
    sent?: Set<string>,
  ): Promise<Response> {
    if (token.dpopSend) return token.dpopSend(input, withHeaders(init, extra, sent));
    return fetch(input, withHeaders(init, { ...extra, authorization: `Bearer ${token.accessToken}` }, sent));
  }

  /** Ends the backoff only while `token` is the cached one: a success of an older token leaves a newer refusal's. */
  private accepted(cacheKey: string, token: WagToken, response: Response): Response {
    token.accepted = true;
    if (this.tokens.get(cacheKey)?.token === token) this.backoffs.delete(cacheKey);
    return response;
  }

  /** After a 401 on a token the remote never accepted: new tokens wait 1 s, 2 s, 4 s and so on up to 60 s. */
  private refusedNew(cacheKey: string, response: Response): Response {
    const refusals = (this.backoffs.get(cacheKey)?.refusals ?? 0) + 1;
    const delay = Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** Math.min(refusals - 1, 16));
    this.backoffs.delete(cacheKey);
    if (this.backoffs.size >= MAX_CACHED_TOKENS) this.pruneBackoffs();
    this.backoffs.set(cacheKey, { refusals, retryAt: this.now() + delay });
    return response;
  }

  /** Drops the refusals whose wait ended over 60 s ago, then, while still full, the one refused longest ago. */
  private pruneBackoffs(): void {
    const forgetBefore = this.now() - MAX_BACKOFF_MS;
    for (const [cacheKey, backoff] of this.backoffs) {
      if (backoff.retryAt <= forgetBefore) this.backoffs.delete(cacheKey);
    }
    if (this.backoffs.size < MAX_CACHED_TOKENS) return;
    const oldest = this.backoffs.keys().next().value;
    if (oldest !== undefined) this.backoffs.delete(oldest);
  }

  private drop(cacheKey: string, token: WagToken): void {
    if (this.tokens.get(cacheKey)?.token === token) this.tokens.delete(cacheKey);
  }

  /** The cached token while it is fresh, else a new one (shared by the requests that ask for it meanwhile). */
  private async tokenFor(
    cacheKey: string,
    server: WagServer,
    identity: string,
    authInfo: Partial<AuthInfo> | undefined,
  ): Promise<WagToken> {
    const cached = this.tokens.get(cacheKey);
    if (cached) {
      const token = cached.token ?? (await this.issue(cacheKey, cached, server, identity, authInfo));
      if (token && token.freshUntil > this.now()) return token;
      if (this.tokens.get(cacheKey) === cached) this.tokens.delete(cacheKey);
      else if (this.tokens.has(cacheKey)) return this.tokenFor(cacheKey, server, identity, authInfo);
    }
    const backoff = this.backoffs.get(cacheKey);
    if (backoff && backoff.retryAt > this.now()) {
      const seconds = Math.ceil((backoff.retryAt - this.now()) / 1000);
      throw new RemoteAuthError(
        this.appId,
        `the remote refused a new access token, so no other one is asked for during the next ${seconds} s`,
      );
    }
    const entry: WagCacheEntry = { request: new SharedRun({ inRequest: true }) };
    this.remember(cacheKey, entry);
    return this.issue(cacheKey, entry, server, identity, authInfo);
  }

  /** The token of `entry`: a request that asks for it meanwhile gets the same one. */
  private issue(
    cacheKey: string,
    entry: WagCacheEntry,
    server: WagServer,
    identity: string,
    authInfo: Partial<AuthInfo> | undefined,
  ): Promise<WagToken> {
    return entry.request.join(async () => {
      try {
        entry.token = await this.requestToken(server, identity, authInfo);
        return entry.token;
      } catch (error) {
        if (this.tokens.get(cacheKey) === entry) this.tokens.delete(cacheKey);
        throw error;
      }
    });
  }

  private remember(cacheKey: string, entry: WagCacheEntry): void {
    if (!this.tokens.has(cacheKey) && this.tokens.size >= MAX_CACHED_TOKENS) {
      const oldest = this.tokens.keys().next().value;
      if (oldest !== undefined) this.tokens.delete(oldest);
    }
    this.tokens.set(cacheKey, entry);
  }

  private async requestToken(
    server: WagServer,
    identity: string,
    authInfo: Partial<AuthInfo> | undefined,
  ): Promise<WagToken> {
    const key = await this.dpopKey();
    let answer: WagTokenAnswer;
    try {
      answer = await this.redeem(server, identity, authInfo, key, this.tokenEndpointNonce);
    } catch (error) {
      const asksNonce = error instanceof WagTokenEndpointError && error.error === 'use_dpop_nonce';
      const nonce = asksNonce ? error.dpopNonce : undefined;
      if (!key || !nonce) throw this.authErrorOf(error);
      this.tokenEndpointNonce = nonce;
      answer = await this.redeem(server, identity, authInfo, key, nonce).catch((retryError: unknown) => {
        throw this.authErrorOf(retryError);
      });
    }
    if (answer.dpopNonce) this.tokenEndpointNonce = answer.dpopNonce;
    return this.tokenOf(answer, key);
  }

  /** Presents a new grant from the callback at the token endpoint. */
  private async redeem(
    server: WagServer,
    identity: string,
    authInfo: Partial<AuthInfo> | undefined,
    key: RemoteDpopKey | undefined,
    nonce: string | undefined,
  ): Promise<WagTokenAnswer> {
    const assertion = await this.assertionFor(server, identity, authInfo);
    return redeemWag({
      tokenEndpoint: server.tokenEndpoint,
      assertion,
      resource: server.resource,
      scope: this.config.scope,
      dpopKey: key as DpopKey | undefined,
      dpopNonce: nonce,
      production: this.production(),
    });
  }

  private async assertionFor(
    server: WagServer,
    identity: string,
    authInfo: Partial<AuthInfo> | undefined,
  ): Promise<string> {
    let answer: unknown;
    try {
      answer = await this.config.assertion({
        audience: server.audience,
        resource: server.resource,
        identity,
        authInfo,
      });
    } catch (error) {
      this.deps.logger?.warn(`The remoteAuth assertion callback for ${this.appId} failed: ${(error as Error).message}`);
      throw new RemoteAuthError(this.appId, 'the assertion callback failed, so no access token was asked for');
    }
    // A grant returned as a plain string is the gateway's own
    const result = typeof answer === 'string' ? { assertion: answer, identity: DEFAULT_WAG_IDENTITY } : answer;
    if (typeof result !== 'object' || result === null) {
      throw new RemoteAuthError(this.appId, 'the assertion callback returned no usable grant');
    }
    const { assertion, identity: signedFor } = result as { assertion?: unknown; identity?: unknown };
    if (typeof assertion !== 'string' || assertion.length === 0 || assertion.length > MAX_ASSERTION_LENGTH) {
      throw new RemoteAuthError(this.appId, 'the assertion callback returned no usable grant');
    }
    if (signedFor !== identity) {
      throw new RemoteAuthError(
        this.appId,
        'the assertion callback returned a grant for another identity than the call it was asked for',
      );
    }
    return assertion;
  }

  private tokenOf(answer: WagTokenAnswer, key: RemoteDpopKey | undefined): WagToken {
    const tokenType = typeof answer.token_type === 'string' ? answer.token_type.toLowerCase() : '';
    const expiresIn =
      typeof answer.expires_in === 'number' && Number.isFinite(answer.expires_in) && answer.expires_in > 0
        ? answer.expires_in
        : DEFAULT_EXPIRES_IN_SECONDS;
    const lifetimeMs = expiresIn * 1000;
    const freshUntil = this.now() + lifetimeMs - Math.min(MAX_EXPIRY_MARGIN_MS, lifetimeMs / 4);
    const token: WagToken = { accessToken: answer.access_token, freshUntil, accepted: false };
    if (tokenType === 'bearer') return token;
    if (tokenType !== 'dpop') {
      throw new RemoteAuthError(this.appId, 'the token endpoint answered with a token type other than Bearer or DPoP');
    }
    if (!key) {
      throw new RemoteAuthError(this.appId, 'the token endpoint answered with a DPoP token, but no proof was sent');
    }
    token.dpopSend = dpopFetch(key as DpopKey, answer.access_token, (request, requestInit) =>
      fetch(request, requestInit),
    );
    return token;
  }

  private authErrorOf(error: unknown): unknown {
    if (!(error instanceof WagTokenEndpointError)) return error;
    const code = error.error ? ` ${error.error}` : '';
    const text = error.errorDescription
      ? `, with this text from the remote server: ${JSON.stringify(error.errorDescription)}`
      : '';
    const answered =
      error.status >= 300 && error.status < 400
        ? `the token endpoint answered with a redirect (HTTP ${error.status}), which is not followed`
        : `the token endpoint answered HTTP ${error.status}${code}${text}`;
    return new RemoteAuthError(this.appId, answered, { error: error.error, errorDescription: error.errorDescription });
  }

  private dpopKey(): Promise<RemoteDpopKey | undefined> {
    const option = this.config.dpop;
    if (!option) return Promise.resolve(undefined);
    if (option !== true) return Promise.resolve(option);
    this.key ??= DpopKey.generate().catch((error: unknown) => {
      this.key = undefined;
      throw error;
    });
    return this.key;
  }

  private production(): boolean {
    return this.deps.production ?? isProduction();
  }

  private findServer(): Promise<WagServer> {
    return this.server.join(() => this.discoverServer());
  }

  /** The remote URL under the token endpoint's https rule, its resource metadata, then the named server's metadata. */
  private async discoverServer(): Promise<WagServer> {
    const remoteProblem = wagTokenEndpointProblem(this.remoteUrl, this.production());
    if (remoteProblem) {
      throw new RemoteAuthError(this.appId, `the remote URL ${remoteProblem}, so no grant is asked for it`);
    }
    const remote = new URL(this.remoteUrl);
    const endsAt = Date.now() + METADATA_TIMEOUT_MS;
    const { resourceMetadata, resource } = await this.findResourceMetadata(remote, endsAt);
    const servers = resourceMetadata['authorization_servers'];
    const named = Array.isArray(servers) && typeof servers[0] === 'string' ? servers[0] : undefined;
    const configured = this.config.issuer;
    if (named !== undefined && configured !== undefined && named !== configured) {
      throw new RemoteAuthError(
        this.appId,
        `the remote names the authorization server ${named}, which is not remoteAuth.issuer ${configured}, so no grant is sent there`,
      );
    }
    const issuer = named ?? configured;
    if (issuer === undefined) {
      throw new RemoteAuthError(this.appId, `the remote names no authorization server; set remoteAuth.issuer`);
    }
    const issuerProblem = wagTokenEndpointProblem(issuer, this.production());
    if (issuerProblem) {
      throw new RemoteAuthError(this.appId, `the authorization server ${issuer} ${issuerProblem}`);
    }

    const issuerUrl = new URL(issuer);
    const serverMetadata = await firstJson(
      [
        ...wellKnownUrls(issuerUrl, 'oauth-authorization-server'),
        ...wellKnownUrls(issuerUrl, 'openid-configuration'),
        new URL(`${issuerUrl.href.replace(/\/$/, '')}/.well-known/openid-configuration`),
      ],
      (metadata) => metadata['issuer'] === issuer,
      endsAt,
    );
    if (!serverMetadata) {
      throw new RemoteAuthError(
        this.appId,
        `no authorization server metadata names the issuer ${issuer} exactly, so no grant is sent`,
      );
    }
    const tokenEndpoint = serverMetadata['token_endpoint'];
    if (typeof tokenEndpoint !== 'string') {
      throw new RemoteAuthError(this.appId, `the authorization server ${issuer} publishes no token endpoint`);
    }
    const endpointProblem = wagTokenEndpointProblem(tokenEndpoint, this.production());
    if (endpointProblem) {
      throw new RemoteAuthError(this.appId, `the token endpoint ${tokenEndpoint} ${endpointProblem}`);
    }
    const grantTypes = serverMetadata['grant_types_supported'];
    if (grantTypes !== undefined && !(Array.isArray(grantTypes) && grantTypes.includes(JWT_BEARER_GRANT_TYPE))) {
      throw new RemoteAuthError(
        this.appId,
        `the authorization server ${issuer} does not list the jwt-bearer grant type, so no grant is sent`,
      );
    }
    const profiles = serverMetadata['authorization_grant_profiles_supported'];
    if (!Array.isArray(profiles) || !profiles.includes(WAG_GRANT_PROFILE)) {
      if (this.config.requireAdvertisedProfile) {
        throw new RemoteAuthError(
          this.appId,
          `the authorization server ${issuer} does not list the grant profile ${WAG_GRANT_PROFILE}, and remoteAuth.requireAdvertisedProfile is set`,
        );
      }
      if (!this.warnedProfile) {
        this.warnedProfile = true;
        this.deps.logger?.warn(
          `The authorization server ${issuer} of ${this.appId} does not list the grant profile ${WAG_GRANT_PROFILE}; workload grants are sent anyway`,
        );
      }
    }
    return { tokenEndpoint, audience: issuer, resource };
  }

  /** The first resource metadata found; its `resource` must be the identifier its URL was built from (RFC 9728). */
  private async findResourceMetadata(
    remote: URL,
    endsAt: number,
  ): Promise<{ resourceMetadata: Record<string, unknown>; resource: string }> {
    const metadataUrls = wellKnownUrls(remote, 'oauth-protected-resource');
    for (const [index, metadataUrl] of metadataUrls.entries()) {
      const resourceMetadata = await firstJson([metadataUrl], undefined, endsAt);
      if (!resourceMetadata) continue;
      const identifier = index === metadataUrls.length - 1 ? remote.origin : remote.href;
      const resource = resourceMetadata['resource'];
      if (typeof resource !== 'string' || !isSameUrl(resource, identifier)) {
        throw new RemoteAuthError(
          this.appId,
          `the protected resource metadata at ${metadataUrl.href} names no resource that is ${identifier}, so no grant is sent`,
        );
      }
      return { resourceMetadata, resource };
    }
    throw new RemoteAuthError(this.appId, 'the remote publishes no protected resource metadata, so no grant is sent');
  }
}
