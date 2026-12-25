import { type McpServer } from '@frontmcp/protocol';

/** By the transport in its auth info, the connection a request came on. A tool can read that auth info. */
const connections = new WeakMap<object, McpServer>();

/** Note the connection the requests with this transport in their auth info come on, and give the transport back. */
export function onConnection<Transport extends object>(transport: Transport, connection: McpServer): Transport {
  connections.set(transport, connection);
  return transport;
}

/**
 * The connection a request came on, by its auth info: a host may give several connections one session id. Undefined for
 * a transport that notes none, whose requests go by the connection that has the session.
 */
export function requestConnectionOf(authInfo: object | undefined): McpServer | undefined {
  const transport = (authInfo as { transport?: unknown } | undefined)?.transport;
  return typeof transport === 'object' && transport !== null ? connections.get(transport) : undefined;
}
