import { internalZ as z } from '@frontmcp/lazy-zod';
import { SubscribeEventRequestSchema, SubscribeEventResultSchema, type AuthInfo } from '@frontmcp/protocol';
import { isStandardWebhookSecret, randomUUID, validateOutboundUrl, type OutboundUrlProblem } from '@frontmcp/utils';

import { EventEntry, Flow, FlowBase, FlowHooksOf, type FlowPlan, type FlowRunOptions } from '../../common';
import {
  EventCallbackEndpointError,
  EventForbiddenError,
  EventProtocolError,
  EventResourceExhaustedError,
  EventSubscribeConflictError,
  InvalidInputError,
  isPublicError,
  type EventErrorCodes,
} from '../../errors';
import { callerPlatformOf, EVENT_DIALECTS, resolveEventDialect } from '../event-dialect';
import {
  assertEventAuthorities,
  assertEventAvailable,
  assertWebhookOffered,
  namedEventOf,
  webhookOwnerOf,
} from '../event-gates';
import { ownerIdentityOf } from '../event-owner';
import { type EventSubscriberIdentity } from '../event-subscriber';
import type EventRegistry from '../event.registry';
import { assertSubscriptionSize, callerBytesOf } from '../subscription/event-subscription-size';
import { accessRevokedError, terminateEventSubscription } from '../subscription/event-subscription-termination';
import {
  isAbandonedSetup,
  type EventSubscriptionRecord,
  type EventSubscriptionStatus,
} from '../subscription/event-subscription.store';
import { deliveryStatusOf, type EventSubscriptions } from '../subscription/event-subscriptions';

const inputSchema = z.object({
  request: SubscribeEventRequestSchema,
  ctx: z.unknown(),
});

const outputSchema = SubscribeEventResultSchema;

const stateSchema = z.object({
  authInfo: z.any() as z.ZodType<Partial<AuthInfo>>,
  dialect: z.enum(['sep-3415', 'sketch']),
  event: z.instanceof(EventEntry),
  owner: z.any() as z.ZodType<EventSubscriberIdentity>,
  arguments: z.record(z.string(), z.unknown()),
  subscriptionId: z.string(),
  argumentsKey: z.string(),
  existing: z.any() as z.ZodType<EventSubscriptionRecord | undefined>,
  /** A subscription whose setup stopped before `onSubscribe` returned: this request creates it anew over it. */
  abandoned: z.any() as z.ZodType<EventSubscriptionRecord | undefined>,
  /** What an earlier version stored for this request under another id: this one takes its place. */
  superseded: z.any() as z.ZodType<EventSubscriptionRecord | undefined>,
  verifiedAt: z.number(),
  expiresAt: z.number().nullable(),
  record: z.any() as z.ZodType<EventSubscriptionRecord>,
  /** Whether a replay skipped events: the cursor of the request was cut, or a gap was found since the last refresh. */
  truncated: z.boolean().optional(),
  /** Whether the answer is the subscription a concurrent `events/subscribe` stored for this same request. */
  adopted: z.boolean().optional(),
});

