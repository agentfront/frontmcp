/**
 * The owner of a stored webhook subscription, named as their own requests name them, for the work the server does for
 * them later: no token is stored, and none is needed.
 */
import {
  detectPrincipalForMode,
  isStaticMode,
  subjectIdIssuerOf,
  subjectIdOriginOf,
  tenantOf,
  type AuthPrincipal,
} from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';
import { type RequestEntry } from '@frontmcp/utils';

import {
  decidedPrincipalOf,
  principalIssuerOf,
  transparentPrincipalIssuer,
  type IssuerSource,
} from '../auth/caller-identity';
import { type LocalPrimaryAuth } from '../auth/instances/instance.local-primary-auth';
import { type EventSubscriber, type ScopeEntry } from '../common';
import { hostSubjectOf, keptIssuerOf } from '../common/utils/issuer-subject.utils';
import { resolvePrincipal } from '../common/utils/principal.utils';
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
}

/** The parts of a stored subscription that say who owns it. */
export type OwnedSubscription = Pick<EventSubscriptionRecord, 'principalKey' | 'subscriber' | 'owner'>;

/** The owner a caller's subscription keeps, given the `subscriber` stored with it. */
export function ownerIdentityOf(
  authInfo: Partial<AuthInfo>,
  subscriber: Pick<EventSubscriber, 'claims'>,
): EventOwnerIdentity {
  const { sub, claims } = resolvePrincipal(authInfo as Partial<Record<string, unknown>>);
  const principalIssuer = principalIssuerOf(authInfo);
  const signInIssuer = principalIssuer === undefined ? keptIssuerOf(authInfo) : undefined;
  const userId = hostSubjectOf(authInfo);
  const tenant = tenantOf(authInfo);
  const principal = decidedPrincipalOf(authInfo, claims);
  return {
    sub,
    ...(principalIssuer !== undefined && { principalIssuer }),
    ...(signInIssuer !== undefined && { signInIssuer }),
    ...(userId !== undefined && { userId }),
    ...(tenant !== undefined && { tenant }),
    ...(principal !== undefined && { principal }),
    ...(!haveSameClaims(subscriber.claims, claims) && { claims }),
  };
}

/** Whether two sets of claims have the same names and values, as a store keeps them. */
function haveSameClaims(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const names = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...names].every((name) => JSON.stringify(a[name]) === JSON.stringify(b[name]));
}

/**
 * The auth info of a stored subscription's owner, as a request of theirs without a session has it, but without a token.
 * Undefined when the record does not say exactly who they are.
 */
export function ownerAuthInfoOf(scope: { auth?: unknown }, record: OwnedSubscription): Partial<AuthInfo> | undefined {
  const { subscriber } = record;
  const owner = record.owner ?? ownerOfKey((scope.auth ?? {}) as OwnerKeyAuth, record);
  if (!owner) return undefined;
  const { sub, principalIssuer, signInIssuer, userId, tenant, principal } = owner;
  const user = { ...(owner.claims ?? subscriber.claims), sub, ...(subscriber.iss && { iss: subscriber.iss }) };
  const extra = {
    user,
    ...(principalIssuer !== undefined && { principalIssuer }),
    ...(principal !== undefined && { principal }),
    ...(tenant !== undefined && { tenant }),
    ...(signInIssuer !== undefined && { signInIssuer }),
    ...(userId !== undefined && { userId }),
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

/** An owner key: the encoded tenant it is behind, if any, then `<issuer>#<sub>` or `<sub>`. */
const OWNER_KEY = /^(?:tenant-principal:([^:]+):)?principal:(.+)$/s;

/** The parts of a server's auth that say whom its owner keys name. */
type OwnerKeyAuth = IssuerSource & Partial<Pick<LocalPrimaryAuth, 'acceptsGrantSubject'>>;

/**
 * The owner of a subscription stored without `owner`, read from its owner key, which was made from the token itself.
 * Undefined for a key that does not say exactly who they are.
 */
function ownerOfKey(
  auth: OwnerKeyAuth,
  { principalKey, subscriber }: OwnedSubscription,
): EventOwnerIdentity | undefined {
  const [, encodedTenant, subject] = OWNER_KEY.exec(principalKey) ?? [];
  const named = subject === undefined ? undefined : splitSubject(subject, subscriber);
  const tenant = encodedTenant === undefined ? undefined : decodedTenant(encodedTenant);
  if (!named || (encodedTenant !== undefined && tenant === undefined)) return undefined;
  const { sub, issuer } = named;
  const namesOtherIssuer = issuer !== undefined && issuer !== subscriber.iss;
  if (!namesOtherIssuer && !namesOwnUser(auth, { ...subscriber.claims, sub })) return undefined;
  // The key has the token's own `iss` for a transparent caller of an additional issuer
  const principalIssuer = namesOtherIssuer ? issuer : transparentPrincipalIssuer(auth, subscriber.iss);
  const isStaticKey = auth.options !== undefined && isStaticMode(auth.options);
  return {
    sub,
    ...(principalIssuer !== undefined && { principalIssuer }),
    ...(tenant !== undefined && { tenant }),
    ...(isStaticKey && { principal: detectPrincipalForMode({ sub }, 'static') }),
  };
}

/**
 * Whether a token whose key names no other issuer is one of the server's own users. Where a provider may name them, only
 * the token's `sub_id` says so.
 */
function namesOwnUser(auth: OwnerKeyAuth, claims: Record<string, unknown>): boolean {
  const subject = { subjectIssuer: subjectIdIssuerOf(claims), subjectOrigin: subjectIdOriginOf(claims) };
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
