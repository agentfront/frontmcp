import { type RequestEntry } from '@frontmcp/utils';

const encoder = new TextEncoder();
const HEARTBEAT = encoder.encode(': keep-alive\n\n');

export interface SseRouteStreamOptions {
  /** Makes the view to send: at once, then after each burst of publishes; `undefined` sends nothing. */
  produce: () => Promise<unknown>;
  /** Starts listening to the route's topics and returns the function that stops. */
  subscribe: (listener: () => void) => () => void;
  /** Publishes within this window make one view. */
  coalesceMs: number;
  /** A comment line is sent after this long without a view, so proxies keep the connection open. */
  heartbeatMs: number;
  onError: (error: unknown) => void;
  onClose?: () => void;
  /** Asked before each view and heartbeat; the stream ends once it answers `false` (the person's session ended). */
  authorized?: () => boolean | Promise<boolean>;
  /** The reader's request, which every view and heartbeat runs in. @default where a publish or a timer starts it */
  inRequest?: RequestEntry;
}

/** One `data:` event: an object as JSON, a string as one data line per line. */
export function formatSseEvent(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return `${text
    .split(/\r\n|\r|\n/)
    .map((line) => `data: ${line}`)
    .join('\n')}\n\n`;
}

/**
 * The body of an SSE route: the route's view, sent at once and again after each burst of publishes on its topics.
 * Only the latest view waits for a reader that falls behind, so a slow client gets the current state, not a backlog.
 * Ends when the client leaves (`return()`) or the server stops (`close()`).
 */
export class SseRouteStream implements AsyncIterableIterator<Uint8Array> {
  private pending?: Uint8Array;
  private waiting?: (result: IteratorResult<Uint8Array>) => void;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private readonly unsubscribe: () => void;
  private producing = false;
  private dirty = false;
  private closed = false;

  constructor(private readonly options: SseRouteStreamOptions) {
    this.unsubscribe = options.subscribe(() => this.schedule());
    this.heartbeat = setInterval(() => this.beat(), options.heartbeatMs);
    this.heartbeat.unref?.();
    void this.produce();
  }

  next(): Promise<IteratorResult<Uint8Array>> {
    const pending = this.pending;
    if (pending !== undefined) {
      this.pending = undefined;
      return Promise.resolve({ value: pending, done: false });
    }
    if (this.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => (this.waiting = resolve));
  }

  return(): Promise<IteratorResult<Uint8Array>> {
    this.close();
    return Promise.resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    clearInterval(this.heartbeat);
    clearTimeout(this.timer);
    this.pending = undefined;
    this.waiting?.({ value: undefined, done: true });
    this.waiting = undefined;
    this.options.onClose?.();
  }

  private schedule(): void {
    if (this.closed || this.timer) return;
    if (this.producing) {
      this.dirty = true;
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.produce();
    }, this.options.coalesceMs);
  }

  /**
   * Whether the reader may stay. A check that answers `false` ends the stream, and so does one that fails, which is
   * reported first: the stream cannot tell whether the reader may stay.
   */
  private async stillAuthorized(): Promise<boolean> {
    let authorized: boolean | undefined;
    try {
      authorized = await this.options.authorized?.();
    } catch (error) {
      this.options.onError(error);
      authorized = false;
    }
    if (authorized === false) this.close();
    return authorized !== false;
  }

  /**
   * Runs `work`, which nobody awaits, in the reader's request, where its failure is reported too. It may wait for its
   * turn, and the stream end meanwhile.
   */
  private start(work: () => Promise<void>): Promise<void> {
    const { inRequest, onError } = this.options;
    const whileOpen = async () => {
      if (!this.closed) await work();
    };
    const reported = () => whileOpen().catch(onError);
    // What fails outside `reported` is the turn or the request itself
    return inRequest ? inRequest.start(reported).catch(onError) : reported();
  }

  private beat(): void {
    void this.start(async () => {
      if (await this.stillAuthorized()) this.offer(HEARTBEAT, false);
    });
  }

  private async produce(): Promise<void> {
    // Set before the view has its turn, so publishes that arrive meanwhile are part of it
    this.producing = true;
    try {
      await this.start(async () => {
        this.dirty = false;
        if (!(await this.stillAuthorized())) return;
        const view = await this.options.produce();
        if (view !== undefined) this.offer(encoder.encode(formatSseEvent(view)), true);
      });
    } finally {
      this.producing = false;
      if (this.dirty) this.schedule();
    }
  }

  private offer(chunk: Uint8Array, isView: boolean): void {
    if (this.closed) return;
    const waiting = this.waiting;
    if (waiting) {
      this.waiting = undefined;
      waiting({ value: chunk, done: false });
      return;
    }
    if (isView || this.pending === undefined) this.pending = chunk;
  }
}
