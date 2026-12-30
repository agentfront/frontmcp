import { ServerRequestTokens, type ServerRequest, type TransportOptionsInterface } from '../common';
import { isSessionlessProtocol } from '../common/types/options/transport/schema';
import { sessionIdPresentedBy } from '../common/utils/auth-info.utils';
import { isProtocol20260728Request } from '../transport/mcp-20260728';

type SessionRequest = Pick<ServerRequest, 'headers' | 'body'>;
type RouteRequest = SessionRequest & Pick<ServerRequest, 'query'>;
type SessionTransport = Pick<TransportOptionsInterface, 'defaultProtocolVersion' | 'protocol'> | undefined;

const tokensOf = (request: SessionRequest) => request as unknown as Record<PropertyKey, unknown>;

/**
 * Whether a request is served under MCP protocol 2026-07-28. A request that declares no revision gets it from a fetch
 * handler, which has no sessions to start, and the session pipeline from a Node server.
 */
export function servesProtocol20260728(request: SessionRequest, transport: SessionTransport): boolean {
  const isWebMode = !!tokensOf(request)[ServerRequestTokens.webRequest];
  return isProtocol20260728Request({
    headers: request.headers,
    body: request.body,
    defaultVersion: transport?.defaultProtocolVersion ?? (isWebMode ? '2026-07-28' : 'legacy'),
  });
}

/**
 * Whether a request is served on its own, so its client never gets a session id: under MCP 2026-07-28, by a fetch
 * handler (unless a session's host handed the request its transport), and by a Node server that keeps no sessions.
 */
export function servesWithoutSession(request: SessionRequest, transport: SessionTransport): boolean {
  if (servesProtocol20260728(request, transport)) return true;
  const tokens = tokensOf(request);
  if (tokens[ServerRequestTokens.webRequest]) return !tokens[ServerRequestTokens.webTransport];
  return isSessionlessProtocol(transport?.protocol);
}

/** Whether a request to a route of the app names no session, or can have none: none is started for it. */
export function isRouteRequestWithoutSession(request: RouteRequest, transport: SessionTransport): boolean {
  return sessionIdPresentedBy(request) === undefined || servesWithoutSession(request, transport);
}
