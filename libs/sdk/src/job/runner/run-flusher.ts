import { type JobStateStore } from '../store/job-state.interface';

/**
 * How often a runner renews its heartbeat, and how long the store keeps it without a renewal: long enough that a job
 * blocking its runner's event loop is not taken for gone by a server on another host, which would end its run.
 */
export const RUNNER_HEARTBEAT_MS = 1_000;
export const RUNNER_HEARTBEAT_TTL_SECONDS = 30;

/**
 * A runner's heartbeat in the job store: written before the first `hold()` resolves, renewed every second
 * while anything holds it, and left to expire by the store's TTL once nothing does.
 */
export class RunnerHeartbeat {
  private holders = 0;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly store: Pick<JobStateStore, 'touchRunner'>,
    readonly runnerId: string,
    private readonly onError: (error: unknown) => void = () => undefined,
  ) {}

  /** Hold the heartbeat until the returned function is called. */
  async hold(): Promise<() => void> {
    this.holders++;
    if (this.holders === 1 && this.store.touchRunner) {
      this.timer = setInterval(() => void this.beat(), RUNNER_HEARTBEAT_MS);
      this.timer.unref?.();
      await this.beat();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holders--;
      if (this.holders === 0) clearInterval(this.timer);
    };
  }

  private async beat(): Promise<void> {
    try {
      await this.store.touchRunner?.(this.runnerId, RUNNER_HEARTBEAT_TTL_SECONDS);
    } catch (error) {
      this.onError(error);
    }
  }
}
