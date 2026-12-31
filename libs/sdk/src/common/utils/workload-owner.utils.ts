import {
  idJagEntryOf,
  isAuthPrincipal,
  isIdJagToken,
  isReservedPersonSubject,
  machineClientOf,
  type IdJagTokenState,
  type MachineClientRef,
} from '@frontmcp/auth';

import { resolvePrincipal } from './principal.utils';

/**
 * The Workload Identity Provider entry a WAG token this server issued names: the entry id and the provider's issuer.
 * @experimental
 */
export interface WorkloadEntryRef {
  entry: string;
  issuer: string;
}

/**
 * The owner of a subscription, run or task: its subject, and what admitted it when it is no person: the entry of a WAG
 * token this server issued, or the client that acts for itself.
 */
export interface WorkloadOwnerRef {
  sub?: string;
  workload?: WorkloadEntryRef;
  client?: MachineClientRef;
}

/** The reason work owned by a disabled, pending or removed entry is refused with. */
export const WORKLOAD_ENTRY_DISABLED = 'entry_disabled';

/** The `invalid_token` description of a WAG token whose entry is no longer live. */
const WORKLOAD_TOKEN_REVOKED = 'The workload identity provider entry of this token was disabled or removed';

/** The `invalid_token` description of a client's own token whose client is no longer registered as it was. */
const CLIENT_TOKEN_REVOKED = 'The client of this token was changed or removed';

/** The `invalid_token` description of an ID-JAG's token whose entry is no longer the one it was issued under. */
const ASSERTED_TOKEN_REVOKED = 'The identity provider entry of this token was changed or removed';

/** The `invalid_token` description of an ID-JAG's token while the host cannot say whether its entry is live. */
const ASSERTED_TOKEN_UNCHECKED = 'The identity provider entry of this token could not be checked';

/** The `invalid_token` description of a token whose assertion grant entry is not known to be live. */
export function refusedTokenDescription(
  claims: Readonly<Record<string, unknown>>,
  state: Exclude<IdJagTokenState, 'live'>,
): string {
  if (machineClientOf(claims)) return CLIENT_TOKEN_REVOKED;
  if (!isIdJagToken(claims)) return WORKLOAD_TOKEN_REVOKED;
  return state === 'unchecked' ? ASSERTED_TOKEN_UNCHECKED : ASSERTED_TOKEN_REVOKED;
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

/**
 * The client a caller is, when it acts for itself: this server says so with the grant (`gty`) in each such token.
 * Undefined for any other caller, also for a person whose provider gives them a subject that looks like a client's.
 */
export function machineClientRefOf(
  authInfo: Partial<Record<string, unknown>> | undefined,
): MachineClientRef | undefined {
  const claims = authInfo && resolvePrincipal(authInfo).claims;
  return claims?.['gty'] === 'client_credentials' ? machineClientOf(claims) : undefined;
}

/** The caller as the owner of work it starts: its subject and, when it is no person, its entry or client. */
export function workloadOwnerOf(authInfo: Partial<Record<string, unknown>> | undefined): WorkloadOwnerRef {
  const clientId = authInfo?.['clientId'];
  const sub = principalOf(authInfo)?.sub ?? (typeof clientId === 'string' ? clientId : undefined);
  const workload = workloadEntryOf(authInfo);
  const client = machineClientRefOf(authInfo);
  return { ...(sub && { sub }), ...(workload && { workload }), ...(client && { client }) };
}

/** Whether an owner is no person: it names an entry or a client, or its subject is in the namespace of one. */
export function isWorkloadOwned(owner: WorkloadOwnerRef): boolean {
  if (owner.workload !== undefined || owner.client !== undefined) return true;
  return typeof owner.sub === 'string' && isReservedPersonSubject(owner.sub);
}

/**
 * Whether the owner's work may go on. A person's may, with no registry read; a WAG principal's only while its entry is
 * live, and a client's only while it is registered as it was. Throws when the registry cannot be read.
 */
export async function isWorkloadOwnerLive(auth: unknown, owner: WorkloadOwnerRef): Promise<boolean> {
  if (!isWorkloadOwned(owner)) return true;
  const check = auth as WorkloadOwnerCheck | undefined;
  if (!check?.isWorkloadOwnerLive) return owner.workload === undefined;
  return check.isWorkloadOwnerLive(owner);
}

/** The auth instance's checks of the tokens it issued (`LocalPrimaryAuth`). */
interface IssuedTokenCheck {
  isIssuedTokenLive?(claims: Record<string, unknown>): Promise<boolean>;
  issuedTokenState?(claims: Record<string, unknown>): Promise<IdJagTokenState>;
}

/** The claims of a caller's token that names the ID-JAG entry it was issued under; undefined for any other caller. */
function assertedClaimsOf(caller: Partial<Record<string, unknown>> | undefined): Record<string, unknown> | undefined {
  const claims = caller && resolvePrincipal(caller).claims;
  return claims && idJagEntryOf(claims) ? claims : undefined;
}

/**
 * What {@link entryPushCheck} asks for a person an ID-JAG named, with why not: `'unchecked'` while the entry of their
 * token cannot be asked for. Undefined for any other caller.
 */
export function assertedTokenCheck(
  auth: unknown,
  caller: Partial<Record<string, unknown>> | undefined,
): (() => Promise<IdJagTokenState>) | undefined {
  const issuer = auth as IssuedTokenCheck | undefined;
  const claims = issuer?.issuedTokenState && assertedClaimsOf(caller);
  if (!claims) return undefined;
  return async () => (await issuer?.issuedTokenState?.(claims).catch(() => undefined)) ?? 'unchecked';
}

/**
 * What is asked before something is pushed to a caller whose token ends with an assertion grant entry, a WAG principal
 * or a person an ID-JAG named: whether the entry is still live, which a registry or a `resolveIssuer` that cannot
 * answer does not say. Undefined for any other caller, who needs no check.
 */
export function entryPushCheck(
  auth: unknown,
  caller: Partial<Record<string, unknown>> | undefined,
): (() => Promise<boolean>) | undefined {
  const owner = workloadOwnerOf(caller);
  if (isWorkloadOwned(owner)) return () => isWorkloadOwnerLive(auth, owner).catch(() => false);
  const issuer = auth as IssuedTokenCheck | undefined;
  const claims = issuer?.isIssuedTokenLive && assertedClaimsOf(caller);
  if (!claims) return undefined;
  return async () => (await issuer?.isIssuedTokenLive?.(claims).catch(() => false)) === true;
}
