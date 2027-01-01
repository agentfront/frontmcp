/** The part of a request's socket that tells what its server listens on. */
interface ListenerOfSocket {
  /** The server that accepted the connection: Node.js sets it on each socket. */
  server?: { address?(): unknown };
}

/**
 * Whether a request came over a Unix domain socket: its peer is a process of this machine and has no address. Read from
 * what the listener is bound to, because a TCP connection the client closed has no `remoteAddress` either.
 */
export function cameOverUnixSocket(request: { socket?: unknown } | undefined): boolean {
  const server = (request?.socket as ListenerOfSocket | undefined)?.server;
  return typeof server?.address === 'function' && typeof server.address() === 'string';
}
