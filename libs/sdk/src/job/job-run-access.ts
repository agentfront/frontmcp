import {
  isAnonymousSubject,
  normalizeIssuer,
  type AuthoritiesContextBuilder,
  type MachineClientRef,
} from '@frontmcp/auth';
import { base64urlEncode, randomBytes, sha256Base64url, timingSafeEqual } from '@frontmcp/utils';

import { appIdOfEntry, isAppGranted } from '../auth/app-grant';
import { type ScopeEntry } from '../common';
import { type JobEntry } from '../common/entries/job.entry';
import { type WorkflowEntry } from '../common/entries/workflow.entry';
import { type JobPermission } from '../common/metadata/job.metadata';
import { hostSubjectOf, namingOf } from '../common/utils/issuer-subject.utils';
import { resolvePrincipal } from '../common/utils/principal.utils';
import {
  isWorkloadOwnerLive,
  machineClientRefOf,
  workloadEntryOf,
  workloadOwnerOf,
} from '../common/utils/workload-owner.utils';
import { JobRegistrationLimitError, WorkloadEntryDisabledError } from '../errors';
import { STATELESS_SESSION_ID } from '../transport/transport.types';
import type { JobExecutionManager } from './execution/job-execution.manager';
import { JobPermissionGuard } from './job-permission.guard';
import type { JobRegistryInterface } from './job.registry';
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

/** What a run a scope starts records of where it started, so servers that share a job store tell their runs apart. */
export function runOriginOf(scope: ScopeEntry | undefined): Pick<JobRunRecord, 'serverName' | 'scopeId'> {
  return { scopeId: scope?.id, serverName: scope?.metadata?.info?.name };
}

/** Whether a run started in this scope of this server, as far as its record names them. */
export function isStartedIn(scope: ScopeEntry, record: Pick<JobRunRecord, 'serverName' | 'scopeId'>): boolean {
  const { scopeId, serverName } = runOriginOf(scope);
  return (record.scopeId ?? scopeId) === scopeId && (record.serverName ?? serverName) === serverName;
}

