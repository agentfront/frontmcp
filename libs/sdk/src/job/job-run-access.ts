import { type AuthoritiesContextBuilder } from '@frontmcp/auth';

import { type ScopeEntry } from '../common';
import { type JobPermission } from '../common/metadata/job.metadata';
import { hostSubjectOf, namingOf } from '../common/utils/issuer-subject.utils';
import { resolvePrincipal } from '../common/utils/principal.utils';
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
    owner.ownerSub === caller.ownerSub && owner.ownerIss === caller.ownerIss && owner.ownerTenant === caller.ownerTenant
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
    if (isSameOwner(owner, runOwnerOf(authInfo, builder))) return true;
  } else if (callerSessionOf(owner.ownerSessionId) && owner.ownerSessionId === authInfo['sessionId']) {
    return true;
  }
  if (!entry.permissions?.some((rule) => rule.action === action)) return false;
  return JobPermissionGuard.check(entry.permissions, action, authInfo, builder);
}

function permissionsOfRun(scope: ScopeEntry, record: JobRunRecord | WorkflowRunRecord): JobPermission[] | undefined {
  if ('workflowName' in record) return scope.workflows?.findByName(record.workflowName)?.metadata.permissions;
  return scope.jobs?.findByName(record.jobName)?.metadata.permissions;
}
