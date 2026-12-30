/**
 * Keeps the last value pushed and writes it every `everyMs` at most: never two writes at once, nothing
 * when nothing new came, and a failed write's value is kept for the next tick.
 */
export class LatestValueFlusher<T> {
  private pending?: { value: T };
  private inFlight?: Promise<void>;
  private readonly timer: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(
    private readonly write: (value: T) => Promise<void>,
    everyMs: number,
    private readonly onError: (error: unknown) => void = () => undefined,
  ) {
    this.timer = setInterval(() => void this.tick(), everyMs);
    this.timer.unref?.();
  }

  push(value: T): void {
    if (!this.stopped) this.pending = { value };
  }

  /** Write what is pending now, after the write in flight. */
  async flush(): Promise<void> {
    await this.inFlight;
    await this.tick();
  }

  /** Drop what is pending, for a write that supersedes it; a write in flight still lands. */
  drop(): void {
    this.pending = undefined;
  }

  /** Stop the ticks; what is still pending is dropped. */
  stop(): void {
    this.stopped = true;
    this.pending = undefined;
    clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.inFlight || !this.pending) return;
    const { value } = this.pending;
    this.pending = undefined;
    this.inFlight = this.write(value).catch((error: unknown) => {
      this.pending ??= { value };
      this.onError(error);
    });
    try {
      await this.inFlight;
    } finally {
      this.inFlight = undefined;
    }
  }
}
