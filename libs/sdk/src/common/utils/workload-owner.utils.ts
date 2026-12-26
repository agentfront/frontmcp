import { isAuthPrincipal, isIdJagToken, isWorkloadSubject } from '@frontmcp/auth';

/**
 * The Workload Identity Provider entry a WAG token this server issued names: the entry id and the provider's issuer.
 * @experimental
 */
export interface WorkloadEntryRef {
  entry: string;
  issuer: string;
}

/** The owner of a subscription, run or task: its subject, and its entry when a WAG token this server issued made it. */
export interface WorkloadOwnerRef {
  sub?: string;
  workload?: WorkloadEntryRef;
}

/** The reason work owned by a disabled, pending or removed entry is refused with. */
export const WORKLOAD_ENTRY_DISABLED = 'entry_disabled';

/** The `invalid_token` description of a WAG token whose entry is no longer live. */
const WORKLOAD_TOKEN_REVOKED = 'The workload identity provider entry of this token was disabled or removed';

/** The `invalid_token` description of an ID-JAG's token whose entry is no longer the one it was issued under. */
const ASSERTED_TOKEN_REVOKED = 'The identity provider entry of this token was changed or removed';

/** The `invalid_token` description of a token whose assertion grant entry is no longer live. */
export function revokedTokenDescription(claims: Readonly<Record<string, unknown>>): string {
  return isIdJagToken(claims) ? ASSERTED_TOKEN_REVOKED : WORKLOAD_TOKEN_REVOKED;
}

/** The auth instance's check of a workload owner (`LocalPrimaryAuth.isWorkloadOwnerLive`). */
interface WorkloadOwnerCheck {
  isWorkloadOwnerLive?(owner: WorkloadOwnerRef): Promise<boolean>;
}

/** The principal a verified request's auth info carries, as `this.auth.principal` reads it. */
function principalOf(authInfo: Partial<Record<string, unknown>> | undefined) {
  const extra = authInfo?.['extra'];
  const principal = extra && typeof extra === 'object' ? (extra as Record<string, unknown>)['principal'] : undefined;
  return isAuthPrincipal(principal) ? principal : undefined;
}

/** The entry of the caller's WAG principal; undefined for any other caller. */
export function workloadEntryOf(authInfo: Partial<Record<string, unknown>> | undefined): WorkloadEntryRef | undefined {
  const workload = principalOf(authInfo)?.workload;
  return workload ? { entry: workload.entry, issuer: workload.issuer } : undefined;
}

/** The caller as the owner of work it starts: its subject and, for a WAG principal, its entry. */
export function workloadOwnerOf(authInfo: Partial<Record<string, unknown>> | undefined): WorkloadOwnerRef {
  const clientId = authInfo?.['clientId'];
  const sub = principalOf(authInfo)?.sub ?? (typeof clientId === 'string' ? clientId : undefined);
  const workload = workloadEntryOf(authInfo);
  return { ...(sub && { sub }), ...(workload && { workload }) };
}

/** Whether an owner is a WAG principal: it names an entry, or its subject is in the `wag:` namespace. */
export function isWorkloadOwned(owner: WorkloadOwnerRef): boolean {
  return owner.workload !== undefined || (typeof owner.sub === 'string' && isWorkloadSubject(owner.sub));
}

/**
 * Whether the owner's work may go on. An owner that is not a WAG principal may, with no registry read; a WAG principal
 * only while its entry is live. Throws when the registry cannot be read.
 */
export async function isWorkloadOwnerLive(auth: unknown, owner: WorkloadOwnerRef): Promise<boolean> {
  if (!isWorkloadOwned(owner)) return true;
  const check = auth as WorkloadOwnerCheck | undefined;
  if (!check?.isWorkloadOwnerLive) return owner.workload === undefined;
  return check.isWorkloadOwnerLive(owner);
}

/**
 * What is asked before something is pushed to a WAG principal: whether its entry is still live, which a registry that
 * cannot be read does not say. Undefined for any other caller, who needs no check.
 */
export function workloadPushCheck(
  auth: unknown,
  caller: Partial<Record<string, unknown>> | undefined,
): (() => Promise<boolean>) | undefined {
  const owner = workloadOwnerOf(caller);
  if (!isWorkloadOwned(owner)) return undefined;
  return () => isWorkloadOwnerLive(auth, owner).catch(() => false);
}
