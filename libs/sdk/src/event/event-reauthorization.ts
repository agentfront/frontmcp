import {
  evaluatedCaller,
  IN_PROCESS_ISSUER,
  isTransparentMode,
  mayIssuerNameTenant,
  normalizeIssuer,
  type AuthOptions,
} from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';

import { type LocalPrimaryAuth } from '../auth/instances/instance.local-primary-auth';
import { type EventEntry, type EventSubscriber, type ScopeEntry } from '../common';
import { isWorkloadOwned, isWorkloadOwnerLive, WORKLOAD_ENTRY_DISABLED } from '../common/utils/workload-owner.utils';
import { isPublicError } from '../errors';
import { type EventSubscriptionRecord } from './subscription/event-subscription.store';

/** What checking a subscriber again found: still allowed, refused, or not known because the check could not be made. */
export type EventReauthorization =
  { outcome: 'granted' } | { outcome: 'refused'; reason: string } | { outcome: 'failed'; error: unknown };

export interface ReauthorizeSubscriberArgs {
  scope: Pick<ScopeEntry, 'authoritiesEngine' | 'authoritiesContextBuilder'> & {
    auth?: unknown;
    signInIssuer?: string;
  };
  event: EventEntry;
  /** The owner as stored when the subscription was created or last refreshed; see {@link namedSubscriber}. */
  subscriber: EventSubscriber;
  /** The subscription's arguments, as its event's input schema parsed them. */
  arguments: Record<string, unknown>;
  /** The auth the event's context is created with. @default the one {@link subscriberAuthInfo} rebuilds */
  authInfo?: Partial<AuthInfo>;
}

/**
 * Whether what an event's `authorize()` threw refuses the subscriber: a public error (an `EventForbiddenError`, any
 * `PublicMcpError`) is the event's answer, as the subscribe flow passes it on. Anything else (an upstream error, a
 * timeout) means the check could not be made.
 */
export function isAuthorizeRefusal(error: unknown): boolean {
  return isPublicError(error);
}

/** The parts of a stored subscription that say who its owner is. */
export type OwnedSubscription = Pick<EventSubscriptionRecord, 'subscriber' | 'owner'>;

/** The parts of a scope's auth that say whether a token names a user of another issuer. */
type SubscriberAuth = { options?: AuthOptions; issuer?: string } & Partial<
  Pick<LocalPrimaryAuth, 'principalIssuerOf' | 'saysWhoseUser'>
>;

/**
 * The issuer that named a stored subscription's owner, when it is not the server's own. A subscription stored without
 * `owner` says so by what its token named: its `iss` in transparent mode, else its claims. An in-process caller is the
 * server's own, and one without an `iss` too, where the server accepts no such token (`verifyIssuer: false` does).
 */
function ownerIssuerOf(
  scope: Pick<ReauthorizeSubscriberArgs['scope'], 'auth'>,
  { owner, subscriber: { principalIssuer, iss, claims } }: OwnedSubscription,
): string | undefined {
  if (owner) return owner.principalIssuer;
  if (principalIssuer !== undefined || iss === IN_PROCESS_ISSUER) return principalIssuer;
  const auth = (scope.auth ?? {}) as SubscriberAuth;
  if (auth.options === undefined || !isTransparentMode(auth.options)) return auth.principalIssuerOf?.(claims);
  if (iss === undefined && auth.options.providerConfig?.verifyIssuer !== false) return undefined;
  const issuer = normalizeIssuer(iss);
  return issuer === normalizeIssuer(auth.issuer) ? undefined : issuer;
}

/** The subscriber of a stored subscription with the issuer that named them, also of one stored without it. */
export function namedSubscriber(
  scope: Pick<ReauthorizeSubscriberArgs['scope'], 'auth'>,
  subscription: OwnedSubscription,
): EventSubscriber {
  const { subscriber } = subscription;
  const principalIssuer = ownerIssuerOf(scope, subscription);
  return principalIssuer === subscriber.principalIssuer ? subscriber : { ...subscriber, principalIssuer };
}

/**
 * Whether a stored subscription still says whose it is: in its tenant (see {@link mayKeepTenant}), and, for a person an
 * ID-JAG named that a version before `owner` stored, whether their token named the server's own user.
 */
export function mayKeepOwner(
  scope: Pick<ReauthorizeSubscriberArgs['scope'], 'auth'>,
  subscription: OwnedSubscription,
): boolean {
  const { owner, subscriber } = subscription;
  const auth = (scope.auth ?? {}) as SubscriberAuth;
  const isNamed =
    owner !== undefined || isWorkloadOwned(subscriber) || auth.saysWhoseUser?.(subscriber.claims) !== false;
  return isNamed && mayKeepTenant(scope, subscription);
}

