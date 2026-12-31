import {
  evaluatedCaller,
  isOrchestratedMode,
  isReservedPersonSubject,
  mayIssuerNameTenant,
  type AuthOptions,
  type IdJagGrantEntry,
} from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';
import { isFrontMcpError } from '@frontmcp/utils';

import { type LocalPrimaryAuth } from '../auth/instances/instance.local-primary-auth';
import { type EventEntry, type EventSubscriber, type ScopeEntry } from '../common';
import {
  assertedTokenCheck,
  isWorkloadOwned,
  isWorkloadOwnerLive,
  WORKLOAD_ENTRY_DISABLED,
} from '../common/utils/workload-owner.utils';
import { ISSUERLESS_PREFIX } from '../elicitation/questions/question-subject';
import { EventOwnerUnknownError, isCalledToolError, isPublicError } from '../errors';
import {
  ownerIssuerOf,
  ownerRequestOf,
  storedOwnerOf,
  type EventOwnerRequest,
  type OwnedSubscription,
} from './event-owner';
import { type EventSubscriptionRecord } from './subscription/event-subscription.store';

/**
 * What checking a subscriber again found: still allowed, refused, or not known because the check could not be made;
 * `isSlow` when the next one may take seconds too.
 */
export type EventReauthorization =
  | { outcome: 'granted' }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'failed'; error: unknown; isSlow?: true };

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
  /** The auth the event's context and its rule are given. @default the one {@link subscriberAuthInfo} rebuilds */
  authInfo?: Partial<AuthInfo>;
  /** Whether the check runs without the subscriber's own credentials, so an error that asks for some answers nothing. */
  withoutCredentials?: boolean;
}

/**
 * Whether what an event's `authorize()` threw refuses the subscriber: a public error (an `EventForbiddenError`, any
 * `PublicMcpError`) is the event's answer, as the subscribe flow passes it on. Anything else (an upstream error, a
 * timeout) means the check could not be made.
 */
