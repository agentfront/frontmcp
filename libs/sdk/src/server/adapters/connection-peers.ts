// Takes the address of each connection's peer when the server accepts it, for `peerAddressOf()`.
import type * as http from 'node:http';
import * as net from 'node:net';
import type { Duplex } from 'node:stream';

import { getRuntimeContext } from '@frontmcp/utils';

import { peerAddressOf } from '../../context/connection-peer';

const watchedServers = new WeakSet<net.Server>();

/** Not Bun, Deno or a WebContainer: their own `node:net` may give a connection's address later than Node.js, or never. */
const isNodeItself = (): boolean =>
  getRuntimeContext().runtime === 'node' && process.versions['webcontainer'] === undefined;

/** Whether `server` listens on a port: the peers of a Unix socket have no address. */
function listensOnPort(server: net.Server): boolean {
  const address = server.address();
  return typeof address === 'object' && address !== null;
}

/**
 * Keeps the peer's address of every connection from the moment `server` accepts it. A TCP connection that `server`
 * accepted itself and that has no address by then is closed, and its requests are not handled: its peer closed it
 * before that. A connection handed to it by `server.emit('connection', socket)`, of a Unix socket for one, is served as
 * it is.
 */
export function keepPeerAddresses(server: net.Server): void {
  if (watchedServers.has(server)) return;
  watchedServers.add(server);
  const handedOver = new WeakSet<Duplex>();
  let wasHandedConnections = false;
  let hasLogged = false;

  const keep = (socket: net.Socket, isOwn: boolean): void => {
    if (peerAddressOf({ socket }) !== undefined || !isOwn) return;
    if (!isNodeItself() || !listensOnPort(server)) return;
    socket.destroy();
    if (hasLogged) return;
    hasLogged = true;
    console.warn(
      '[frontmcp] Closed a connection without a client address: its client left before the server accepted it. ' +
        'Later ones are closed without a message.',
    );
  };

  // Node.js names on each socket the server that accepted it; `node:http` then writes its own there, so look before it
  server.prependListener('connection', (connection: Duplex) => {
    if ((connection as { server?: unknown }).server === server) return;
    handedOver.add(connection);
    wasHandedConnections = true;
  });
  server.on('connection', (connection: Duplex) => {
    if (connection instanceof net.Socket) keep(connection, !handedOver.has(connection));
  });
  // Over TLS the requests name another socket, which exists from the handshake on and does not tell whose it was
  server.on('secureConnection', (socket: net.Socket) => keep(socket, !wasHandedConnections));
}

/**
 * Keeps the peer's address of a request when a host is handed it. Its server may be one that no host of FrontMCP opened
 * (`createRequestListener()`): the addresses of its later connections are kept from their start.
 */
export function keepPeerAddress(request: Pick<http.IncomingMessage, 'socket'>): void {
  peerAddressOf(request);
  // Node.js names the server that accepted the connection on each socket
  const { server } = (request.socket ?? {}) as { server?: unknown };
  if (server instanceof net.Server) keepPeerAddresses(server);
}
