import { internalZ as z } from '@frontmcp/lazy-zod';
import { EventOccurrenceSchema, type EventOccurrence } from '@frontmcp/protocol';
import { runEach } from '@frontmcp/utils';

import { CHANNEL_NOTIFICATION_METHOD } from '../../channel/channel.utils';
import {
  EventEntry,
  Flow,
  FlowBase,
  FlowHooksOf,
  type EventContext,
  type FlowPlan,
  type FlowRunOptions,
} from '../../common';
import { EVENT_PRIORITIES } from '../../common/metadata/event.metadata';
import { isInAudience } from '../../common/utils/audience.utils';
import { isWorkloadOwned } from '../../common/utils/workload-owner.utils';
import { keepRequestAlive } from '../../context/frontmcp-context-storage';
import { ownRequest } from '../../context/request-owner';
import { EventNotRegisteredError, EventOwnerUnknownError } from '../../errors';
import {
  callerAuthInfoOf,
  isSameCaller,
  MAX_CALLER_RECHECKS,
  type RegisteredServer,
} from '../../notification/notification.service';
import { eventWebhookIdOf } from '../delivery/event-webhook-id';
import { channelSessionReader, eventChannelMessage, type EventChannelMessage } from '../event-channel';
import { EVENT_DIALECTS } from '../event-dialect';
import { ownerRequestOf, type EventOwnerRequest } from '../event-owner';
import { hasReauthorization, namedSubscriber, reauthorizeOwner, reauthorizeSubscriber } from '../event-reauthorization';
import type EventRegistry from '../event.registry';
import { type BufferedEvent } from '../poll/event-buffer';
import {
  accessRevokedError,
  refusedAccessError,
  terminateEventSubscription,
  type EventTerminationError,
} from '../subscription/event-subscription-termination';
import { type EventSubscriptionRecord } from '../subscription/event-subscription.store';

/** The largest body of one delivery, in bytes. A larger event is not delivered to that subscription. */
export const EVENT_DELIVERY_MAX_BYTES = 262_144;

/** One subscription a published event goes to, with the event as that subscription receives it. */
export interface EventDeliveryPlan {
  subscription: EventSubscriptionRecord;
  occurrence: EventOccurrence;
  /** The serialized occurrence, set once it is known to fit. */
  body?: string;
}

export { isInAudience } from '../../common/utils/audience.utils';

/** What one publish does for one subscription: the request of its owner, and the event object made for them. */
interface OwnerWork extends EventOwnerRequest {
  /** Made when `match()` or `transform()` first needs it. */
  context?: EventContext;
}

const audienceValueSchema = z.union([z.string(), z.array(z.string())]);

const inputSchema = z.object({
  occurrence: EventOccurrenceSchema,
  /** The server made the event's id: no other publish has it. */
  hasNewEventId: z.boolean().optional(),
  subscriptionId: z.string().optional(),
  audience: z
    .object({
      sub: audienceValueSchema.optional(),
      tenantId: audienceValueSchema.optional(),
      roles: z.object({ any: z.array(z.string()).optional(), all: z.array(z.string()).optional() }).optional(),
    })
    .optional(),
  priority: z.enum(EVENT_PRIORITIES).optional(),
});

const outputSchema = z.object({
  eventId: z.string(),
  matched: z.number().int().nonnegative(),
});

const stateSchema = z.object({
  event: z.instanceof(EventEntry),
  context: z.any() as z.ZodType<EventContext>,
  subscriptions: z.array(z.any() as z.ZodType<EventSubscriptionRecord>),
  deliveries: z.array(z.any() as z.ZodType<EventDeliveryPlan>),
  buffered: z.any() as z.ZodType<BufferedEvent | undefined>,
});

