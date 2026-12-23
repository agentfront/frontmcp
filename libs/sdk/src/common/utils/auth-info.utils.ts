import type { AuthPrincipal } from '@frontmcp/auth';
import { detectPrincipal, scopesFromClaims } from '@frontmcp/auth/schemas';

import type { Authorization, SessionIdPayload } from '../types/auth/session.types';

/**
 * The MCP `AuthInfo` shape every entry point hands to handlers and tools for a
 * verified authorization: claims under top-level `user` (read by `this.auth` and
 * authorities) and under `extra.user`, and the token's granted `scopes`.
 */
export interface AuthorizationAuthInfo {
  token: string;
  clientId: string | undefined;
  scopes: string[];
  /** When the token expires, in epoch seconds (its `exp` claim), as the MCP SDK's `AuthInfo` defines it. */
  expiresAt: number | undefined;
  user: Authorization['user'];
  extra: {
    user: Authorization['user'];
    /** The request's verified session: one the request presented and session verification accepted. */
    sessionId: string | undefined;
    sessionPayload: NonNullable<Authorization['session']>['payload'];
    principalIssuer: Authorization['principalIssuer'];
    /** The issuer of the scope's own sign-in, present only on a server with several (see `Authorization.signInIssuer`). */
    signInIssuer?: string;
    /** Who the token speaks for (see `Authorization.principal`); read by `this.auth.principal` and the authorities. */
    principal: AuthPrincipal;
    /** The caller's tenant (`auth.tenant`), present only when the token names one. */
    tenant?: string;
  };
}

/** Where a request carries the session it claims: its headers and query string. */
export interface SessionPresentingRequest {
  headers?: Record<string, unknown>;
  query?: Record<string, unknown>;
}

/**
 * The session id a request itself carries: its `mcp-session-id` header, or the `?sessionId=` a legacy
 * SSE client posts its messages with (where session verification reads it too).
 *
 * @param request - The incoming HTTP request
 * @returns The id, or undefined when the request carries none
 */
export function sessionIdPresentedBy(request: SessionPresentingRequest): string | undefined {
  const header = request.headers?.['mcp-session-id'];
  if (typeof header === 'string' && header.length > 0) return header;
  const query = request.query?.['sessionId'];
  return typeof query === 'string' && query.length > 0 ? query : undefined;
}

/**
 * Project a verified authorization to its `AuthInfo`.
 *
 * `extra.sessionId` is what every cross-request rule reads as the request's verified session
 * (`FrontMcpContext.verifiedSessionId`, CONTEXT provider caching, elicitation ownership, Remember,
 * feature-flag targeting, guard partitions). So it holds the authorization's session only when that
 * is the session the request presented. In the anonymous and static modes, session verification
 * mints a new session for every request that presents none: a session transport hands that id to
 * the client (`initialize`, the SSE stream) and it identifies the client from the next request on,
 * but for this request, and on every request of a transport without sessions (MCP 2026-07-28, the
 * stateless transports), it identifies nothing beyond the one request.
 *
 * @param authorization - The authorization the auth stage verified
 * @param presentedSessionId - The session id the request presented (see {@link sessionIdPresentedBy});
 *   undefined when it presented none, or when its transport has no sessions
 * @returns The request's auth info
 */
export function authInfoFromAuthorization(
  authorization: Authorization,
  presentedSessionId?: string,
): AuthorizationAuthInfo {
  const { token, user, session, principalIssuer, signInIssuer, principal, tenant } = authorization;
  const verifiedSession =
    session !== undefined && presentedSessionId !== undefined && session.id === presentedSessionId
      ? session
      : undefined;
  return {
    token,
    clientId: user?.sub,
    scopes: scopesFromClaims(user as { scope?: unknown; scp?: unknown } | undefined),
    expiresAt: user?.exp,
    user,
    extra: {
      user,
      sessionId: verifiedSession?.id,
      sessionPayload: verifiedSession?.payload,
      principalIssuer,
      principal: principal ?? detectPrincipal(user ?? {}),
      ...(signInIssuer !== undefined && { signInIssuer }),
      ...(tenant !== undefined && { tenant }),
    },
  };
}

/** The `AuthInfo` of a request a session serves: the verified caller, and the session it is served in. */
export interface SessionAuthInfo<Payload = SessionIdPayload> extends AuthorizationAuthInfo {
  clientId: string;
  sessionId: string;
  sessionIdPayload: Payload;
  claims?: Record<string, unknown>;
}

/**
 * Project a verified authorization to the `AuthInfo` of a request a session serves (streamable HTTP, legacy SSE, the
 * stateless transport, a widget's tool call): the caller {@link authInfoFromAuthorization} projects for every other
 * entry point, principal included, with the session's id and payload. Scopes and claims the authorization itself
 * carries are copied, so code that gets the result cannot change the authorization.
 *
 * @param authorization - The authorization the auth stage verified
 * @param session - The session the request is served in
 * @param presentedSessionId - The session id the request presented (see {@link sessionIdPresentedBy})
 * @returns The request's auth info
 */
export function sessionAuthInfoFromAuthorization<Payload = SessionIdPayload>(
  authorization: Authorization & { scopes?: unknown; claims?: Record<string, unknown> },
  session: { id: string; payload: Payload },
  presentedSessionId?: string,
): SessionAuthInfo<Payload> {
  const { scopes, claims } = authorization;
  const projected = authInfoFromAuthorization(authorization, presentedSessionId);
  return {
    ...projected,
    clientId: projected.clientId ?? '',
    sessionId: session.id,
    sessionIdPayload: session.payload,
    scopes: Array.isArray(scopes) ? [...scopes] : projected.scopes,
    ...(claims ? { claims: structuredClone(claims) } : {}),
  };
}
