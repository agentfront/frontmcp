/**
 * The owner of a stored webhook subscription, named as their own requests name them, for the work the server does for
 * them later: no token is stored, and none is needed.
 */
import {
  detectPrincipal,
  detectPrincipalForMode,
  IN_PROCESS_ISSUER,
  isIdJagToken,
  isOrchestratedMode,
  isStaticMode,
  isTransparentMode,
  principalIssuerOf,
  subjectIdIssuerOf,
  subjectIdOriginOf,
  tenantOf,
  WAG_GRANT_PROFILE,
  wagTokenSubject,
  type AuthPrincipal,
  type MachineClientRef,
} from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';
import { type RequestEntry } from '@frontmcp/utils';

import { appGrantOf, getAuthorizedAppIds } from '../auth/authorized-apps.utils';
import { decidedPrincipalOf, transparentPrincipalIssuer, type IssuerSource } from '../auth/caller-identity';
import { type LocalPrimaryAuth } from '../auth/instances/instance.local-primary-auth';
import { type EventSubscriber, type ScopeEntry } from '../common';
import { hostSubjectOf, keptIssuerOf } from '../common/utils/issuer-subject.utils';
import { resolvePrincipal } from '../common/utils/principal.utils';
import { type WorkloadEntryRef } from '../common/utils/workload-owner.utils';
import { ownRequest } from '../context/request-owner';
import { type EventSubscriptionRecord } from './subscription/event-subscription.store';

/** What a subscription keeps to name its owner in later work, beside `subscriber`. It holds no token. */
export interface EventOwnerIdentity {
  /** The token's own subject; `subscriber.sub` is the one `claimsMapping.userId` resolves. */
  sub: string;
  /** The issuer that qualifies the subject, when it is not the server's own. */
  principalIssuer?: string;
  /** The issuer a host named the owner with in process, when it is not the scope's own (`extra.signInIssuer`). */
  signInIssuer?: string;
  /** The user a host named beside the token's, whom everything kept for the caller belongs to (`extra.userId`). */
  userId?: string;
  /** The caller's tenant (`auth.tenant`). */
  tenant?: string;
  /** The caller's principal, when the server decided another than the claims name. */
  principal?: AuthPrincipal;
  /** The token's claims, when `subscriber.claims` are not the same: a `claimsResolver` decides those. */
  claims?: Record<string, unknown>;
  /** The apps the caller was granted, when the claims do not name them all (`extra.authorization`). */
  apps?: string[];
}

/** The parts of a stored subscription that say who owns it; its owner key says so for one stored without `owner`. */
export type OwnedSubscription = Pick<EventSubscriptionRecord, 'subscriber' | 'owner'> &
  Partial<Pick<EventSubscriptionRecord, 'principalKey'>>;

/** The owner a caller's subscription keeps, given the `subscriber` stored with it. */
export function ownerIdentityOf(
  authInfo: Partial<AuthInfo>,
  subscriber: Pick<EventSubscriber, 'claims'>,
  scope: { auth?: unknown; signInIssuer?: string } = {},
): EventOwnerIdentity {
  const { sub, claims } = resolvePrincipal(authInfo as Partial<Record<string, unknown>>);
  const principalIssuer = principalIssuerOf(authInfo);
  const signInIssuer = principalIssuer === undefined ? keptIssuerOf(authInfo) : undefined;
  const userId = hostSubjectOf(authInfo);
  const tenant = tenantOf(authInfo);
  const principal = decidedPrincipalOf(authInfo, claims, { issuedHere: issuesTokens(scope) });
  const apps = appGrantOf(undefined, authInfo);
  return {
    sub,
    ...(principalIssuer !== undefined && { principalIssuer }),
    ...(signInIssuer !== undefined && signInIssuer !== scope.signInIssuer && { signInIssuer }),
    ...(userId !== undefined && { userId }),
    ...(tenant !== undefined && { tenant }),
    ...(principal !== undefined && { principal }),
    ...(!haveSameClaims(subscriber.claims, claims) && { claims }),
    ...(apps && apps.size !== getAuthorizedAppIds({ user: claims })?.size && { apps: [...apps] }),
  };
}

/** Whether the callers of a server have tokens it issued itself. */
function issuesTokens({ auth }: { auth?: unknown }): boolean {
  const { options } = (auth ?? {}) as OwnerAuth;
  return options !== undefined && isOrchestratedMode(options);
}

