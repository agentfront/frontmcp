import { type AuthoritiesContextBuilder } from '@frontmcp/auth';

import { type JobEntry, type ScopeEntry, type WorkflowEntry } from '../common';
import { type JobPermission } from '../common/metadata/job.metadata';
import { hostSubjectOf, isSameIssuer, namingOf } from '../common/utils/issuer-subject.utils';
import { resolvePrincipal } from '../common/utils/principal.utils';
import { WorkflowRegistrationLimitError } from '../errors';
import { STATELESS_SESSION_ID } from '../transport/transport.types';
import type { JobExecutionManager } from './execution/job-execution.manager';
import { JobPermissionGuard } from './job-permission.guard';
import { type JobRunRecord, type WorkflowRunRecord } from './store/job-state.interface';

/** The session that identifies a caller: none for the stateless transport's shared id, which every caller has. */
export function callerSessionOf(sessionId: unknown): string | undefined {
  return typeof sessionId === 'string' && sessionId !== '' && sessionId !== STATELESS_SESSION_ID
    ? sessionId
    : undefined;
}

/** The resource a run is read from, and subscribed to. */
export function jobRunUri(runId: string): string {
  return `job://runs/${runId}`;
}

/** The job execution manager of a scope with jobs on. */
export function jobExecutionManagerOf(scope: ScopeEntry): JobExecutionManager | undefined {
  return (scope as unknown as { _jobExecutionManager?: JobExecutionManager })._jobExecutionManager;
}

/**
 * The owner of a run the caller starts: subject, token issuer and tenant (`auth.tenant`) when given; none if anonymous. It
 * is who `callerOf()` says, but `claimsMapping` may name the subject of a token, and a client id alone names no owner.
 */
export function runOwnerOf(
  authInfo: Partial<Record<string, unknown>> | undefined,
  builder: AuthoritiesContextBuilder | undefined,
): Pick<JobRunRecord, 'ownerSub' | 'ownerIss' | 'ownerTenant'> {
  const sub = hostSubjectOf(authInfo) ?? resolvePrincipal(authInfo, builder).sub;
  if (!sub) return {};
  const { issuer, keptIssuer, tenant } = namingOf(authInfo);
  // '' for a token without an `iss`, whose issuer has no name; none for a user no issuer names
  const ownerIss = issuer || keptIssuer;
  return {
    ownerSub: sub,
    ...(ownerIss !== undefined && { ownerIss }),
    ...(tenant !== undefined && { ownerTenant: tenant }),
  };
}

/** Whether a stored owner is this caller: the same subject, issuer and tenant (none matches only none). */
function isSameOwner(
  owner: Pick<JobRunRecord, 'ownerSub' | 'ownerIss' | 'ownerTenant'>,
  caller: Pick<JobRunRecord, 'ownerSub' | 'ownerIss' | 'ownerTenant'>,
): boolean {
  return (
    owner.ownerSub === caller.ownerSub &&
    isSameIssuer(owner.ownerIss, caller.ownerIss) &&
    owner.ownerTenant === caller.ownerTenant
  );
}

/**
 * Whether the caller may read (`'read'`) or cancel (`'delete'`) a run. The caller who started it may: a
 * match on the owning issuer, subject and tenant, or on the session for a run without one (anonymous and public
 * servers). Anyone else may only when the job or workflow declares `permissions` for that action and the
 * caller passes them, so a job with no such rule keeps its runs private (GHSA-58v2-gpcc-jmqv). A run another
 * scope started is not reachable here, even when the scopes share a store.
 */
export async function mayAccessRun(
  scope: ScopeEntry,
  record: JobRunRecord | WorkflowRunRecord,
  action: 'read' | 'delete',
  authInfo: Partial<Record<string, unknown>>,
): Promise<boolean> {
  if (record.scopeId !== undefined && record.scopeId !== scope.id) return false;
  const builder = scope.authoritiesContextBuilder;
  if (record.ownerSub) {
    if (isSameOwner(record, runOwnerOf(authInfo, builder))) return true;
  } else if (callerSessionOf(record.sessionId) && record.sessionId === authInfo['sessionId']) {
    return true;
  }
  const permissions = permissionsOfRun(scope, record);
  if (!permissions?.some((rule) => rule.action === action)) return false;
  return JobPermissionGuard.check(permissions, action, authInfo, builder);
}

/** Who registered a runtime job or workflow: their subject and issuer, or their session for an anonymous caller. */
export function registrantOf(
  authInfo: Partial<Record<string, unknown>> | undefined,
  builder: AuthoritiesContextBuilder | undefined,
): RuntimeEntryOwner {
  const owner = runOwnerOf(authInfo, builder);
  if (owner.ownerSub) return owner;
  const sessionId = callerSessionOf(authInfo?.['sessionId']);
  return sessionId ? { ownerSessionId: sessionId } : {};
}

/** The owner fields a job or workflow registered at runtime carries. */
export interface RuntimeEntryOwner {
  ownerSub?: string;
  ownerIss?: string;
  ownerTenant?: string;
  ownerSessionId?: string;
}

