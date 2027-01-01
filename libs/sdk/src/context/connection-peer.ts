/** What is read of a connection: a Node.js socket, or what a runtime hands over in its place. */
export interface PeerSocket {
  remoteAddress?: string;
}

/** The address of each connection, for as long as the connection is known. */
const addressOf = new WeakMap<object, string>();

/**
 * The address of the peer that sent `request`, as it was when the server first saw the connection
 * (`keepPeerAddresses()`): Node.js no longer knows it once the peer has closed the connection, also for a request that
 * is still handled. Undefined on a Unix socket, and where the runtime gives none.
 */
export function peerAddressOf(request: { socket?: PeerSocket } | undefined): string | undefined {
  const socket = request?.socket;
  if (!socket) return undefined;
  const kept = addressOf.get(socket);
  if (kept !== undefined) return kept;
  const address = socket.remoteAddress;
  if (typeof address === 'string') addressOf.set(socket, address);
  return address;
}
