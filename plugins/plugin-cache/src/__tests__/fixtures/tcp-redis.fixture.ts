import { createServer, type AddressInfo, type Socket } from 'node:net';

/**
 * A Redis on a port of 127.0.0.1, for a real client: the commands the cache uses on one map of strings, without expiry.
 * `hold()` keeps the commands that arrive until `release()` carries them out in their order, and after `loseAnswers()`
 * they are carried out and not answered. `stop()` ends both. `refuse()` answers each SET with an error. For a client that
 * asks for a cluster it is the one node of it.
 */
export async function startTcpRedis() {
  const strings = new Map<string, string>();
  const sockets = new Set<Socket>();
  let held: Array<() => void> | undefined;
  let answersLost = false;
  let refusal: string | undefined;

  const answer = ([name, key, ...args]: string[]): string => {
    const bulk = (value: string | undefined) =>
      value === undefined ? '$-1\r\n' : `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
    switch (name.toLowerCase()) {
      case 'info':
        return bulk('loading:0\r\n');
      case 'cluster':
        if (key.toLowerCase() !== 'slots') return '+OK\r\n';
        return `*1\r\n*3\r\n:0\r\n:16383\r\n*3\r\n${bulk('127.0.0.1')}:${port}\r\n${bulk('node-1')}`;
      case 'get':
        return bulk(strings.get(key));
      case 'mget':
        return `*${args.length + 1}\r\n${[key, ...args].map((each) => bulk(strings.get(each))).join('')}`;
      case 'del':
        return `:${strings.delete(key) ? 1 : 0}\r\n`;
      case 'set':
        if (refusal) return `-${refusal}\r\n`;
        if (args.includes('NX') && strings.has(key)) return bulk(undefined);
        strings.set(key, args[0]);
        return '+OK\r\n';
      case 'eval': {
        // The script that releases a lock: `eval <script> 1 <lock> <token>`
        const [, lock, token] = args;
        return `:${strings.get(lock) === token && strings.delete(lock) ? 1 : 0}\r\n`;
      }
      default:
        return '+OK\r\n';
    }
  };

  const server = createServer((socket) => {
    const forget = () => sockets.delete(socket);
    sockets.add(socket);
    socket.on('close', forget).on('error', forget);
    let received = '';
    socket.setEncoding('utf8').on('data', (data) => {
      received += data;
      for (let command = nextCommand(received); command; command = nextCommand(received)) {
        const { args, rest } = command;
        received = rest;
        const carryOut = () => {
          const reply = answer(args);
          if (!answersLost) socket.write(reply);
        };
        if (held) held.push(carryOut);
        else carryOut();
      }
    });
  });
  const listen = (port: number) => new Promise<void>((settle) => server.listen(port, '127.0.0.1', settle));
  await listen(0);
  const { port } = server.address() as AddressInfo;

  const stop = async () => {
    const closed = new Promise((settle) => server.close(settle));
    for (const socket of sockets) socket.destroy();
    held = undefined;
    answersLost = false;
    await closed;
  };
  return {
    port,
    strings,
    hold: () => void (held ??= []),
    release: () => {
      const commands = held ?? [];
      held = undefined;
      for (const carryOut of commands) carryOut();
    },
    refuse: (error: string) => void (refusal = error),
    loseAnswers: () => void (answersLost = true),
    /** Loses the connections and the commands held, and refuses new connections until `start()`. */
    stop,
    start: () => listen(port),
  };
}

/** The first command of what a client sent (`*2 $3 GET $1 k`, a line each), or undefined until it is complete. */
function nextCommand(received: string): { args: string[]; rest: string } | undefined {
  const lines = received.split('\r\n');
  const count = Number(lines[0].slice(1));
  if (lines[0] === '' || lines.length <= 2 * count + 1) return undefined;
  return {
    args: Array.from({ length: count }, (_, index) => lines[2 * index + 2]),
    rest: lines.slice(2 * count + 1).join('\r\n'),
  };
}