const plan = {
  pre: [
    'parseInput',
    'resolveDialect',
    'findEvent',
    'checkAvailability',
    'requireWebhookMode',
    'requireSubscriber',
    'checkEntryAuthorities',
    'validateArguments',
    'authorize',
    'validateDelivery',
  ],
  execute: [
    'findSubscription',
    'enforceLimits',
    'verifyCallback',
    'grantTtl',
    'upsertSubscription',
    'notifySubscribed',
    'startReplay',
    'removeSuperseded',
  ],
  post: ['buildResult'],
  finalize: ['finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'events:subscribe': FlowRunOptions<
      EventSubscribeFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'events:subscribe' as const;
const { Stage } = FlowHooksOf<'events:subscribe'>(name);

const URL_PROBLEMS: Record<OutboundUrlProblem, string> = {
  malformed: 'it is not a URL',
  scheme: 'it must use https',
  credentials: 'it must not carry a user name or a password',
  host: 'its host is local, private or a metadata service',
};

/** The status a refresh keeps: the last delivery and the last failure, without the count that suspended it. */
function reactivatedStatus(status: EventSubscriptionStatus = {}): EventSubscriptionStatus {
  const { failures: _failures, suspendedSince: _suspendedSince, ...kept } = status;
  return kept;
}

/** Whether a stored subscription holds what a request asked for: its secret, dialect, lifetime and replay start. */
function holdsAsked(stored: EventSubscriptionRecord, asked: EventSubscriptionRecord): boolean {
  const [held, wanted] = [stored.requested, asked.requested];
  return (
    stored.delivery.secret === asked.delivery.secret &&
    stored.dialect === asked.dialect &&
    held?.cursor === wanted?.cursor &&
    held?.maxAgeMs === wanted?.maxAgeMs &&
    held?.ttlMs === wanted?.ttlMs
  );
}

/** `events/subscribe`: create or refresh the caller's webhook subscription to one event. */
@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'authorized',
})
export default class EventSubscribeFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('EventSubscribeFlow');

  /** The event registry of a scope that serves webhook subscriptions. */
  private get events(): EventRegistry {
    return this.scope.events as EventRegistry;
  }

  /** The subscriptions of the scope; the flow is registered only when it has them. */
  private get subscriptions(): EventSubscriptions {
    return this.events.subscriptions as EventSubscriptions;
  }

  /** The JSON-RPC codes of the caller's dialect. */
  private get codes(): EventErrorCodes {
    return EVENT_DIALECTS[this.state.required.dialect].errorCodes;
  }

  /** Refuse a request too long to keep, and read the caller's auth from the request context. */
  @Stage('parseInput')
  async parseInput() {
    assertSubscriptionSize(this.input.request.params, this.events.config.subscriptions);
    const authInfo = (this.input.ctx as { authInfo?: Partial<AuthInfo> } | undefined)?.authInfo ?? {};
    this.state.set('authInfo', authInfo);
  }

  /** Pick the dialect every error and the stored subscription are answered in. */
  @Stage('resolveDialect')
  async resolveDialect() {
    const platform = callerPlatformOf(this.scope, this.state.required.authInfo, this.tryGetContext()?.platformType);
    this.state.set('dialect', resolveEventDialect(this.events.config.compat, platform));
  }

  /** Find the event the request names. */
  @Stage('findEvent')
  async findEvent() {
    this.state.set('event', namedEventOf(this.events, this.input.request.params.name, this.codes));
  }

  /** An event `availableWhen.surface` keeps from the caller's surface is answered as an unknown one. */
  @Stage('checkAvailability')
  async checkAvailability() {
    assertEventAvailable(this.state.required.event, this.input.ctx, this.codes);
  }

  /** Refuse a delivery mode other than webhook, and an event that is not offered by webhook. */
  @Stage('requireWebhookMode')
  async requireWebhookMode() {
    const requestedMode = this.input.request.params.delivery.mode ?? 'webhook';
    assertWebhookOffered(this.events, this.state.required.event, requestedMode, this.codes);
  }

  /** A webhook subscription has an owner: an anonymous caller cannot create one. */
  @Stage('requireSubscriber')
  async requireSubscriber() {
    const { authInfo, event } = this.state.required;
    this.state.set('owner', webhookOwnerOf(this.scope, authInfo, event.name, this.codes));
  }

  /** Evaluate the event's `authorities` with the subscription arguments as input. */
  @Stage('checkEntryAuthorities')
  async checkEntryAuthorities() {
    const { event, authInfo } = this.state.required;
    await assertEventAuthorities(this.scope, event, authInfo, this.input.request.params.arguments ?? {}, this.codes);
  }

  /** Parse the arguments with the event's input schema. */
  @Stage('validateArguments')
  async validateArguments() {
    try {
      this.state.set('arguments', this.state.required.event.parseArguments(this.input.request.params.arguments ?? {}));
    } catch (error) {
      throw new InvalidInputError(
        'Invalid subscription arguments',
        error instanceof z.ZodError ? error.issues : undefined,
      );
    }
  }

  /** Run the event's own `authorize()`: whatever it throws refuses the subscription. */
  @Stage('authorize')
  async authorize() {
    const { event, authInfo, owner } = this.state.required;
    try {
      await event.create(authInfo).authorize?.(this.state.required.arguments, owner.subscriber);
    } catch (error) {
      if (error instanceof EventProtocolError) throw error;
      const reason = isPublicError(error) ? error.getPublicMessage() : 'the event refused it';
      throw new EventForbiddenError(this.codes, event.name, reason);
    }
  }

  /** Refuse a callback URL the server must not call and a secret that is not a Standard Webhooks one. */
  @Stage('validateDelivery')
  async validateDelivery() {
    const { url, secret } = this.input.request.params.delivery;
    const allowLocal = this.events.config.webhook.unsafeAllowLocalCallbacks;
    const urlCheck = validateOutboundUrl(url, { allowLocal });
    if (!urlCheck.ok) throw new InvalidInputError(`Invalid delivery.url: ${URL_PROBLEMS[urlCheck.problem]}`);
    if (!isStandardWebhookSecret(secret)) {
      throw new InvalidInputError(
        'Invalid delivery.secret: expected "whsec_" followed by base64 that decodes to 24 to 64 bytes',
      );
    }
  }

  /** Derive the subscription's id and load the one stored under it, ending it first when its lifetime is over. */
  @Stage('findSubscription')
  async findSubscription() {
    const { event } = this.state.required;
    const { principalKey } = this.state.required.owner;
    const { delivery, arguments: sentArguments = {} } = this.input.request.params;
    const { url } = delivery;
    const identity = this.subscriptions.identityOf(principalKey, url, event.name, sentArguments);
    this.subscriptions.sweepIfDue();

    const stored = await this.ownedOrEnded(await this.subscriptions.store.get(identity.id));
    const key = { id: identity.id, principalKey, url, eventName: event.name };
    const superseded = await this.ownedOrEnded(
      await this.subscriptions.storedUnderParsedArguments(key, this.state.required.arguments),
    );
    const { setupLeaseMs } = this.subscriptions.settings;
    const abandoned = stored && isAbandonedSetup(stored, Date.now(), setupLeaseMs) ? stored : undefined;
    // A refresh waits until onSubscribe of the one it read has returned, or its lease ran out
    if (stored?.ready === false && !abandoned) throw new EventSubscribeConflictError(event.name);
    if (!stored) await this.subscriptions.expire(identity.id);
    const existing = abandoned ? undefined : stored;
    const { id: subscriptionId, argumentsKey } = identity;
    this.state.set({ subscriptionId, argumentsKey, existing, abandoned, superseded });
  }

  /** A stored subscription, unless it was stored before owner keys had the tenant (`auth.tenant`): that one is ended. */
  private async ownedOrEnded(
    stored: EventSubscriptionRecord | undefined,
  ): Promise<EventSubscriptionRecord | undefined> {
    if (!stored || !(await this.subscriptions.isStoredWithoutTenant(stored))) return stored;
    const { outbox, metrics } = this.events;
    await terminateEventSubscription({
      subscriptions: this.subscriptions,
      outbox,
      metrics,
      logger: this.logger,
      subscription: stored,
      error: accessRevokedError(stored.dialect),
    });
    return undefined;
  }

  /** A new subscription counts against the caller's limit; a refresh does not. */
  @Stage('enforceLimits')
  async enforceLimits() {
    if (this.state.existing) return;
    const { maxPerPrincipal } = this.subscriptions.settings;
    const counted = await this.subscriptions.store.countByPrincipal(this.state.required.owner.principalKey);
    // Those this one replaces are the caller's own
    const { abandoned, superseded } = this.state;
    const held = counted - [abandoned, superseded].filter(Boolean).length;
    if (held >= maxPerPrincipal) throw new EventResourceExhaustedError(this.codes, 'subscriptions', maxPerPrincipal);
  }

  /** Prove the callback accepts deliveries before the subscription is stored. */
  @Stage('verifyCallback')
  async verifyCallback() {
    const { url, secret } = this.input.request.params.delivery;
    const { owner, subscriptionId } = this.state.required;
    const verification = await this.subscriptions.verifier.verify({
      principalKey: owner.principalKey,
      url,
      secret,
      subscriptionId,
      verifiedAt: this.state.existing?.verifiedAt,
    });
    if (verification.outcome === 'limited') {
      throw new EventResourceExhaustedError(this.codes, 'verifications', verification.max);
    }
    if (verification.outcome === 'failed') {
      this.logger.verbose(`verifyCallback: subscription ${subscriptionId} refused (${verification.reason})`);
      throw new EventCallbackEndpointError(this.codes, verification.reason);
    }
    this.state.set('verifiedAt', verification.verifiedAt);
  }

  /** Decide when the subscription ends. */
  @Stage('grantTtl')
  async grantTtl() {
    const requestedTtlMs = this.input.request.params.ttlMs;
    this.state.set('expiresAt', this.subscriptions.grantExpiry(this.state.required.event, requestedTtlMs, Date.now()));
  }

  /** Store the subscription; a refresh replaces the secret, the owner snapshot and the lifetime, and reactivates it. */
  @Stage('upsertSubscription')
  async upsertSubscription() {
    const {
      delivery: { url, secret },
      cursor = null,
      maxAgeMs,
      ttlMs,
    } = this.input.request.params;
    const { authInfo, owner, event, dialect, subscriptionId, argumentsKey, verifiedAt } = this.state.required;
    // A grant without expiry is null, which the required view would refuse
    const expiresAt = this.state.get('expiresAt') ?? null;
    const existing = this.state.existing;
    const replay = existing ? await this.currentReplayOf(subscriptionId) : undefined;
    const now = Date.now();
    const record: EventSubscriptionRecord = {
      id: subscriptionId,
      principalKey: owner.principalKey,
      subscriber: owner.subscriber,
      owner: ownerIdentityOf(authInfo, owner.subscriber, this.scope),
      eventName: event.name,
      arguments: this.state.required.arguments,
      argumentsKey,
      keyedAsSent: true,
      delivery: this.subscriptions.rotatedDelivery(existing?.delivery, url, secret, now),
      dialect,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      revision: randomUUID(),
      expiresAt,
      verifiedAt,
      lastAuthorizedAt: now,
      active: true,
      status: reactivatedStatus(existing?.status),
      ...(replay && { replay }),
      requested: { cursor, maxAgeMs, ttlMs },
      ...(!existing && { ready: false }),
      ...(this.subscriptions.keysByTenant && { tenantKeyed: true }),
    };
    this.state.set('record', record);
    // Written only over what findSubscription read; only an explicit false is a write another subscribe won
    const { maxPerPrincipal, maxBytesPerPrincipal } = this.subscriptions.settings;
    const expected = existing ?? this.state.abandoned ?? null;
    // Counted again where it is stored: others may have been stored since `enforceLimits`
    const mostHeld = existing ? undefined : maxPerPrincipal;
    const grows = !existing || callerBytesOf(record) > callerBytesOf(existing);
    const mostBytes = grows ? maxBytesPerPrincipal : undefined;
    const { store } = this.subscriptions;
    const written = await store.upsert(record, expected, mostHeld, this.state.superseded, mostBytes);
    if (written === 'full') throw new EventResourceExhaustedError(this.codes, 'subscriptions', maxPerPrincipal);
    if (written === 'too-large') {
      throw new EventResourceExhaustedError(this.codes, 'subscriptionBytes', maxBytesPerPrincipal);
    }
    if (written === false) await this.adoptStored(!existing);
    const { createdAt } = this.state.required.record;
    this.events.outbox?.noteRefresh({ subscriptionId, subscriptionCreatedAt: createdAt });
  }

  /** Call `onSubscribe` for a new subscription only, then mark it ready; when it throws, this one is taken back. */
  @Stage('notifySubscribed')
  async notifySubscribed() {
    if (this.state.existing || this.state.adopted) return;
    const { event, record, authInfo } = this.state.required;
    try {
      await this.subscriptions.notifySubscribed(event, record, authInfo);
    } catch (error) {
      await this.subscriptions.store.delete(record.id, record);
      throw error;
    }
    // Nothing is written when a takeover past the setup lease replaced this revision meanwhile
    await this.subscriptions.store.update(record.id, { ready: true }, record);
    this.logger.verbose(`notifySubscribed: subscription ${record.id} created for event "${event.name}"`);
  }

  /**
   * For an event with `check()`: read its upstream from the request's cursor, or report where a refresh stands. When the
   * first read of a new subscription fails, the subscription ends again.
   */
  @Stage('startReplay')
  async startReplay() {
    const { replays } = this.events;
    const { event, record } = this.state.required;
    if (this.state.adopted || !replays?.isReplayable(event)) return;
    const { maxAgeMs } = this.input.request.params;
    // Without a cursor, the replay of the subscription this one takes the place of goes on
    const cursor = this.input.request.params.cursor ?? this.state.superseded?.replay?.watermark ?? null;
    const step = record.replay
      ? await replays.refresh(record, record.replay)
      : await replays.begin(event, record, cursor, maxAgeMs).catch((error) => this.takeBack(error));
    this.state.set({ record: { ...record, replay: step.replay }, truncated: step.truncated });
    if ('replaced' in step && step.replaced) await this.adoptStored(true);
  }

  /** End the subscription this request made, and fail with `cause`: a refused request leaves nothing behind. */
  private async takeBack(cause: unknown): Promise<never> {
    const { record, authInfo } = this.state.required;
    if (!this.state.existing) {
      await this.subscriptions.unsubscribe(record.id, authInfo, record).catch((error: unknown) => {
        this.logger.warn(`takeBack: subscription ${record.id} of a refused request is still stored`, error);
      });
    }
    throw cause;
  }

  /** Remove the subscription this one takes the place of, now that this one stands: a refused request leaves it as it was. */
  @Stage('removeSuperseded')
  async removeSuperseded() {
    const { superseded } = this.state;
    if (superseded) await this.subscriptions.unsubscribe(superseded.id, this.state.required.authInfo, superseded);
  }

  /** Answer with what a concurrent subscribe stored once it is set up and holds what this one asked, else a conflict. */
  private async adoptStored(firstRead: boolean): Promise<void> {
    const { event, record } = this.state.required;
    const stored = await this.subscriptions.store.get(record.id);
    const positioned = stored?.replay !== undefined || !this.events.replays?.isReplayable(event);
    if (!stored || stored.ready === false || !positioned || !holdsAsked(stored, record)) {
      throw new EventSubscribeConflictError(event.name);
    }
    this.logger.verbose(`adoptStored: subscription ${record.id} was stored by a concurrent events/subscribe`);
    // Only a first read answers the gap the stored first read found
    const truncated = firstRead && stored.replay?.firstReadTruncated === true;
    this.state.set({ record: stored, adopted: true, truncated });
  }

  /** Where the loop stands for a stored subscription now: it may have moved on while the callback was verified. */
  private async currentReplayOf(subscriptionId: string): Promise<EventSubscriptionRecord['replay']> {
    const stored = await this.subscriptions.store.get(subscriptionId);
    return stored?.replay;
  }

  /** Answer with the id, the granted lifetime and, on a refresh, the delivery status. */
  @Stage('buildResult')
  async buildResult() {
    const { record } = this.state.required;
    const { existing } = this.state;
    // The refresh that ends a suspension tells of it
    const reported = existing?.active === false ? existing : record;
    this.respond({
      id: record.id,
      refreshBefore: record.expiresAt === null ? null : new Date(record.expiresAt).toISOString(),
      cursor: record.replay?.watermark ?? null,
      truncated: this.state.truncated ?? false,
      ...(existing && { deliveryStatus: deliveryStatusOf(reported) }),
    });
  }

  /** Runs after a success or a failure, so hooks that must see both attach here. */
  @Stage('finalize')
  async finalize() {
    this.logger.verbose('finalize');
  }
}
