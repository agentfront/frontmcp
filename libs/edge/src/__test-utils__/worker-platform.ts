/**
 * Stands in for what Cloudflare gives a Worker: Durable Objects that keep their storage and their WebSockets, and
 * WebSocket pairs. The classes of the objects are the real ones.
 */

type Listener = (event: { data?: unknown }) => void;

interface DurableObjectLike {
  fetch(request: Request): Promise<Response>;
  alarm?(): Promise<void>;
}

/** One side of a WebSocket pair, as workerd has them. */
export class FakeSocket {
  other!: FakeSocket;
  isClosed = false;
  private readonly listeners = new Map<string, Listener[]>();

  accept(): void {}

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string): void {
    if (this.isClosed) throw new Error('the socket is closed');
    this.other.emit('message', { data });
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.other.isClosed = true;
    this.other.emit('close', {});
  }

  /** The connection breaks: the other side hears of an error first, and then of the end. */
  breakOff(): void {
    this.other.emit('error', {});
    this.close();
  }

  private emit(type: string, event: { data?: unknown }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

class FakeWebSocketPair {
  readonly 0 = new FakeSocket();
  readonly 1 = new FakeSocket();

  constructor() {
    this[0].other = this[1];
    this[1].other = this[0];
  }
}

/** Give this process WebSocket pairs, and responses that hand one over; returns the function that takes them away. */
export function playWorkerSockets(): () => void {
  const globals = globalThis as { WebSocketPair?: unknown; Response: typeof Response };
  const NodeResponse = globals.Response;
  globals.WebSocketPair = FakeWebSocketPair;
  // Node's response has neither the status 101 nor a socket
  globals.Response = class extends NodeResponse {
    static override [Symbol.hasInstance](value: unknown): boolean {
      return value instanceof NodeResponse;
    }

    constructor(body?: BodyInit | null, init: ResponseInit & { webSocket?: FakeSocket } = {}) {
      super(body, init.webSocket ? {} : init);
      if (init.webSocket) Object.assign(this, { webSocket: init.webSocket });
    }
  } as typeof Response;
  return () => {
    globals.Response = NodeResponse;
    delete globals.WebSocketPair;
  };
}

class FakeStorage {
  readonly values = new Map<string, unknown>();
  get = async (key: string) => structuredClone(this.values.get(key));
  put = async (key: string, value: unknown) => void this.values.set(key, structuredClone(value));
  delete = async (keys: string | string[]) => [keys].flat().forEach((key) => this.values.delete(key));
  list = async () => new Map(this.values);
  deleteAll = async () => this.values.clear();
  setAlarm = async () => undefined;
  deleteAlarm = async () => undefined;
  sync = async () => undefined;
}

/** A Durable Object namespace whose objects keep their storage when `evict()` drops their instances. */
export class FakeNamespace {
  /** Whether no object answers. */
  isDown = false;
  /** The requests that were sent to an object. */
  readonly requests: Request[] = [];
  private readonly storages = new Map<string, FakeStorage>();
  private readonly instances = new Map<string, DurableObjectLike>();
  private readonly sockets: FakeSocket[] = [];

  constructor(private readonly create: (state: unknown) => unknown) {}

  idFromName = (name: string) => ({ name, equals: (other: { name: string }) => other.name === name });

  get = ({ name }: { name: string }) => ({
    fetch: async (request: Request) => {
      this.requests.push(request.clone());
      if (this.isDown) throw new Error('the object is not there');
      return this.instance(name).fetch(request);
    },
  });

  /** The names of the objects that were asked. */
  names = () => [...this.storages.keys()];

  /** The WebSockets that the objects hold open. */
  openSockets(): FakeSocket[] {
    return this.sockets.filter(({ isClosed }) => !isClosed);
  }

  /** Runs the alarm of each object. */
  async ring(): Promise<void> {
    for (const name of [...this.storages.keys()]) await this.instance(name).alarm?.();
  }

  evict(): void {
    this.instances.clear();
    for (const socket of this.openSockets()) socket.close();
  }

  private instance(name: string): DurableObjectLike {
    const storage = this.storages.get(name) ?? new FakeStorage();
    this.storages.set(name, storage);
    const known = this.instances.get(name);
    if (known) return known;
    const own: Array<{ socket: FakeSocket; tags: string[] }> = [];
    const created = this.create({
      id: this.idFromName(name),
      storage,
      getWebSockets: (tag?: string) =>
        own
          .filter(({ socket, tags }) => !socket.isClosed && (tag === undefined || tags.includes(tag)))
          .map(({ socket }) => socket),
      acceptWebSocket: (socket: FakeSocket, tags: string[]) => {
        own.push({ socket, tags });
        this.sockets.push(socket);
      },
    }) as DurableObjectLike;
    this.instances.set(name, created);
    return created;
  }
}

/** Calls `take` with each JSON-RPC message of an SSE body, until the body ends or `signal` aborts. */
export function readMessages(body: ReadableStream<Uint8Array>, take: (message: never) => void, signal: AbortSignal) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const read = async (): Promise<void> => {
    const { done, value } = await reader.read();
    if (done) return;
    const lines = (text + decoder.decode(value, { stream: true })).split('\n');
    text = lines.pop() ?? '';
    for (const line of lines) if (line.startsWith('data: {')) take(JSON.parse(line.slice('data: '.length)) as never);
    return read();
  };
  signal.addEventListener('abort', () => void reader.cancel().catch(() => undefined));
  void read().catch(() => undefined);
}
