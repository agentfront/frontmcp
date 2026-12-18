import { isAnonymousSubject, type AuthoritiesContextBuilder } from '@frontmcp/auth';
import { base64urlEncode, randomBytes, sha256Base64url, timingSafeEqual } from '@frontmcp/utils';

import { type ScopeEntry } from '../common';
import { type JobEntry } from '../common/entries/job.entry';
import { type WorkflowEntry } from '../common/entries/workflow.entry';
import { type JobPermission } from '../common/metadata/job.metadata';
import { resolveIssuer } from '../common/utils/issuer-subject.utils';
import { resolvePrincipal } from '../common/utils/principal.utils';
import { isWorkloadOwnerLive, workloadEntryOf, workloadOwnerOf } from '../common/utils/workload-owner.utils';
import { WorkloadEntryDisabledError } from '../errors';
import type { JobExecutionManager } from './execution/job-execution.manager';
import { abortableDelay, untilAborted } from './job-attempt';
import { JobPermissionGuard } from './job-permission.guard';
import { type JobRunRecord, type WorkflowRunRecord } from './store/job-state.interface';

/** The first wait before a WAG owner is checked again while the registry cannot be read; it doubles up to the maximum. */
export const OWNER_RECHECK_MS = 1_000;
export const MAX_OWNER_RECHECK_MS = 30_000;

/** The resource a run is read from, and subscribed to. */
export function jobRunUri(runId: string): string {
  return `job://runs/${runId}`;
}

/** The job execution manager of a scope with jobs on. */
export function jobExecutionManagerOf(scope: ScopeEntry): JobExecutionManager | undefined {
  return (scope as unknown as { _jobExecutionManager?: JobExecutionManager })._jobExecutionManager;
}

/** The owner of a run the caller starts: their subject and their token's issuer; none for an anonymous caller. */
export function runOwnerOf(
  authInfo: Partial<Record<string, unknown>> | undefined,
  builder: AuthoritiesContextBuilder | undefined,
): Pick<JobRunRecord, 'ownerSub' | 'ownerIss'> {
  const sub = resolvePrincipal(authInfo, builder).sub;
  if (!sub) return {};
  const iss = resolveIssuer(authInfo);
  return iss ? { ownerSub: sub, ownerIss: iss } : { ownerSub: sub };
}

/** The WAG entry of the owner of a run the caller starts; none for a caller that is not a WAG principal. */
export function runWorkloadOf(
  authInfo: Partial<Record<string, unknown>> | undefined,
): Pick<JobRunRecord, 'ownerWorkload'> {
  const workload = workloadEntryOf(authInfo);
  return workload ? { ownerWorkload: workload } : {};
}

/** Throw `WorkloadEntryDisabledError` when the caller is a WAG principal whose entry is disabled, pending or removed. */
export async function assertWorkloadCallerLive(
  auth: unknown,
  authInfo: Partial<Record<string, unknown>> | undefined,
): Promise<void> {
  if (!(await isWorkloadOwnerLive(auth, workloadOwnerOf(authInfo)))) throw new WorkloadEntryDisabledError();
}

/** The stored owner of a run, as its WAG checks read it: its subject and its entry. */
export type RunOwnerRef = Pick<JobRunRecord, 'ownerSub' | 'ownerWorkload'>;

/** The owner of a stored run, as data its attempts and steps are checked against; never a credential. */
export function runOwnerRefOf(record: RunOwnerRef): RunOwnerRef {
  return {
    ...(record.ownerSub !== undefined && { ownerSub: record.ownerSub }),
    ...(record.ownerWorkload && { ownerWorkload: record.ownerWorkload }),
  };
}

/**
 * Throw `WorkloadEntryDisabledError` when a stored run's owner is a WAG principal whose entry is no longer live. Throws
 * the registry's error when it cannot be read.
 */
export async function assertRunOwnerLive(auth: unknown, owner: RunOwnerRef): Promise<void> {
  const workloadOwner = { sub: owner.ownerSub, workload: owner.ownerWorkload };
  if (!(await isWorkloadOwnerLive(auth, workloadOwner))) throw new WorkloadEntryDisabledError();
}

/** Run a WAG owner check until it is made, backing off while the registry can't be read; `signal` stops it mid-check. */
export async function untilOwnerChecked(
  check: () => Promise<void>,
  signal: AbortSignal,
  onWait: (error: unknown, waitMs: number) => void,
): Promise<void> {
  for (let waitMs = OWNER_RECHECK_MS; ; waitMs = Math.min(waitMs * 2, MAX_OWNER_RECHECK_MS)) {
    try {
      await untilAborted(check(), signal);
      return;
    } catch (error) {
      if (error instanceof WorkloadEntryDisabledError) throw error;
      if (signal.aborted) throw signal.reason;
      onWait(error, waitMs);
    }
    await abortableDelay(waitMs, signal);
  }
}