/** Whether the tenant stored with an owner is still theirs: another issuer than the server's names a listed one. */
function mayKeepTenant(
  scope: Pick<ReauthorizeSubscriberArgs['scope'], 'auth'>,
  subscription: OwnedSubscription,
): boolean {
  const { tenantId } = subscription.subscriber;
  if (tenantId === undefined) return true;
  const issuer = ownerIssuerOf(scope, subscription);
  const { options } = (scope.auth ?? {}) as SubscriberAuth;
  return issuer === undefined || mayIssuerNameTenant(options, issuer, tenantId);
}

/** The auth of a stored subscriber, for a context its event's methods run on: its claims, subject and scopes, no token. */
export function subscriberAuthInfo(
  subscriber: EventSubscriber,
  scope: Pick<ReauthorizeSubscriberArgs['scope'], 'signInIssuer'> = {},
): Partial<AuthInfo> {
  const user = { ...subscriber.claims, sub: subscriber.sub, ...(subscriber.iss && { iss: subscriber.iss }) };
  const { principalIssuer } = subscriber;
  const extra = {
    user,
    ...(principalIssuer !== undefined && { principalIssuer }),
    ...(scope.signInIssuer !== undefined && { signInIssuer: scope.signInIssuer }),
  };
  return { clientId: subscriber.sub, scopes: subscriber.scopes, extra } as Partial<AuthInfo>;
}

/** Evaluate the event's `authorities` for a stored subscriber, with the subscription's arguments as input. */
async function checkAuthorities(args: ReauthorizeSubscriberArgs): Promise<EventReauthorization> {
  const engine = args.scope.authoritiesEngine;
  const contextBuilder = args.scope.authoritiesContextBuilder;
  const authorities = args.event.getAuthorities();
  if (!engine || !contextBuilder || !authorities) return { outcome: 'granted' };
  const evaluationContext = contextBuilder.build({}, args.arguments);
  const caller = evaluatedCaller(args.subscriber.sub, args.subscriber.principalIssuer);
  const ownerContext = { ...evaluationContext, user: { ...evaluationContext.user, ...args.subscriber, ...caller } };
  try {
    const result = await engine.evaluate(authorities, ownerContext);
    return result.granted ? { outcome: 'granted' } : { outcome: 'refused', reason: result.deniedBy ?? 'policy denied' };
  } catch (error) {
    return { outcome: 'failed', error };
  }
}

/** Run the event's `authorize()` for a stored subscriber, on a context created for it. */
async function checkAuthorize(args: ReauthorizeSubscriberArgs): Promise<EventReauthorization> {
  const context = args.event.create(args.authInfo ?? subscriberAuthInfo(args.subscriber, args.scope));
  if (!context.authorize) return { outcome: 'granted' };
  try {
    await context.authorize(args.arguments, args.subscriber);
    return { outcome: 'granted' };
  } catch (error) {
    if (!isAuthorizeRefusal(error)) return { outcome: 'failed', error };
    return { outcome: 'refused', reason: (error as Error).message };
  }
}

/**
 * Refuse (`entry_disabled`) a WAG principal whose entry is disabled, pending or removed. Any other subscriber is granted
 * with no registry read; a registry that cannot be read fails the check.
 */
export async function reauthorizeWorkloadOwner(
  scope: ReauthorizeSubscriberArgs['scope'],
  subscriber: EventSubscriber,
): Promise<EventReauthorization> {
  if (!isWorkloadOwned(subscriber)) return { outcome: 'granted' };
  try {
    const live = await isWorkloadOwnerLive(scope.auth, subscriber);
    return live ? { outcome: 'granted' } : { outcome: 'refused', reason: WORKLOAD_ENTRY_DISABLED };
  } catch (error) {
    return { outcome: 'failed', error };
  }
}

/**
 * Check a subscriber of an event again: its WAG entry, its `authorities`, then its `authorize()`; the first that is not
 * granted answers.
 */
export async function reauthorizeSubscriber(args: ReauthorizeSubscriberArgs): Promise<EventReauthorization> {
  const byWorkload = await reauthorizeWorkloadOwner(args.scope, args.subscriber);
  if (byWorkload.outcome !== 'granted') return byWorkload;
  const byAuthorities = await checkAuthorities(args);
  if (byAuthorities.outcome !== 'granted') return byAuthorities;
  return checkAuthorize(args);
}

/** Whether an event has anything to check a subscriber against again. */
export function hasReauthorization(
  scope: ReauthorizeSubscriberArgs['scope'],
  event: EventEntry,
  hasAuthorize: boolean,
) {
  return hasAuthorize || Boolean(scope.authoritiesEngine && scope.authoritiesContextBuilder && event.getAuthorities());
}