/** Whether two sets of claims have the same names and values, as a store keeps them. */
function haveSameClaims(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const names = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...names].every((name) => JSON.stringify(a[name]) === JSON.stringify(b[name]));
}

/** The owner a stored subscription names, by its `owner` or its owner key; undefined when neither says exactly who. */
export function storedOwnerOf(scope: { auth?: unknown }, record: OwnedSubscription): EventOwnerIdentity | undefined {
  const { owner } = record;
  if (owner?.sub !== undefined) return { ...owner, sub: owner.sub };
  return ownerOfKey((scope.auth ?? {}) as OwnerAuth, record);
}

/** The issuer that named a stored subscription's owner, when it is not the server's own. */
export function ownerIssuerOf(scope: { auth?: unknown }, record: OwnedSubscription): string | undefined {
  const owner = record.owner ?? storedOwnerOf(scope, record);
  return owner ? owner.principalIssuer : subscriberIssuerOf((scope.auth ?? {}) as OwnerAuth, record.subscriber);
}

/**
 * The auth info of a stored subscription's owner, as a request of theirs without a session has it, but without a token.
 * Undefined when the record does not say exactly who they are.
 */
export function ownerAuthInfoOf(
  scope: { auth?: unknown; signInIssuer?: string },
  record: OwnedSubscription,
): Partial<AuthInfo> | undefined {
  const { subscriber } = record;
  const owner = storedOwnerOf(scope, record);
  if (!owner) return undefined;
  const { sub, principalIssuer, signInIssuer = scope.signInIssuer, userId, tenant, apps } = owner;
  const user = { ...(owner.claims ?? subscriber.claims), sub, ...(subscriber.iss && { iss: subscriber.iss }) };
  const issuedHere = issuesTokens(scope);
  const principal = owner.principal ?? (issuedHere ? detectPrincipal(user, { issuedHere }) : undefined);
  const extra = {
    user,
    ...(principalIssuer !== undefined && { principalIssuer }),
    ...(principal !== undefined && { principal }),
    ...(tenant !== undefined && { tenant }),
    ...(signInIssuer !== undefined && { signInIssuer }),
    ...(userId !== undefined && { userId }),
    ...(apps && { authorization: { authorizedAppIds: apps } }),
  };
  return { clientId: sub, scopes: subscriber.scopes, user, extra } as Partial<AuthInfo>;
}

/** A request of a stored subscription's owner, and the auth info it names them with. */
export interface EventOwnerRequest {
  request: RequestEntry;
  authInfo: Partial<AuthInfo>;
}

/** A request for the owner of a stored subscription; undefined when the record does not say exactly who they are. */
export function ownerRequestOf(scope: ScopeEntry, record: OwnedSubscription): EventOwnerRequest | undefined {
  const authInfo = ownerAuthInfoOf(scope, record);
  return authInfo && { authInfo, request: ownRequest(scope, { authInfo }) };
}

/** An owner key ({@link principalKeyOf}): the encoded tenant it is behind, if any, then `<issuer>#<sub>` or `<sub>`. */
const OWNER_KEY = /^(?:issuerless-)?(?:tenant-principal:([^:]+):)?principal:(.+)$/s;

/** The parts of a server's auth that say who named the owner of a subscription. */
type OwnerAuth = IssuerSource &
  Partial<Pick<LocalPrimaryAuth, 'principalIssuerOf' | 'acceptsGrantSubject' | 'saysWhoseUser'>>;

/**
 * The issuer that named a stored subscriber, when it is not the server's own, by what their token named: its `iss` in
 * transparent mode, else its claims. An in-process caller is the server's own, and one without an `iss` too, where the
 * server accepts no such token (`verifyIssuer: false` does).
 */
function subscriberIssuerOf(
  auth: OwnerAuth,
  { principalIssuer, iss, claims }: Pick<EventSubscriber, 'principalIssuer' | 'iss' | 'claims'>,
): string | undefined {
  if (principalIssuer !== undefined || iss === IN_PROCESS_ISSUER) return principalIssuer;
  if (auth.options === undefined || !isTransparentMode(auth.options)) return auth.principalIssuerOf?.(claims);
  if (iss === undefined && auth.options.providerConfig?.verifyIssuer !== false) return undefined;
  return transparentPrincipalIssuer(auth, iss);
}

