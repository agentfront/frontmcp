import type { Socket } from 'node:net';
import { endianness } from 'node:os';

import { getEnv, readFile } from '@frontmcp/utils';

/** The TCP connections of a Linux machine, each with the id of the user whose socket it is. */
const CONNECTION_TABLES = ['/proc/net/tcp', '/proc/net/tcp6'];
/** The user who signed in to the machine, whatever `su` or `sudo` made of this process since. */
const LOGIN_USER = '/proc/self/loginuid';
const NO_LOGIN_USER = 4_294_967_295;
const ESTABLISHED = '01';
const ROOT = 0;
const READS = 5;
const READ_AGAIN_MS = 50;
const OUT_OF_HANDLES = ['EMFILE', 'ENFILE', 'ENOMEM', 'ENOBUFS'];

type Peer = Pick<Socket, 'remoteAddress' | 'remotePort' | 'localAddress' | 'localPort'>;

/**
 * Whether the system shows that the connection to a listener on a loopback address is another user's. Linux says whose
 * a connection is. Root's count as the user's own, as a forwarder's may be, and so do those of the user who signed in to
 * the machine or ran the program with `sudo`.
 *
 * The kernel does not write its tables in one piece, so one read can miss a connection that is there: that there is none
 * is the answer of {@link READS} whole reads over 200 ms, and the first one that has the connection decides. While the
 * program is out of file handles it cannot read them, and the connection counts as another user's.
 *
 * False where the system does not tell: on the other platforms, where the tables cannot be read or have no such
 * connection (a browser outside this system, such as the host of a virtual machine, is in no table of it), and for a
 * program of root that does not know who signed in, such as one in a container.
 */
export async function isFromAnotherUser({
  remoteAddress,
  remotePort,
  localAddress,
  localPort,
}: Peer): Promise<boolean> {
  const user = process.getuid?.();
  if (process.platform !== 'linux' || user === undefined) return false;
  const connection = `${endOf(remoteAddress, remotePort)} ${endOf(localAddress, localPort)}`;
  try {
    const people = [getEnv('SUDO_UID'), await textOf(LOGIN_USER)]
      .filter((id) => id?.trim())
      .map(Number)
      .filter((id) => id !== ROOT && id !== NO_LOGIN_USER);
    if (user === ROOT && people.length === 0) return false;
    for (let read = 1; read <= READS; read++) {
      const tables = await Promise.all(CONNECTION_TABLES.map(textOf));
      const peer = peerIn(tables.join('\n'), connection);
      // A connection that its client closed is listed as root's
      if (peer?.owner === ROOT) return peer.state !== ESTABLISHED;
      if (peer) return ![user, ...people].includes(peer.owner);
      if (read < READS) await new Promise((resolve) => setTimeout(resolve, READ_AGAIN_MS));
    }
    return false;
  } catch {
    return true;
  }
}

/** The text of a system file, empty where there is none for this program; fails while it is out of file handles. */
function textOf(path: string): Promise<string> {
  return readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (OUT_OF_HANDLES.includes(String(error?.code))) throw error;
    return '';
  });
}

/** The socket at the other end, as the table lists it: its owner and its state. */
function peerIn(table: string, connection: string): { owner: number; state: string } | undefined {
  let closed: { owner: number; state: string } | undefined;
  for (const line of table.split('\n')) {
    const [, local = '', remote = '', state, , , , uid] = line.trim().split(/\s+/);
    if (`${mapped(local)} ${mapped(remote)}` !== connection) continue;
    const peer = { owner: Number(uid), state };
    if (state === ESTABLISHED) return peer;
    closed = peer;
  }
  return closed;
}

/** One end of a connection as `/proc/net/tcp6` writes it, where an IPv4 address is a mapped one. */
function endOf(address = '', port = 0): string {
  const bytes = bytesOf(address);
  const words = [0, 4, 8, 12].map((start) => bytes.slice(start, start + 4));
  // The kernel writes each word in the byte order of the machine
  const ordered = endianness() === 'LE' ? words.map((word) => word.reverse()) : words;
  return `${ordered
    .flat()
    .map((byte) => hexOf(byte, 2))
    .join('')}:${hexOf(port, 4)}`;
}

/** An end that `/proc/net/tcp` lists, as `/proc/net/tcp6` would. */
function mapped(end: string): string {
  return end.indexOf(':') === 8 ? endOf('0.0.0.0').slice(0, 24) + end : end;
}

/** The 16 bytes of an IPv6 address, or of the IPv6 address that an IPv4 one is mapped to. */
function bytesOf(address: string): number[] {
  const ipv4 = address.split(':').pop() as string;
  const last = ipv4.includes('.') ? ipv4.split('.').map(Number) : [];
  const text = last.length > 0 ? address.slice(0, -ipv4.length) || '::ffff:' : address.split('%')[0];
  const [head, tail = []] = text.split('::').map((groups) =>
    groups
      .split(':')
      .filter(Boolean)
      .flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 0xff]),
  );
  const zeros = Math.max(0, 16 - head.length - tail.length - last.length);
  return [...head, ...new Array<number>(zeros).fill(0), ...tail, ...last];
}

function hexOf(value: number, length: number): string {
  return value.toString(16).toUpperCase().padStart(length, '0');
}
