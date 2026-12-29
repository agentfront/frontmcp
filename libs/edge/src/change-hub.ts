/**
 * The hub of a Worker's streams: the Durable Object that hands each change on to those who listen at that moment, and
 * the way the Worker and its other objects reach it. No request of a client gets there.
 */
import { NotificationHubUnavailableError, type ChangeHubHost } from '@frontmcp/sdk';
import { workerBinding } from '@frontmcp/utils';

import type { DurableObjectNamespaceLike } from './session-host';

/** A WebSocket as Workers have it: `accept()` for the side that asked for it, `close()` for both. */
interface WorkerSocket {
  accept(): void;
  send(message: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message' | 'close' | 'error', listener: (event: { data?: unknown }) => void): void;
}

/** The parts of a Durable Object's `state` that keep its WebSockets open while the object sleeps. */
interface HubState {
  acceptWebSocket(socket: WorkerSocket, tags: string[]): void;
  getWebSockets(tag?: string): WorkerSocket[];
}

/** The binding of the hub's class, unless `notifications.binding` names another. */
export const DEFAULT_HUB_BINDING = 'FRONTMCP_HUB';

const PUBLISH_PATH = '/publish';
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
const CLOSED_BY_US = 1_000;
const TOO_MANY = 429;

function webSocketPair(): [WorkerSocket, WorkerSocket] {
  const { WebSocketPair } = globalThis as unknown as { WebSocketPair: new () => Record<'0' | '1', WorkerSocket> };
  const pair = new WebSocketPair();
  return [pair['0'], pair['1']];
}

/** The hub's class: export it from the Worker as `FrontMcpHub`. It keeps no change and builds no server. */
export class HubDurableObject {
  readonly #state: HubState;

  constructor(state: unknown) {
    this.#state = state as HubState;
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === PUBLISH_PATH) {
      this.#handOn(await request.text());
      return new Response(null, { status: 204 });
    }
    const holder = searchParams.get('holder') ?? '';
    if (this.#state.getWebSockets(holder).length >= Number(searchParams.get('max'))) {
      return new Response(null, { status: TOO_MANY });
    }
    const [listener, own] = webSocketPair();
    this.#state.acceptWebSocket(own, [holder]);
    return new Response(null, { status: 101, webSocket: listener } as ResponseInit);
  }

  /** A listener only listens. */
  webSocketMessage(): void {}

  webSocketClose(socket: WorkerSocket): void {
    socket.close(CLOSED_BY_US);
  }

  #handOn(change: string): void {
    for (const socket of this.#state.getWebSockets()) {
      try {
        socket.send(change);
      } catch {
        // It is closing: its other side opens a new one
      }
    }
  }
}

/** One listener of the hub, which connects again for as long as its stream is open. */
class HubListener {
  private socket?: WorkerSocket;
  private retry?: ReturnType<typeof setTimeout>;
  private retryMs = FIRST_RETRY_MS;
  private wasCutOff = false;
  private isStopped = false;

  constructor(
    private readonly connect: () => Promise<WorkerSocket | undefined>,
    private readonly receive: (change: string) => void,
    private readonly missed: () => void,
  ) {}

  /** False when the hub takes no more connections of the holder now: it is asked again, as for one that was lost. */
  async open(): Promise<boolean> {
    try {
      const socket = await this.connect();
      if (!socket) {
        this.openAgain(undefined);
        return false;
      }
      socket.accept();
      this.socket = socket;
      if (this.isStopped) this.stop();
      this.retryMs = FIRST_RETRY_MS;
      socket.addEventListener('message', ({ data }) => typeof data === 'string' && this.receive(data));
      socket.addEventListener('close', () => this.openAgain(socket));
      socket.addEventListener('error', () => this.openAgain(socket));
      if (this.wasCutOff && !this.isStopped) this.missed();
      this.wasCutOff = false;
    } catch {
      this.openAgain(undefined);
    }
    return true;
  }

  stop(): void {
    this.isStopped = true;
    clearTimeout(this.retry);
    this.socket?.close(CLOSED_BY_US);
    this.socket = undefined;
  }

  /** `lost` is the socket that ended: its error and its close come both. */
  private openAgain(lost: WorkerSocket | undefined): void {
    if (this.isStopped || lost !== this.socket) return;
    this.socket = undefined;
    this.wasCutOff = true;
    this.retry = setTimeout(() => void this.open(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
  }
}

/** Reaches the hubs of the Durable Objects bound as `bindingName`. */
export function createEdgeChangeHub(bindingName: string): ChangeHubHost {
  const objectOf = (hub: string) => {
    const namespace = workerBinding(bindingName) as DurableObjectNamespaceLike | undefined;
    if (typeof namespace?.idFromName !== 'function' || typeof namespace.get !== 'function') {
      throw new NotificationHubUnavailableError(bindingName);
    }
    return namespace.get(namespace.idFromName(hub));
  };
  return {
    assertReady: () => void objectOf('ready'),
    async publish(hub, change) {
      const request = new Request(`https://frontmcp-hub${PUBLISH_PATH}`, { method: 'POST', body: change });
      const answer = await objectOf(hub).fetch(request);
      if (!answer.ok) throw new Error(`the hub answered HTTP ${answer.status}`);
    },
    listen(hub, { holder, max }, receive, missed) {
      const connect = async () => {
        const url = `https://frontmcp-hub/listen?${new URLSearchParams({ holder, max: String(max) })}`;
        const request = new Request(url, { headers: { upgrade: 'websocket' } });
        const { status, webSocket } = (await objectOf(hub).fetch(request)) as Response & { webSocket?: WorkerSocket };
        if (status === TOO_MANY) return undefined;
        if (!webSocket) throw new Error(`the hub answered HTTP ${status}`);
        return webSocket;
      };
      const listener = new HubListener(connect, receive, missed);
      return { connected: listener.open(), stop: () => listener.stop() };
    },
  };
}
