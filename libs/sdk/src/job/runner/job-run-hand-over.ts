import {
  BACKGROUND_RUN_VERSION,
  LOST_RUN_MARGIN_MS,
  START_WITHIN_MS,
  type BackgroundRunHost,
  type BackgroundRunKind,
} from '../../background-run/background-run.types';
import { handedOverRun, tokenExpiryOf } from '../../background-run/run-caller';
import { type ScopeEntry } from '../../common';
import { type FrontMcpContext } from '../../context';
import { BackgroundRunNotStartedError } from '../../errors/background-run.errors';
import { type SkillSessionManager } from '../../skill/session/skill-session.manager';
import { type JobRunnerInfo, type JobRunRecord } from '../store/job-state.interface';
import { waitingRunnerOf } from './handed-over-runner';

/** What a run that is handed over has of its caller. */
export interface JobRunCaller {
  context?: FrontMcpContext;
  authInfo?: Record<string, unknown>;
}

/** A run that can be handed over once its record is stored. */
export interface PreparedJobRun {
  /** The runner of the record until the run starts. */
  runner: JobRunnerInfo;
  /** How long that runner counts as alive. */
  aliveSeconds: number;
  start(): Promise<void>;
}

/** Hands background job and workflow runs over to a Durable Object each, which runs them in an alarm (Cloudflare Workers). */
export class JobRunHandOver {
  constructor(
    private readonly host: BackgroundRunHost,
    private readonly scope: ScopeEntry,
  ) {}

  /**
   * @throws BackgroundRunTooLargeError when the caller takes more room than a waiting run has; nothing is stored then
   */
  async prepare(record: JobRunRecord, { context, authInfo }: JobRunCaller): Promise<PreparedJobRun> {
    if (!context) throw new BackgroundRunNotStartedError('it has no request context');
    const now = Date.now();
    const startBy = Math.min(now + START_WITHIN_MS, tokenExpiryOf(authInfo) ?? Infinity);
    const { skillSession } = this.scope as ScopeEntry & { skillSession?: SkillSessionManager };
    const sessionId = context.verifiedSessionId;
    const activeSkills = sessionId ? await skillSession?.exportSession(sessionId) : undefined;
    const run = handedOverRun(this.addressOf(record, startBy), context, { authInfo, activeSkills });
    return {
      runner: waitingRunnerOf(record.runId),
      aliveSeconds: Math.max(Math.ceil((startBy - now + LOST_RUN_MARGIN_MS) / 1000), 1),
      start: () => this.host.handOver(run),
    };
  }

  /** Tells the place a run was handed over to that its record changed. */
  async lookAgain(record: JobRunRecord): Promise<void> {
    await this.host.lookAgain(this.addressOf(record, 0));
  }

  private addressOf(record: JobRunRecord, startBy: number) {
    const kind: BackgroundRunKind = 'workflowName' in record ? 'workflow' : 'job';
    return {
      version: BACKGROUND_RUN_VERSION,
      kind,
      runId: record.runId,
      owner: JSON.stringify([record.ownerIss, record.ownerTenant, record.ownerSub]),
      server: this.scope.metadata.info.name,
      scopeId: this.scope.id,
      handOver: 1,
      startBy,
    } as const;
  }
}
