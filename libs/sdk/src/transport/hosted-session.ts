/**
 * Sessions that live in an object of their own (a Cloudflare Durable Object), addressed by the session id: which ids
 * reach an object, and which requests open a new one.
 */
import { encryptJson, safeDecrypt } from '@frontmcp/auth/schemas';
import { randomUUID } from '@frontmcp/utils';

import { SessionNotFoundError, SessionNotInitializedError } from '../errors/transport.errors';
import { mcpRefusal, requestIdOf } from './mcp-refusal';
import { type WebStandardMcpPair } from './web-standard-mcp';

/** Whether {@link openHostedSession} issued the id: it is sealed with `MCP_SESSION_SECRET`. Says nothing about its owner. */
export function isHostedSessionId(sessionId: string): boolean {
  const sealed = safeDecrypt(sessionId) as { hostedSession?: unknown } | null;
  return typeof sealed?.hostedSession === 'string';
}

/**
 * The transport of a request that names a hosted session, for the `http:request` flow: once it verified the caller and
 * counted the request in `throttle.global`, `forward` hands the request to the session's host.
 */
export function forwardToHostedSession(forward: (request: Request) => Promise<Response>): WebStandardMcpPair {
  return { mcpServer: { close: async () => undefined }, transport: { handleRequest: forward }, forward };
}

/**
 * The transport of a request whose `mcp-session-id` is not a hosted session's, for the `http:request` flow, which
 * reaches it once it admitted the caller. An `initialize` goes to `open` with a new session id, and the host there runs
 * the flow with `isAdmitted`; any other request is answered as one for an unknown session, or with none.
 */
export function openHostedSession(
  open: (request: Request, sessionId: string) => Promise<Response>,
): WebStandardMcpPair {
  return {
    mcpServer: { close: async () => undefined },
    transport: {
      async handleRequest(request) {
        const body: unknown =
          request.method === 'POST'
            ? await request
                .clone()
                .json()
                .catch(() => undefined)
            : undefined;
        const opensSession = [body]
          .flat()
          .some((message) => (message as { method?: unknown })?.method === 'initialize');
        if (opensSession) return open(request, encryptJson({ hostedSession: randomUUID() }));

        const error = request.headers.has('mcp-session-id')
          ? new SessionNotFoundError()
          : new SessionNotInitializedError();
        const refusal = mcpRefusal(error, { id: requestIdOf(body) });
        return Response.json(refusal.body, { status: refusal.status, headers: refusal.headers });
      },
    },
  };
}
