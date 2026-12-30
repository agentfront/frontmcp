/**
 * Sessions that live in an object of their own (a Cloudflare Durable Object), addressed by the session id: which ids
 * reach an object, and which requests open a new one.
 */
import { encryptJson, safeDecrypt } from '@frontmcp/auth/schemas';
import { randomUUID } from '@frontmcp/utils';

import type { WebStandardMcpPair } from './web-standard-mcp';

/** Whether {@link openHostedSession} issued the id: it is sealed with `MCP_SESSION_SECRET`. Says nothing about its owner. */
export function isHostedSessionId(sessionId: string): boolean {
  const sealed = safeDecrypt(sessionId) as { hostedSession?: unknown } | null;
  return typeof sealed?.hostedSession === 'string';
}

function refuse(status: number, message: string, body: unknown): Response {
  const { id } = (body ?? {}) as { id?: unknown };
  const requestId = typeof id === 'string' || typeof id === 'number' ? id : null;
  return Response.json({ jsonrpc: '2.0', id: requestId, error: { code: -32001, message } }, { status });
}

/**
 * The transport of a request whose `mcp-session-id` is not a hosted session's, for the `http:request` flow, which
 * reaches it once it admitted the caller. An `initialize` goes to `open` with a new session id; any other request is
 * answered as one for an unknown session, or with none.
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
        return request.headers.has('mcp-session-id')
          ? refuse(404, 'Session not found', body)
          : refuse(400, 'Session not initialized', body);
      },
    },
  };
}