const plan = {
  pre: ['validate', 'bufferOccurrence', 'pushToStreams'],
  execute: [
    'loadSubscriptions',
    'dropInactive',
    'filterByAudience',
    'reauthorize',
    'match',
    'transform',
    'enforceBodyLimit',
    'enqueue',
    'bridgeToBus',
    'notifyChannelSessions',
  ],
  post: ['buildResult'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'events:publish': FlowRunOptions<
      EventPublishFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'events:publish' as const;
const { Stage } = FlowHooksOf<'events:publish'>(name);
const encoder = new TextEncoder();

/** `events:publish`: queue one delivery of a published event for each subscription that should receive it. */
@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
})
export default class EventPublishFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('EventPublishFlow');
  /** The work for each subscription, by its id; undefined for an owner the stored record does not name exactly. */
  private readonly ownerWork = new Map<string, OwnerWork | undefined>();

  /** The event registry of the scope: the flow is registered with it. */
  private get events(): EventRegistry {
    return this.scope.events as EventRegistry;
  }

  /** Find the event, and a context for no one that says which methods it has. */
  @Stage('validate')
  async validate() {
    const eventName = this.input.occurrence.name;
    const event = this.events.findByName(eventName);
    if (!event) throw new EventNotRegisteredError(eventName);
    this.events.metrics?.count('published', eventName);
    this.state.set({ event, context: event.create({}), deliveries: [] });
  }

  /** Keep the occurrence for `events/poll` and `events/stream`, before any filter; an event neither offers is not kept. */
  @Stage('bufferOccurrence')
  async bufferOccurrence() {
    const { occurrence, audience, subscriptionId } = this.input;
    const modes = this.events.deliveryModesOf(this.state.required.event);
    if (!modes.includes('poll') && !modes.includes('push')) return;
    this.state.set('buffered', this.events.buffer?.append(occurrence, audience, subscriptionId));
  }

  /** Push the occurrence on the open `events/stream` requests of its event: each stream filters for its reader. */
  @Stage('pushToStreams')
  async pushToStreams() {
    const { buffered } = this.state;
    if (buffered) await this.events.streams?.publish(buffered);
  }

  /** Load the subscriptions of the event, or the one a targeted publish names. */
  @Stage('loadSubscriptions')
  async loadSubscriptions() {
    const { subscriptions, outbox } = this.events;
    if (!subscriptions || !outbox) {
      this.state.set('subscriptions', []);
      return;
    }
    subscriptions.sweepIfDue();

    const { subscriptionId, occurrence } = this.input;
    let loaded: EventSubscriptionRecord[];
    if (subscriptionId === undefined) {
      loaded = await subscriptions.store.listByEvent(occurrence.name);
    } else {
      const targeted = await subscriptions.store.get(subscriptionId);
      loaded = targeted?.eventName === occurrence.name ? [targeted] : [];
    }
    // One stored before owner keys had the tenant (`auth.tenant`) is ended, so its owner subscribes again
    const checks = await Promise.allSettled(loaded.map((record) => subscriptions.isStoredWithoutTenant(record)));
    const served: EventSubscriptionRecord[] = [];
    for (const [index, subscription] of loaded.entries()) {
      const check = checks[index];
      if (check.status === 'rejected') {
        // As for a check of `reauthorize` that could not be made: neither delivered nor ended, and made again next time
        this.logger.warn(
          `loadSubscriptions: the owner of subscription ${subscription.id} could not be checked`,
          check.reason,
        );
      } else if (check.value) {
        await this.terminate(subscription, accessRevokedError(subscription.dialect));
      } else {
        served.push({ ...subscription, subscriber: namedSubscriber(this.scope, subscription) });
      }
    }
    this.state.set('subscriptions', served);
  }

  /** Leave out suspended subscriptions, and end one without expiry that stayed suspended too long. */
  @Stage('dropInactive')
  async dropInactive() {
    const { suspendedTtlMs } = this.events.config.subscriptions;
    const now = Date.now();
    const active: EventSubscriptionRecord[] = [];
    for (const subscription of this.state.required.subscriptions) {
      if (subscription.active) {
        active.push(subscription);
        continue;
      }
      const suspendedFor = now - (subscription.status.suspendedSince ?? now);
      if (subscription.expiresAt === null && suspendedFor > suspendedTtlMs) {
        const codes = EVENT_DIALECTS[subscription.dialect].errorCodes;
        await this.terminate(subscription, {
          code: codes.callbackEndpointError,
          message: 'CallbackEndpointError',
          data: { reason: subscription.status.lastError ?? 'http_5xx' },
        });
      }
    }
    this.state.set('subscriptions', active);
  }

  /** Keep the subscriptions whose owner the publisher's `audience` names. */
  @Stage('filterByAudience')
  async filterByAudience() {
    const { audience } = this.input;
    const inAudience = this.state.required.subscriptions.filter((subscription) =>
      isInAudience(audience, subscription.subscriber),
    );
    this.state.set('subscriptions', inAudience);
  }

  /**
   * Check an owner whose last check is old against the event's `authorities`, then its `authorize()`, again, and a WAG
   * principal's entry on every delivery, each in a request of that owner. A refusal ends the subscription; a check that
   * could not be made neither delivers nor ends it, and is made again next time.
   */
  @Stage('reauthorize')
  async reauthorize() {
    const { event, context } = this.state.required;
    const checksEvent = hasReauthorization(this.scope, event, context.authorize !== undefined);
    const hasWorkloadOwner = this.state.required.subscriptions.some(({ subscriber }) => isWorkloadOwned(subscriber));
    if (!checksEvent && !hasWorkloadOwner) return;

    const { subscriptions } = this.events;
    const { reauthorizeEveryMs } = this.events.config.subscriptions;
    const now = Date.now();
    const allowed: EventSubscriptionRecord[] = [];
    for (const subscription of this.state.required.subscriptions) {
      const isDue = checksEvent && now - subscription.lastAuthorizedAt > reauthorizeEveryMs;
      const check = await reauthorizeOwner(
        { scope: this.scope, record: subscription, event: isDue ? event : undefined },
        () => this.workFor(subscription),
      );
      if (check.outcome === 'granted') {
        if (isDue) await subscriptions?.store.update(subscription.id, { lastAuthorizedAt: now });
        allowed.push(subscription);
        continue;
      }
      if (check.outcome === 'failed') {
        this.logger.warn(
          `reauthorize: the access of subscription ${subscription.id} could not be checked`,
          check.error,
        );
        continue;
      }
      await this.terminate(subscription, refusedAccessError(subscription.dialect, check.reason));
    }
    this.state.set('subscriptions', allowed);
  }

  /** Ask the event's `match()`, as each owner, which subscriptions receive the event; one that throws is left out alone. */
  @Stage('match')
  async match() {
    const { context, subscriptions } = this.state.required;
    const { occurrence } = this.input;
    const deliveries: EventDeliveryPlan[] = [];
    for (const subscription of subscriptions) {
      try {
        const { arguments: args, subscriber } = subscription;
        const matches = context.match
          ? await this.asOwner(subscription, (own) => own.match?.(occurrence, args, subscriber))
          : undefined;
        if (matches ?? true) deliveries.push({ subscription, occurrence });
      } catch (error) {
        this.logger.warn(`match: event "${occurrence.name}" failed for subscription ${subscription.id}`, error);
      }
    }
    this.state.set('deliveries', deliveries);
  }

  /** Let the event's `transform()`, as each owner, shape the event for them; one that throws is left out alone. */
  @Stage('transform')
  async transform() {
    const { context, deliveries } = this.state.required;
    if (!context.transform) return;
    const shaped: EventDeliveryPlan[] = [];
    for (const delivery of deliveries) {
      const { subscription, occurrence } = delivery;
      try {
        const { arguments: args, subscriber } = subscription;
        const transformed = await this.asOwner(subscription, (own) => own.transform?.(occurrence, args, subscriber));
        shaped.push({ subscription, occurrence: EventOccurrenceSchema.parse(transformed) });
      } catch (error) {
        this.logger.warn(`transform: event "${occurrence.name}" failed for subscription ${subscription.id}`, error);
      }
    }
    this.state.set('deliveries', shaped);
  }

  /** Serialize each delivery once, and drop one whose body is over the limit: an event is never truncated. */
  @Stage('enforceBodyLimit')
  async enforceBodyLimit() {
    const fitting: EventDeliveryPlan[] = [];
    for (const delivery of this.state.required.deliveries) {
      const body = JSON.stringify(delivery.occurrence);
      const bytes = encoder.encode(body).byteLength;
      if (bytes <= EVENT_DELIVERY_MAX_BYTES) {
        fitting.push({ ...delivery, body });
        continue;
      }
      this.events.metrics?.count('dropped', delivery.occurrence.name);
      this.logger.warn(
        `enforceBodyLimit: event "${delivery.occurrence.name}" is ${bytes} bytes for subscription ` +
          `${delivery.subscription.id}, over the ${EVENT_DELIVERY_MAX_BYTES} byte limit; it is not delivered`,
      );
    }
    this.state.set('deliveries', fitting);
  }

  /**
   * Hand one delivery per subscription to the outbox, with the `webhook-id` its dialect uses. One that cannot be queued
   * fails the publish, after the others were queued. The retries that are due come after them: the publish waits for
   * these only where the platform would end them with the request.
   */
  @Stage('enqueue')
  async enqueue() {
    const { outbox, storage } = this.events;
    const { event, deliveries } = this.state.required;
    if (!outbox || !storage) return;
    const { retryWindowMs } = this.events.config.webhook.delivery;
    const priority = this.input.priority ?? event.metadata.priority;
    const failures: unknown[] = [];
    await runEach(deliveries, async ({ subscription, occurrence, body }) => {
      const usesEventId = EVENT_DIALECTS[subscription.dialect].webhookId === 'eventId';
      // `transform()` may have given it another one
      const isNew = this.input.hasNewEventId === true && occurrence.eventId === this.input.occurrence.eventId;
      const eventId = isNew ? undefined : occurrence.eventId;
      try {
        const webhookId = usesEventId
          ? occurrence.eventId
          : await eventWebhookIdOf({ storage, subscription, eventId, retryWindowMs });
        await outbox.enqueue({
          kind: 'event',
          subscriptionId: subscription.id,
          subscriptionCreatedAt: subscription.createdAt,
          principalKey: subscription.principalKey,
          eventName: occurrence.name,
          body: body as string,
          webhookId,
          priority,
        });
      } catch (error) {
        failures.push(error);
      }
    });
    const retrying = outbox.sweepIfDue();
    if (!keepRequestAlive(retrying)) await retrying;
    if (failures.length > 0) throw failures[0];
    this.events.metrics?.count('matched', this.input.occurrence.name, deliveries.length);
  }

  /** Emit the occurrence once on the scope's event bus, under its name, for workflows and channels that listen to it. */
  @Stage('bridgeToBus')
  async bridgeToBus() {
    if (!this.events.config.bridge) return;
    const { occurrence, audience, subscriptionId } = this.input;
    const forSomeOwners = audience !== undefined || subscriptionId !== undefined;
    this.scope.channelEventBus?.emit(occurrence.name, occurrence, { forSomeOwners });
  }

  /**
   * Send an occurrence of an event with `channel` to each Claude Code session whose caller may see it. One published
   * for a subscription is for no session, and a session that fails is logged and left out alone.
   */
  @Stage('notifyChannelSessions')
  async notifyChannelSessions() {
    const { event } = this.state.required;
    const { occurrence, subscriptionId } = this.input;
    if (subscriptionId !== undefined || !this.events.sendsToChannelSessions(event)) return;

    let message: EventChannelMessage;
    try {
      message = eventChannelMessage(event, occurrence);
    } catch (error) {
      this.logger.warn(`notifyChannelSessions: the channel option of event "${occurrence.name}" failed`, error);
      return;
    }
    let notified = 0;
    for (const session of this.scope.notifications.getChannelCapableSessions()) {
      const wasSent = await this.notifyChannelSession(session, message);
      if (wasSent) notified += 1;
    }
    this.events.metrics?.count('notified', occurrence.name, notified);
    this.logger.verbose(`notifyChannelSessions: event "${occurrence.name}" was sent to ${notified} session(s)`);
  }

  /** Answer with the event's id and how many deliveries were queued. */
  @Stage('buildResult')
  async buildResult() {
    this.respond({ eventId: this.input.occurrence.eventId, matched: this.state.required.deliveries.length });
  }

  /**
   * Send a channel message to one session, when the event's own rules let the caller of its latest request see the
   * occurrence: the `audience`, then the event's `authorities` and `authorize()`, with no subscription arguments, in a
   * request of that caller. A session whose caller's credentials have expired is sent nothing.
   */
  private async notifyChannelSession(session: RegisteredServer, message: EventChannelMessage): Promise<boolean> {
    const { event, context } = this.state.required;
    const { occurrence, audience } = this.input;
    try {
      const reauthorizes = hasReauthorization(this.scope, event, context.authorize !== undefined);
      let reader = channelSessionReader(this.scope, event, session);
      for (let round = 1; ; round++) {
        if (!reader || !isInAudience(audience, reader.subscriber)) return false;
        if (!reauthorizes) break;
        const { principalKey, subscriber } = reader;
        const { caller, sessionId, platformEnv } = session;
        const asCaller = { authInfo: { ...callerAuthInfoOf(caller), sessionId }, sessionId, platformEnv };
        const access = await ownRequest(this.scope, asCaller).run(() =>
          reauthorizeSubscriber({
            scope: this.scope,
            event,
            subscriber,
            arguments: {},
            authInfo: caller,
            withoutCredentials: true,
          }),
        );
        if (access.outcome === 'failed') throw access.error;
        if (access.outcome === 'refused') return false;
        // The session may have a new token by now, of another caller or an expired one; other claims are checked in turn
        reader = channelSessionReader(this.scope, event, session);
        if (!reader || reader.principalKey !== principalKey) return false;
        if (isSameCaller(session.caller, caller)) break;
        if (round === MAX_CALLER_RECHECKS) return false;
      }
      // Another connection may have the session since the check, with a caller of its own
      if (this.scope.notifications.getRegisteredServer(session.sessionId) !== session) return false;
      const isThisSession = (registered: RegisteredServer) => registered.sessionId === session.sessionId;
      this.scope.notifications.sendCustomNotification(CHANNEL_NOTIFICATION_METHOD, message, isThisSession);
      return true;
    } catch (error) {
      const sessionLabel = session.sessionId.slice(0, 20);
      this.logger.warn(
        `notifyChannelSessions: event "${occurrence.name}" was not sent to session ${sessionLabel}...`,
        error,
      );
      return false;
    }
  }

  /** The work of this publish for a subscription: one request of its owner, whatever the event does there. */
  private workFor(subscription: EventSubscriptionRecord): OwnerWork | undefined {
    const { id } = subscription;
    if (!this.ownerWork.has(id)) this.ownerWork.set(id, ownerRequestOf(this.scope, subscription));
    return this.ownerWork.get(id);
  }

  /** Run a method of the event for a subscription: on the event object made for its owner, in their request. */
  private asOwner<R>(subscription: EventSubscriptionRecord, method: (context: EventContext) => R): R {
    const work = this.workFor(subscription);
    if (!work) throw new EventOwnerUnknownError(subscription.id);
    const { event } = this.state.required;
    return work.request.run(() => method((work.context ??= event.create(work.authInfo))));
  }

  /** End a subscription the server no longer serves; a failure is logged so the other subscriptions are still served. */
  private async terminate(subscription: EventSubscriptionRecord, error: EventTerminationError): Promise<void> {
    const { subscriptions, outbox, metrics } = this.events;
    try {
      await terminateEventSubscription({ subscriptions, outbox, metrics, logger: this.logger, subscription, error });
    } catch (failure) {
      this.logger.warn(
        `Ending subscription ${subscription.id} failed; it gets nothing now and is ended later`,
        failure,
      );
    }
  }
}