/**
 * The owner of a subscription stored without their subject, read from its owner key, which was made from the token
 * itself. Undefined for a key that does not say exactly who they are.
 */
function ownerOfKey(
  auth: OwnerAuth,
  { principalKey = '', subscriber, owner }: OwnedSubscription,
): EventOwnerIdentity | undefined {
  const [, encodedTenant, subject] = OWNER_KEY.exec(principalKey) ?? [];
  const named = subject === undefined ? undefined : splitSubject(subject, subscriber);
  const tenant = encodedTenant === undefined ? undefined : decodedTenant(encodedTenant);
  if (!named || (encodedTenant !== undefined && tenant === undefined)) return undefined;
  const { sub, issuer } = named;
  const namesOtherIssuer = issuer !== undefined && issuer !== subscriber.iss;
  if (!owner && !namesOtherIssuer && !namesOwnUser(auth, sub, subscriber)) return undefined;
  // The key has the token's own `iss` for a transparent caller of an additional issuer
  const keyedIssuer = namesOtherIssuer ? issuer : subscriberIssuerOf(auth, subscriber);
  const principalIssuer = owner ? owner.principalIssuer : keyedIssuer;
  const isStaticKey = auth.options !== undefined && isStaticMode(auth.options);
  return {
    sub,
    ...(principalIssuer !== undefined && { principalIssuer }),
    ...(tenant !== undefined && { tenant }),
    ...(isStaticKey && { principal: detectPrincipalForMode({ sub }, 'static') }),
    ...(subscriber.workload && { principal: workloadPrincipalOf(sub, subscriber.workload) }),
    ...(subscriber.client && { principal: clientPrincipalOf(sub, subscriber.client) }),
  };
}

/**
 * Whether a token whose key names no other issuer is one of the server's own users. Where a provider may name them, only
 * the token's `sub_id` says so. A token of an ID-JAG may have none, where the server's options say whose its people are.
 */
function namesOwnUser(
  auth: OwnerAuth,
  sub: string,
  { claims, workload, client }: Pick<EventSubscriber, 'claims' | 'workload' | 'client'>,
): boolean {
  if (workload || client) return true;
  const token = { ...claims, sub };
  if (isIdJagToken(claims)) return auth.saysWhoseUser?.(token) ?? true;
  const subject = { subjectIssuer: subjectIdIssuerOf(token), subjectOrigin: subjectIdOriginOf(token) };
  return auth.acceptsGrantSubject?.(subject) ?? true;
}

function decodedTenant(encoded: string): string | undefined {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}

/**
 * The issuer and the subject of `<issuer>#<sub>` or `<sub>`; undefined when it can be read in two ways, since a subject
 * may hold a `#` as well. The `sub` of the stored claims may be one a `claimsResolver` decided, so it can confirm a
 * reading and never makes one.
 */
function splitSubject(
  named: string,
  { iss, claims }: Pick<EventSubscriber, 'iss' | 'claims'>,
): { issuer?: string; sub: string } | undefined {
  if (iss && named.startsWith(`${iss}#`)) return { issuer: iss, sub: named.slice(iss.length + 1) };
  const separator = named.indexOf('#');
  if (separator === -1) return { sub: named };
  const claimed = claims['sub'];
  if (!iss) return named === claimed ? { sub: named } : undefined;
  // The key names another issuer than the token's own, and an issuer has no `#`
  const sub = named.slice(separator + 1);
  const readsTwoWays = typeof claimed === 'string' && claimed !== '' && sub.endsWith(`#${claimed}`);
  return readsTwoWays ? undefined : { issuer: named.slice(0, separator), sub };
}

/** The principal of a client that acts for itself. */
function clientPrincipalOf(sub: string, { clientId }: MachineClientRef): AuthPrincipal {
  return { kind: 'machine', sub, clientId, grantType: 'client_credentials' };
}

/** The principal of a caller whose token the server issued for a workload: its subject is `wag:<entry>:<workload>`. */
function workloadPrincipalOf(sub: string, { entry, issuer }: WorkloadEntryRef): AuthPrincipal {
  const namespace = wagTokenSubject(entry, '');
  const subject = sub.startsWith(namespace) ? sub.slice(namespace.length) : sub;
  return { kind: 'machine', sub, grantType: WAG_GRANT_PROFILE, workload: { issuer, subject, entry } };
}