/**
 * The owner of a run the caller starts: their subject, their token's issuer and their tenant (`auth.tenant`), each
 * when there is one; none for an anonymous caller. It is who `callerOf()` says, but `claimsMapping` may name the subject
 * of a token, and a client id alone names no owner.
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

/** Whether two issuers are one, however each is written: with a slash at the end or without. None is only none. */
function isSameIssuer(left: string | undefined, right: string | undefined): boolean {
  return left === right || (!!left && !!right && normalizeIssuer(left) === normalizeIssuer(right));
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

/** The WAG entry or the client of the owner of a run the caller starts; none for a person. */
export function runWorkloadOf(
  authInfo: Partial<Record<string, unknown>> | undefined,
): Pick<JobRunRecord, 'ownerWorkload' | 'ownerClient'> {
  const workload = workloadEntryOf(authInfo);
  const client = machineClientRefOf(authInfo);
  return { ...(workload && { ownerWorkload: workload }), ...(client && { ownerClient: client }) };
}

/** Throw `WorkloadEntryDisabledError` when the caller is a WAG principal whose entry is disabled, pending or removed. */
export async function assertWorkloadCallerLive(
  auth: unknown,
  authInfo: Partial<Record<string, unknown>> | undefined,
): Promise<void> {
  if (!(await isWorkloadOwnerLive(auth, workloadOwnerOf(authInfo)))) throw new WorkloadEntryDisabledError();
}

/** The stored owner of a run: its subject, issuer and tenant, and its WAG entry or client. */
export type RunOwnerRef = Pick<JobRunRecord, 'ownerSub' | 'ownerIss' | 'ownerTenant' | 'ownerWorkload' | 'ownerClient'>;

/** The owner of a stored run, as data its attempts and steps are checked against; never a credential. */
export function runOwnerRefOf(record: RunOwnerRef): RunOwnerRef {
  return {
    ...(record.ownerSub !== undefined && { ownerSub: record.ownerSub }),
    ...(record.ownerIss !== undefined && { ownerIss: record.ownerIss }),
    ...(record.ownerTenant !== undefined && { ownerTenant: record.ownerTenant }),
    ...(record.ownerWorkload && { ownerWorkload: record.ownerWorkload }),
    ...(record.ownerClient && { ownerClient: record.ownerClient }),
  };
}

/**
 * Throw `WorkloadEntryDisabledError` when a stored run's owner is a WAG principal whose entry is no longer live. Throws
 * the registry's error when it cannot be read.
 */
export async function assertRunOwnerLive(auth: unknown, owner: RunOwnerRef): Promise<void> {
  const workloadOwner = { sub: owner.ownerSub, workload: owner.ownerWorkload, client: owner.ownerClient };
  if (!(await isWorkloadOwnerLive(auth, workloadOwner))) throw new WorkloadEntryDisabledError();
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
 * match on the owning issuer, subject and tenant, or on the session for a run without one (anonymous and public
 * servers), or the run token it got at start (`runToken`). Anyone else may only when the job or workflow declares `permissions` for that action and the
 * caller passes them, so a job with no such rule keeps its runs private (GHSA-58v2-gpcc-jmqv). Without the run token,
 * the caller's token must be granted the app of the job, or of each job of the workflow. A run another scope or another
 * server started is not reachable here, even when they share a store.
 */
export async function mayAccessRun(
  scope: ScopeEntry,
  record: JobRunRecord | WorkflowRunRecord,
  action: 'read' | 'delete',
  authInfo: Partial<Record<string, unknown>>,
  runToken?: string,
): Promise<boolean> {
  if (!isStartedIn(scope, record)) return false;
  if (holdsRunToken(record, runToken)) return true;
  const entry = entryOfRun(scope, record);
  if (entry && ungrantedJobOf(scope, entry, scope.jobs, authInfo) !== undefined) return false;
  const builder = scope.authoritiesContextBuilder;
  if (record.ownerSub) {
    if (isSameOwner(record, runOwnerOf(authInfo, builder))) return true;
  } else if (callerSessionOf(record.sessionId) && record.sessionId === authInfo['sessionId']) {
    return true;
  }
  const permissions: JobPermission[] | undefined = entry?.metadata.permissions;
  if (!permissions?.some((rule) => rule.action === action)) return false;
  return JobPermissionGuard.check(permissions, action, authInfo, builder);
}

/**
 * Who registered a runtime job or workflow: their subject, issuer and tenant, with the entry of a WAG principal, and the
 * session of an anonymous caller that has a lasting one (a 2026-07-28 request is a new anonymous caller each time).
 */
export function registrantOf(
  authInfo: Partial<Record<string, unknown>> | undefined,
  builder: AuthoritiesContextBuilder | undefined,
): RuntimeEntryOwner {
  const owner = runOwnerOf(authInfo, builder);
  if (!isAnonymousSubject(owner.ownerSub)) return { ...owner, ...runWorkloadOf(authInfo) };
  const sessionId = callerSessionOf(authInfo?.['sessionId']);
  return { ...owner, ...(sessionId && !isAnonymousSubject(sessionId) && { ownerSessionId: sessionId }) };
}

/** The owner fields a job or workflow registered at runtime carries. */
export interface RuntimeEntryOwner {
  ownerSub?: string;
  ownerIss?: string;
  ownerTenant?: string;
  ownerWorkload?: { entry: string; issuer: string };
  ownerClient?: MachineClientRef;
  ownerSessionId?: string;
}

/** The registrant of a job or workflow registered at runtime, as its WAG checks read it; none for a declared one. */
export function registrantRefOf(entry: JobEntry | WorkflowEntry): RunOwnerRef | undefined {
  if (!entry.isDynamic()) return undefined;
  return runOwnerRefOf(entry.record as RuntimeEntryOwner);
}

/** Whether the caller registered the entry: the same subject, issuer and tenant, or the session of one without a subject. */
function isRegistrant(owner: RuntimeEntryOwner, caller: RunOwnerRef, sessionId: unknown): boolean {
  if (owner.ownerSub) return isSameOwner(owner, caller);
  return callerSessionOf(owner.ownerSessionId) !== undefined && owner.ownerSessionId === sessionId;
}

/** Whether the caller may update or remove a runtime entry: its registrant, or a caller its declared rules admit. */
export async function mayChangeRuntimeEntry(
  scope: ScopeEntry,
  entry: { owner: RuntimeEntryOwner; permissions: JobPermission[] | undefined },
  action: 'update' | 'delete',
  authInfo: Partial<Record<string, unknown>>,
): Promise<boolean> {
  const builder = scope.authoritiesContextBuilder;
  if (isRegistrant(entry.owner, runOwnerOf(authInfo, builder), authInfo['sessionId'])) return true;
  if (!entry.permissions?.some((rule) => rule.action === action)) return false;
  return JobPermissionGuard.check(entry.permissions, action, authInfo, builder);
}

/** The caller a use of a job or workflow is checked for. */
export interface EntryCaller {
  authInfo?: Partial<Record<string, unknown>>;
  /** The stored owner of a detached run, which runs without its caller's auth. */
  runOwner?: RunOwnerRef;
  authoritiesContextBuilder?: AuthoritiesContextBuilder;
}

/**
 * Whether the caller may list or run a job or workflow. Their token is granted the entry's app, they pass the entry's
 * rules for each action, and an entry registered at runtime is its registrant's own: anyone else also needs `execute`
 * rules it declares.
 */
export async function mayUseEntry(
  scope: ScopeEntry,
  entry: JobEntry | WorkflowEntry,
  actions: readonly ('list' | 'create' | 'execute')[],
  caller: EntryCaller,
): Promise<boolean> {
  if (!isAppGranted(scope, appIdOfEntry(scope, entry), caller.authInfo)) return false;
  const permissions: JobPermission[] | undefined = entry.metadata.permissions;
  if (!permissions?.some((rule) => rule.action === 'execute') && !isOwnOrShared(entry, caller)) return false;
  for (const action of actions) {
    const { authInfo, authoritiesContextBuilder } = caller;
    if (!(await JobPermissionGuard.check(permissions, action, authInfo, authoritiesContextBuilder))) return false;
  }
  return true;
}

/**
 * Whether an entry is the caller's own, or nobody's: one declared in code or registered by the host. One registered by
 * an anonymous caller no later request can be told to come from is every anonymous caller's.
 */
function isOwnOrShared(entry: JobEntry | WorkflowEntry, caller: EntryCaller): boolean {
  if (!entry.isDynamic()) return true;
  const owner = entry.record as RegisteredRecord;
  const callerOwner = caller.runOwner ?? runOwnerOf(caller.authInfo, caller.authoritiesContextBuilder);
  if (isRegistrant(owner, callerOwner, caller.authInfo?.['sessionId'])) return true;
  if (!isAnonymousSubject(owner.ownerSub) || owner.ownerSessionId) return false;
  return !isOfAnonymousCaller(owner) || isAnonymousSubject(callerOwner.ownerSub);
}

/** The record of an entry registered at runtime; one that the host registers may leave out who did and when. */
type RegisteredRecord = RuntimeEntryOwner & { registeredBy?: string; registeredAt?: number };

/** Whether a caller registered the entry (`register_workflow`), so that only this process has it. */
export function isRegisteredByCaller(entry: JobEntry | WorkflowEntry): boolean {
  return entry.isDynamic() && (entry.record as RegisteredRecord).registeredBy !== undefined;
}

/** Whether an anonymous caller registered the entry, and not the host, which names no owner. */
function isOfAnonymousCaller(owner: RegisteredRecord): boolean {
  if (owner.ownerSub === undefined) return owner.registeredBy === ANONYMOUS_REGISTRANT;
  return isAnonymousSubject(owner.ownerSub);
}

/** The `registeredBy` of an entry whose registrant has no subject. */
export const ANONYMOUS_REGISTRANT = 'anonymous';

/** How many jobs, and how many workflows, one caller keeps registered at runtime; anonymous callers share one count. */
export const MAX_RUNTIME_ENTRIES_PER_CALLER = 100;

/** How long an entry of an anonymous caller is kept when anonymous callers have no place left for a new one. */
export const ANONYMOUS_ENTRY_KEPT_MS = 60 * 60_000;

/**
 * Throw `JobRegistrationLimitError` when the registrant has {@link MAX_RUNTIME_ENTRIES_PER_CALLER} of the entries.
 * Anonymous callers share that count, and few of them can come back to remove an entry: their oldest one makes room once
 * it is {@link ANONYMOUS_ENTRY_KEPT_MS} old.
 */
export function makeRoomToRegister(
  entries: readonly (JobEntry | WorkflowEntry)[],
  registry: { removeDynamic(id: string): boolean },
  registrant: RuntimeEntryOwner,
  kind: 'job' | 'workflow',
): void {
  const isAnonymous = isAnonymousSubject(registrant.ownerSub);
  const own = entries.filter((entry) => {
    if (!entry.isDynamic()) return false;
    const owner = entry.record as RegisteredRecord;
    return isAnonymous ? isOfAnonymousCaller(owner) : isSameOwner(owner, registrant);
  });
  if (own.length < MAX_RUNTIME_ENTRIES_PER_CALLER) return;
  const ageOf = (entry: JobEntry | WorkflowEntry) =>
    Date.now() - ((entry.record as RegisteredRecord).registeredAt ?? Date.now());
  const oldest = own.reduce((a, b) => (ageOf(b) > ageOf(a) ? b : a));
  if (!isAnonymous || ageOf(oldest) < ANONYMOUS_ENTRY_KEPT_MS) {
    throw new JobRegistrationLimitError(kind, MAX_RUNTIME_ENTRIES_PER_CALLER, isAnonymous);
  }
  registry.removeDynamic(oldest.name);
}

/** The job or workflow of a stored run, while it is registered. */
function entryOfRun(scope: ScopeEntry, record: JobRunRecord | WorkflowRunRecord): JobEntry | WorkflowEntry | undefined {
  return 'workflowName' in record
    ? scope.workflows?.findByName(record.workflowName)
    : scope.jobs?.findByName(record.jobName);
}

/** The first job a run of the entry runs, itself or a workflow's step, whose app the caller's token was not granted. */
export function ungrantedJobOf(
  scope: ScopeEntry,
  entry: JobEntry | WorkflowEntry,
  jobs: Pick<JobRegistryInterface, 'findByName'> | undefined,
  authInfo: Partial<Record<string, unknown>> | undefined,
): string | undefined {
  const { metadata } = entry;
  const jobNames = 'steps' in metadata ? metadata.steps.map((step) => step.jobName) : [entry.name];
  return jobNames.find((jobName) => {
    const job = jobs?.findByName(jobName);
    return job !== undefined && !isAppGranted(scope, appIdOfEntry(scope, job), authInfo);
  });
}