/** Whether the caller registered the entry: the same subject, issuer and tenant, or the session of one without a subject. */
function isRegistrant(
  owner: RuntimeEntryOwner,
  authInfo: Partial<Record<string, unknown>> | undefined,
  builder: AuthoritiesContextBuilder | undefined,
): boolean {
  if (owner.ownerSub) return isSameOwner(owner, runOwnerOf(authInfo, builder));
  return callerSessionOf(owner.ownerSessionId) !== undefined && owner.ownerSessionId === authInfo?.['sessionId'];
}

/** The `registeredBy` of an entry whose registrant has no subject. */
export const ANONYMOUS_REGISTRANT = 'anonymous';

/** The record of an entry registered at runtime; one that the host registers may leave out who did and when. */
type RuntimeRecord = RuntimeEntryOwner & { registeredBy?: string; registeredAt?: number };

/** Whether an anonymous caller registered the entry, and not the host, which names no registrant. */
function isOfAnonymousCaller(record: RuntimeRecord): boolean {
  return !record.ownerSub && record.registeredBy === ANONYMOUS_REGISTRANT;
}

/**
 * Whether the caller may be listed and run an entry as far as its registrant goes. Without
 * `future.privateRuntimeEntries` everybody may. With it an entry registered at runtime is its registrant's own, and
 * another caller needs `execute` rules it declares; one declared in code or registered by the host is everybody's, and
 * one of an anonymous caller without a session is every anonymous caller's.
 */
export function isEntryOfCaller(
  scope: ScopeEntry | undefined,
  entry: JobEntry | WorkflowEntry,
  authInfo: Partial<Record<string, unknown>> | undefined,
  builder: AuthoritiesContextBuilder | undefined,
): boolean {
  if (!scope?.metadata.future?.privateRuntimeEntries || !entry.isDynamic()) return true;
  const permissions: JobPermission[] | undefined = entry.metadata.permissions;
  if (permissions?.some((rule) => rule.action === 'execute')) return true;
  const record = entry.record as RuntimeRecord;
  if (isRegistrant(record, authInfo, builder)) return true;
  if (record.ownerSub || record.ownerSessionId) return false;
  return !isOfAnonymousCaller(record) || !runOwnerOf(authInfo, builder).ownerSub;
}

/** How many workflows one caller keeps registered at runtime unless `jobs.maxRuntimeWorkflowsPerCaller` says otherwise. */
export const DEFAULT_RUNTIME_WORKFLOWS_PER_CALLER = 1_000;

/** How long an entry of an anonymous caller is kept when anonymous callers have no place left for a new one. */
const ANONYMOUS_ENTRY_KEPT_MS = 60 * 60_000;

/**
 * Throw `WorkflowRegistrationLimitError` when the registrant has `limit` workflows registered. Anonymous callers share
 * one count, and few of them can come back to remove an entry: their oldest one makes room once it is an hour old.
 */
export function makeRoomToRegister(
  registry: { getWorkflows(includeHidden?: boolean): WorkflowEntry[]; removeDynamic(id: string): boolean },
  registrant: RuntimeEntryOwner,
  limit: number,
): void {
  const isAnonymous = !registrant.ownerSub;
  const own = registry.getWorkflows(true).filter((entry) => {
    if (!entry.isDynamic()) return false;
    const record = entry.record as RuntimeRecord;
    return isAnonymous ? isOfAnonymousCaller(record) : isSameOwner(record, registrant);
  });
  if (own.length < limit) return;
  const registeredAt = (entry: WorkflowEntry) => (entry.record as RuntimeRecord).registeredAt ?? Date.now();
  const oldest = own.reduce((first, entry) => (registeredAt(entry) < registeredAt(first) ? entry : first));
  if (!isAnonymous || Date.now() - registeredAt(oldest) < ANONYMOUS_ENTRY_KEPT_MS) {
    throw new WorkflowRegistrationLimitError(limit, isAnonymous);
  }
  registry.removeDynamic(oldest.name);
}

/** Whether the caller may update or remove a runtime entry: its registrant, or a caller its declared rules admit. */
export async function mayChangeRuntimeEntry(
  scope: ScopeEntry,
  entry: { owner: RuntimeEntryOwner; permissions: JobPermission[] | undefined },
  action: 'update' | 'delete',
  authInfo: Partial<Record<string, unknown>>,
): Promise<boolean> {
  const builder = scope.authoritiesContextBuilder;
  if (isRegistrant(entry.owner, authInfo, builder)) return true;
  if (!entry.permissions?.some((rule) => rule.action === action)) return false;
  return JobPermissionGuard.check(entry.permissions, action, authInfo, builder);
}

function permissionsOfRun(scope: ScopeEntry, record: JobRunRecord | WorkflowRunRecord): JobPermission[] | undefined {
  if ('workflowName' in record) return scope.workflows?.findByName(record.workflowName)?.metadata.permissions;
  return scope.jobs?.findByName(record.jobName)?.metadata.permissions;
}