export function isAuthorizeRefusal(error: unknown): boolean {
  return isPublicError(error);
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
 * ID-JAG named that a version before `owner` stored, whether their token named the server's own user. An owner whose
 * token has no `iss` has the key that says so: one stored under the key of a user no issuer names is subscribed again.
 * A person an ID-JAG named keeps theirs while the identity provider that named them has an entry. That is asked first,
 * since the entry also says which tenants the provider names. A client's or a workload's that does not name what
 * admitted it, as a version before 2.0 stored one, has ended.
 * @throws when the host could not say whether it still has an entry
 */
export async function mayKeepOwner(
  scope: Pick<ReauthorizeSubscriberArgs['scope'], 'auth'>,
  subscription: OwnedSubscription,
): Promise<boolean> {
  const { owner, subscriber, principalKey } = subscription;
  if (isOfUnnamedMachine(scope, subscription)) return false;
  const auth = (scope.auth ?? {}) as Partial<Pick<LocalPrimaryAuth, 'saysWhoseUser' | 'checkAssertedOwner'>>;
  const { mayStay = true, entry } = (await auth.checkAssertedOwner?.(subscriber)) ?? {};
  const isNamed =
    owner !== undefined || isWorkloadOwned(subscriber) || auth.saysWhoseUser?.(subscriber.claims) !== false;
  const hasOwnKey = principalKey?.startsWith(ISSUERLESS_PREFIX) || ownerIssuerOf(scope, subscription) !== '';
  return mayStay && isNamed && hasOwnKey && mayKeepTenant(scope, subscription, entry);
}

/** Whether the owner is a client or a workload by the subject of its token, whichever subject the rules see. */
function isOfUnnamedMachine(
  scope: Pick<ReauthorizeSubscriberArgs['scope'], 'auth'>,
  subscription: OwnedSubscription,
): boolean {
  const { workload, client, claims } = subscription.subscriber;
  const { options } = (scope.auth ?? {}) as { options?: AuthOptions };
  if (workload || client || !options || !isOrchestratedMode(options)) return false;
  const subject = storedOwnerOf(scope, subscription)?.sub ?? claims['sub'];
  return typeof subject === 'string' && isReservedPersonSubject(subject);
}

/**
 * Whether every tenant stored with an owner is still theirs: another issuer than the server's names listed ones, and
 * for a person an ID-JAG named those of the `entry` their issuer has.
 */
function mayKeepTenant(
  scope: Pick<ReauthorizeSubscriberArgs['scope'], 'auth'>,
  subscription: OwnedSubscription,
  entry: IdJagGrantEntry | undefined,
): boolean {
  const issuer = ownerIssuerOf(scope, subscription);
  if (issuer === undefined) return true;
  const auth = (scope.auth ?? {}) as { options?: AuthOptions } & Partial<Pick<LocalPrimaryAuth, 'tenantOptionsWith'>>;
  const options = auth.tenantOptionsWith?.(entry) ?? auth.options;
  const tenants = [subscription.subscriber.tenantId, storedOwnerOf(scope, subscription)?.tenant];
  return tenants.every((tenant) => tenant === undefined || mayIssuerNameTenant(options, issuer, tenant));
}

/** The codes of the public errors that say a request brought no credentials a tool or a remote server accepts. */
const CREDENTIALS_ERROR_CODES: ReadonlySet<string> = new Set([
  'REMOTE_AUTH_ERROR',
  'AUTHORIZATION_REQUIRED',
  'TOOL_CREDENTIALS_REQUIRED',
]);

/** Whether an error asks for credentials, also as what a tool called with `this.callTool()` failed with. */
function asksForCredentials(error: unknown): boolean {
  if (isCalledToolError(error)) return asksForCredentials(error.cause);
  return isFrontMcpError(error) && CREDENTIALS_ERROR_CODES.has(error.code);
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
  try {
    const authInfo = args.authInfo ?? subscriberAuthInfo(args.subscriber, args.scope);
    const evaluationContext = contextBuilder.build(authInfo as never, args.arguments);
    const caller = evaluatedCaller(args.subscriber.sub, args.subscriber.principalIssuer);
    const ownerContext = { ...evaluationContext, user: { ...evaluationContext.user, ...args.subscriber, ...caller } };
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
    const isUnanswered = args.withoutCredentials === true && asksForCredentials(error);
    if (isUnanswered || !isAuthorizeRefusal(error)) return { outcome: 'failed', error };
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
 * What an open stream asks before it sends more: whether the assertion grant entry its caller's token was issued under is
 * still live. Undefined for a caller whose token names none. A person's stored subscription outlives a changed entry
 * ({@link mayKeepOwner}); a stream ends with the token it was opened with. While the host cannot say, the check fails,
 * and may take seconds to: a publish waits for the first one only.
 */
export function streamOwnerCheck(
  scope: ReauthorizeSubscriberArgs['scope'],
  subscriber: EventSubscriber,
  authInfo: Partial<AuthInfo>,
): (() => Promise<EventReauthorization>) | undefined {
  if (isWorkloadOwned(subscriber)) return () => reauthorizeWorkloadOwner(scope, subscriber);
  const stateOf = assertedTokenCheck(scope.auth, { ...authInfo });
  if (!stateOf) return undefined;
  return async () => {
    const state = await stateOf();
    if (state === 'live') return { outcome: 'granted' };
    if (state === 'ended') return { outcome: 'refused', reason: WORKLOAD_ENTRY_DISABLED };
    return { outcome: 'failed', error: 'the identity provider entry of its token could not be checked', isSlow: true };
  };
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

export interface ReauthorizeOwnerArgs {
  scope: ScopeEntry;
  record: Pick<EventSubscriptionRecord, 'id' | 'principalKey' | 'subscriber' | 'owner' | 'arguments'>;
  /** The event whose `authorities` and `authorize()` are checked too; without it only a WAG owner's entry is. */
  event: EventEntry | undefined;
}

/**
 * Check the owner of a stored subscription again, in a request of theirs. The check fails for an owner the record does
 * not name exactly; an owner with nothing to check is granted without a request.
 */
export async function reauthorizeOwner(
  { scope, record, event }: ReauthorizeOwnerArgs,
  requestOf: () => EventOwnerRequest | undefined = () => ownerRequestOf(scope, record),
): Promise<EventReauthorization> {
  const subscriber = namedSubscriber(scope, record);
  if (!event && !isWorkloadOwned(subscriber)) return { outcome: 'granted' };
  const owner = requestOf();
  if (!owner) return { outcome: 'failed', error: new EventOwnerUnknownError(record.id) };
  const { request, authInfo } = owner;
  return request.run(() =>
    event
      ? reauthorizeSubscriber({
          scope,
          event,
          subscriber,
          arguments: record.arguments,
          authInfo,
          withoutCredentials: true,
        })
      : reauthorizeWorkloadOwner(scope, subscriber),
  );
}

/** Whether an event has anything to check a subscriber against again. */
export function hasReauthorization(
  scope: ReauthorizeSubscriberArgs['scope'],
  event: EventEntry,
  hasAuthorize: boolean,
) {
  return hasAuthorize || Boolean(scope.authoritiesEngine && scope.authoritiesContextBuilder && event.getAuthorities());
}