/**
 * A run token for an anonymous caller (no subject, or an `anon:` one), who has no other proof of starting the run:
 * a 2026-07-28 request is a new anonymous caller each time. It is answered once, at start; the run keeps its hash.
 */
export function issueRunToken(
  authInfo: Partial<Record<string, unknown>> | undefined,
  builder: AuthoritiesContextBuilder | undefined,
): { runToken: string; runTokenHash: string } | undefined {
  if (!isAnonymousSubject(runOwnerOf(authInfo, builder).ownerSub)) return undefined;
  const runToken = `frun_${base64urlEncode(randomBytes(32))}`;
  return { runToken, runTokenHash: sha256Base64url(runToken) };
}

/** Whether `runToken` is the one the run was started with, compared in constant time. */
function holdsRunToken(record: JobRunRecord, runToken: string | undefined): boolean {
  if (!record.runTokenHash || !runToken) return false;
  const encoder = new TextEncoder();
  const presented = encoder.encode(sha256Base64url(runToken));
  const stored = encoder.encode(record.runTokenHash);
  return presented.length === stored.length && timingSafeEqual(presented, stored);
}

/**
 * Whether the caller may read (`'read'`) or cancel (`'delete'`) a run. The caller who started it may: a
 * match on the owning issuer and subject, or on the session for a run without one (anonymous and public
 * servers), or the run token it got at start (`runToken`). Anyone else may only when the job or workflow declares `permissions` for that action and the
 * caller passes them, so a job with no such rule keeps its runs private (GHSA-58v2-gpcc-jmqv). A run another
 * scope started is not reachable here, even when the scopes share a store.
 */
export async function mayAccessRun(
  scope: ScopeEntry,
  record: JobRunRecord | WorkflowRunRecord,
  action: 'read' | 'delete',
  authInfo: Partial<Record<string, unknown>>,
  runToken?: string,
): Promise<boolean> {
  if (record.scopeId !== undefined && record.scopeId !== scope.id) return false;
  const builder = scope.authoritiesContextBuilder;
  if (record.ownerSub) {
    const caller = runOwnerOf(authInfo, builder);
    if (record.ownerSub === caller.ownerSub && record.ownerIss === caller.ownerIss) return true;
  } else if (record.sessionId && record.sessionId === authInfo['sessionId']) {
    return true;
  }
  if (holdsRunToken(record, runToken)) return true;
  const permissions = permissionsOfRun(scope, record);
  if (!permissions?.some((rule) => rule.action === action)) return false;
  return JobPermissionGuard.check(permissions, action, authInfo, builder);
}

/**
 * Who registered a runtime job or workflow: their subject and issuer, with the entry of a WAG principal, or their
 * session for an anonymous caller.
 */
export function registrantOf(
  authInfo: Partial<Record<string, unknown>> | undefined,
  builder: AuthoritiesContextBuilder | undefined,
): RuntimeEntryOwner {
  const owner = runOwnerOf(authInfo, builder);
  if (owner.ownerSub) return { ...owner, ...runWorkloadOf(authInfo) };
  const sessionId = authInfo?.['sessionId'];
  return typeof sessionId === 'string' && sessionId ? { ownerSessionId: sessionId } : {};
}

/** The owner fields a job or workflow registered at runtime carries. */
export interface RuntimeEntryOwner {
  ownerSub?: string;
  ownerIss?: string;
  ownerWorkload?: { entry: string; issuer: string };
  ownerSessionId?: string;
}

/** The registrant of a job or workflow registered at runtime, as its WAG checks read it; none for a declared one. */
export function registrantRefOf(entry: JobEntry | WorkflowEntry): RunOwnerRef | undefined {
  if (!entry.isDynamic()) return undefined;
  return runOwnerRefOf(entry.record as RuntimeEntryOwner);
}

/** Whether the caller may update or remove a runtime entry: its registrant, or a caller its declared rules admit. */
export async function mayChangeRuntimeEntry(
  scope: ScopeEntry,
  entry: { owner: RuntimeEntryOwner; permissions: JobPermission[] | undefined },
  action: 'update' | 'delete',
  authInfo: Partial<Record<string, unknown>>,
): Promise<boolean> {
  const builder = scope.authoritiesContextBuilder;
  const { owner } = entry;
  if (owner.ownerSub) {
    const caller = runOwnerOf(authInfo, builder);
    if (owner.ownerSub === caller.ownerSub && owner.ownerIss === caller.ownerIss) return true;
  } else if (owner.ownerSessionId && owner.ownerSessionId === authInfo['sessionId']) {
    return true;
  }
  if (!entry.permissions?.some((rule) => rule.action === action)) return false;
  return JobPermissionGuard.check(entry.permissions, action, authInfo, builder);
}

function permissionsOfRun(scope: ScopeEntry, record: JobRunRecord | WorkflowRunRecord): JobPermission[] | undefined {
  if ('workflowName' in record) return scope.workflows?.findByName(record.workflowName)?.metadata.permissions;
  return scope.jobs?.findByName(record.jobName)?.metadata.permissions;
}
