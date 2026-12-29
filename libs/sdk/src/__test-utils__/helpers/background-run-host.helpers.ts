import {
  type BackgroundRunAddress,
  type BackgroundRunChange,
  type BackgroundRunHost,
  type HandedOverRun,
} from '../../background-run/background-run.types';
import { handedOverWork, type HandedOverWork } from '../../background-run/handed-over-run';
import { type Scope } from '../../scope/scope.instance';

/** Stands in for the Durable Objects of a Worker's background runs: a run waits until the test starts it. */
export class TestRunHost implements BackgroundRunHost {
  readonly handedOver: HandedOverRun[] = [];
  readonly changes: BackgroundRunChange[] = [];
  private readonly running = new Map<string, HandedOverWork>();

  /** @param scopes - The server built inside the objects, not the one that hands the runs over */
  constructor(private readonly scopes: () => readonly Scope[]) {}

  assertReady(): void {}

  async handOver(run: HandedOverRun): Promise<void> {
    this.handedOver.push(JSON.parse(JSON.stringify(run)) as HandedOverRun);
  }

  async lookAgain(address: BackgroundRunAddress): Promise<void> {
    await this.running.get(address.runId)?.lookAgain();
  }

  changed(change: BackgroundRunChange): void {
    this.changes.push(change);
  }

  /** Runs the last run handed over, or `run`, as the alarm of its object does. */
  async start(run = this.last(), startedAt = Date.now()): Promise<void> {
    const work = await this.workOf(run);
    if (!work) return;
    this.running.set(run.runId, work);
    try {
      await work.run(run, startedAt);
    } finally {
      this.running.delete(run.runId);
    }
  }

  /** What the alarm does that finds a run started before. */
  async startAgain(run = this.last()): Promise<void> {
    await (await this.workOf(run))?.endUnfinished();
  }

  last(): HandedOverRun {
    const run = this.handedOver.at(-1);
    if (!run) throw new Error('No run was handed over');
    return run;
  }

  private workOf(run: HandedOverRun): Promise<HandedOverWork | undefined> {
    return handedOverWork({ scopes: this.scopes(), platformEnv: { name: 'the env of the object' } }, run);
  }
}
