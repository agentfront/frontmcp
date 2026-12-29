import { randomUUID } from '@frontmcp/utils';

import { RUN_LIMIT_MS, type BackgroundRunAddress, type HandedOverRun } from '../../background-run/background-run.types';
import { type HandedOverWork } from '../../background-run/handed-over-run';
import { startableCaller } from '../../background-run/run-caller';
import { callAuthInfoOf, contextOfRun, holdToActiveSkills } from '../../background-run/run-context';
import { settledWithinRunLimit } from '../../background-run/run-time-limit';
import { FrontMcpContext, FrontMcpContextStorage } from '../../context';
import { JobsDisabledError } from '../../errors';
import { type Scope } from '../../scope';
import { type JobExecutionManager } from '../execution/job-execution.manager';
import { jobExecutionManagerOf } from '../job-run-access';

/** A job or workflow run in the Durable Object it was handed over to. */
export class HandedOverJob implements HandedOverWork {
  private readonly manager: JobExecutionManager;

  constructor(
    private readonly scope: Scope,
    private readonly address: BackgroundRunAddress,
    private readonly platformEnv: unknown,
  ) {
    const manager = jobExecutionManagerOf(scope);
    if (!manager) throw new JobsDisabledError(address.kind === 'workflow' ? 'workflow' : 'job');
    this.manager = manager;
  }

  async run(run: HandedOverRun, startedAt: number): Promise<void> {
    const { scope, manager } = this;
    const { runId } = this.address;
    const caller = startableCaller(run, scope.logger);
    if (!caller) return manager.refuseHandedOver(runId);
    const context = await contextOfRun(scope, caller, this.platformEnv);
    if (!(await holdToActiveSkills(scope, context, caller.call.activeSkills))) return manager.refuseHandedOver(runId);
    const options = {
      context,
      authInfo: callAuthInfoOf(caller),
      authoritiesContextBuilder: scope.authoritiesContextBuilder,
      endBefore: startedAt + RUN_LIMIT_MS,
    };
    const running = scope.providers
      .get(FrontMcpContextStorage)
      .runWithContext(context, () => manager.runHandedOver(runId, options));
    const minutes = RUN_LIMIT_MS / 60_000;
    const stop = async () => manager.interrupt(runId, `it ran for ${minutes} minutes, the longest it may run here`);
    if (!(await settledWithinRunLimit(Promise.resolve(running), startedAt, stop))) await this.endUnfinished();
  }

  lookAgain(): Promise<void> {
    return this.manager.lookAgain(this.address.runId);
  }

  /** In a request of nobody's with the bindings of the object, which the job's cleanup may need. */
  async endUnfinished(): Promise<void> {
    const { scope, manager, address, platformEnv } = this;
    const context = new FrontMcpContext({
      sessionId: `anon:${randomUUID()}`,
      scopeId: scope.id,
      authInfo: {},
      platformEnv,
    });
    const requests = scope.providers.get(FrontMcpContextStorage);
    await requests.runWithContext(context, () => manager.endHandedOver(address.runId));
  }
}
