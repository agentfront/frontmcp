import { internalZ as z } from '@frontmcp/lazy-zod';
import { EventDeliveryErrorCategorySchema, MCP_SUBSCRIPTION_ID_HEADER } from '@frontmcp/protocol';
import {
  getAsyncContextMode,
  outboundFailureCategory,
  sendOutboundRequest,
  signingKeyOf,
  webhookSignatureHeaders,
  type OutboundResult,
} from '@frontmcp/utils';

import { Flow, FlowBase, FlowHooksOf, type EventEntry, type FlowPlan, type FlowRunOptions } from '../../common';
import { isWorkloadOwned } from '../../common/utils/workload-owner.utils';
import { isLongLivedProcess } from '../../duty/lease-store';
import { outlasts } from '../../provider/provider.lifecycle';
import {
  type EventDeliveryOutcome,
  type EventDeliveryRecord,
  type EventDeliveryTarget,
} from '../delivery/event-outbox';
import { eventOutboundTargetOptions } from '../event-outbound';
import { hasReauthorization, reauthorizeOwner, type EventReauthorization } from '../event-reauthorization';
import type EventRegistry from '../event.registry';
import {
  accessRevokedError,
  refusedAccessError,
  terminateEventSubscription,
} from '../subscription/event-subscription-termination';
import {
  isRevision,
  type EventSubscriptionRecord,
  type EventSubscriptionStatus,
} from '../subscription/event-subscription.store';
import { type EventSubscriptions } from '../subscription/event-subscriptions';

const inputSchema = z.object({
  delivery: z.any() as z.ZodType<EventDeliveryRecord>,
  /** Ends the attempt when the process stops. */
  signal: (z.any() as z.ZodType<AbortSignal>).optional(),
});

const outputSchema = z.discriminatedUnion('result', [
  z.object({ result: z.literal('delivered') }),
  z.object({ result: z.literal('dropped'), reason: z.enum(['gone', 'replaced', 'refused']) }),
  z.object({
    result: z.literal('failed'),
    category: EventDeliveryErrorCategorySchema,
    failures: z.number().optional(),
  }),
  z.object({
    result: z.literal('waiting'),
    reason: z.literal('owner-unchecked').optional(),
    suspendedSince: z.number().optional(),
  }),
]);

const stateSchema = z.object({
  target: z.any() as z.ZodType<EventDeliveryTarget>,
  subscription: z.any() as z.ZodType<EventSubscriptionRecord | undefined>,
  headers: z.record(z.string(), z.string()),
  answer: z.any() as z.ZodType<OutboundResult>,
  outcome: z.any() as z.ZodType<EventDeliveryOutcome>,
});

const plan = {
  pre: ['loadSubscription', 'checkOwner', 'buildHeaders'],
  execute: ['send', 'classify'],
  post: ['buildResult'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'events:deliver': FlowRunOptions<
      EventDeliverFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'events:deliver' as const;
const { Stage } = FlowHooksOf<'events:deliver'>(name);

/** How many attempts in a row fail before a subscription is suspended until its next `events/subscribe`. */
export const SUSPEND_AFTER_FAILURES = 20;
/**
 * How long they fail before that, 15 minutes: with many events waiting, an outage of a second or two is enough for
 * `SUSPEND_AFTER_FAILURES`. It is not waited for on a serverless runtime, where each publish waits for its attempts.
 */
export const SUSPEND_AFTER_MS = 900_000;
/**
 * With more deliveries of a subscription than this waiting for a slot in one process, a few failures in a row suspend it
 * after a minute, so a callback that hangs does not fill the store.
 */
export const SUSPEND_AFTER_WAITING = 250;
const FEW_FAILURES = 5;
const FEW_FAILURES_MS = 60_000;
const GONE = 410;
const PAYLOAD_TOO_LARGE = 413;

/** `events:deliver`: one attempt of one delivery, signed and sent to the subscription's callback. */
@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
})
export default class EventDeliverFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('EventDeliverFlow');

  /** The event registry of a scope that delivers by webhook. */
  private get events(): EventRegistry {
    return this.scope.events as EventRegistry;
  }

  /** The subscriptions of the scope; the flow is registered only when it has them. */
  private get subscriptions(): EventSubscriptions {
    return this.events.subscriptions as EventSubscriptions;
  }

  /** Where the delivery goes: its subscription, or a `terminated` envelope's target unless a newer one holds its id. */
  @Stage('loadSubscription')
  async loadSubscription() {
    const { delivery } = this.input;
    if (delivery.target) {
      // The ended subscription was removed before its envelope was queued: any stored under its id is a newer one
      if (await this.isSubscribedAgain(delivery.subscriptionId)) {
        this.logger.info(
          `loadSubscription: the terminated envelope of subscription ${delivery.subscriptionId} is dropped: ` +
            'the id was subscribed to again since it ended',
        );
        this.state.set('outcome', { result: 'dropped', reason: 'replaced' });
        return;
      }
      this.state.set('target', delivery.target);
      return;
    }
    const subscription = await this.subscriptions.store.get(delivery.subscriptionId);
    const sameLifetime =
      delivery.subscriptionCreatedAt === undefined || subscription?.createdAt === delivery.subscriptionCreatedAt;
    if (!subscription || !sameLifetime) {
      this.state.set('outcome', { result: 'dropped', reason: subscription ? 'replaced' : 'gone' });
      return;
    }
    let isEnded: boolean;
    try {
      isEnded = await this.subscriptions.isStoredWithoutTenant(subscription);
    } catch (error) {
      this.logger.warn(`loadSubscription: the owner of subscription ${subscription.id} could not be checked`, error);
      this.state.set('outcome', { result: 'waiting', reason: 'owner-unchecked' });
      return;
    }
    if (isEnded) {
      // Stored before owner keys had the tenant (`auth.tenant`): ended, and nothing more is sent to it
      const { outbox, metrics } = this.events;
      const error = accessRevokedError(subscription.dialect);
      const ending = { subscriptions: this.subscriptions, outbox, metrics, logger: this.logger, subscription, error };
      await terminateEventSubscription(ending);
      const isReplaced = await this.isSubscribedAgain(subscription.id);
      this.state.set('outcome', { result: 'dropped', reason: isReplaced ? 'replaced' : 'gone' });
      return;
    }
    if (!subscription.active) {
      this.state.set('outcome', { result: 'waiting', suspendedSince: subscription.status.suspendedSince });
      return;
    }
    this.state.set({ subscription, target: subscription.delivery });
  }

  /** Whether a subscription holds an ended one's id; a store that cannot be read counts as none. */
  private async isSubscribedAgain(subscriptionId: string): Promise<boolean> {
    try {
      return (await this.subscriptions.store.get(subscriptionId)) !== undefined;
    } catch (error) {
      this.logger.warn(
        `loadSubscription: subscription ${subscriptionId} could not be read, and counts as not subscribed to again`,
        error,
      );
      return false;
    }
  }

  /**
   * Check a WAG principal's entry before each attempt, and any owner against the event's `authorities` and `authorize()`
   * before a retry or once these are due again: time has passed since the publish that queued the delivery. A refusal
   * ends the subscription and drops the delivery; a check that cannot be made sends nothing and keeps the delivery until
   * it is. The subscription is then read again, and the delivery is sent only while it is still the revision that was
   * checked. So is one of a person an ID-JAG named, since the check of `loadSubscription` may have waited for the host.
   */
  @Stage('checkOwner')
  async checkOwner() {
    const { subscription } = this.state;
    if (this.state.outcome || !subscription) return;
    const { subscriber } = subscription;
    const waited = this.input.delivery.ownerWaitSince !== undefined || subscriber.idJagEntry !== undefined;
    const event = this.eventToCheck(subscription);
    if (!event && !isWorkloadOwned(subscriber) && !waited) return;
    const check = await this.checkAccess(subscription, event);
    if (check.outcome === 'failed') {
      this.logger.warn(`checkOwner: the access of subscription ${subscription.id} could not be checked`, check.error);
      this.state.set('outcome', { result: 'waiting', reason: 'owner-unchecked' });
      return;
    }
    if (check.outcome === 'refused') {
      const { subscriptions, outbox, metrics } = this.events;
      const error = refusedAccessError(subscription.dialect, check.reason);
      await terminateEventSubscription({ subscriptions, outbox, metrics, logger: this.logger, subscription, error });
    }
    const current = await this.subscriptions.store.get(subscription.id);
    if (current?.createdAt !== subscription.createdAt) {
      this.state.set('outcome', { result: 'dropped', reason: current ? 'replaced' : 'gone' });
    } else if (check.outcome === 'refused' || !isRevision(current, subscription)) {
      // A refresh replaced the checked snapshot (a refused one was not ended): the next attempt checks the refresh
      this.state.set('outcome', { result: 'waiting', reason: 'owner-unchecked' });
    } else if (!current.active) {
      this.state.set('outcome', { result: 'waiting', suspendedSince: current.status.suspendedSince });
    } else {
      this.state.set({ subscription: current, target: current.delivery });
    }
  }

  /** Sign the stored body for this attempt: the same `webhook-id`, a fresh timestamp, every secret in use. */
  @Stage('buildHeaders')
  async buildHeaders() {
    if (this.state.outcome) return;
    const { delivery } = this.input;
    const { secret, previousSecret, previousSecretUntil } = this.state.required.target;
    const now = Date.now();
    const signingKeys = [signingKeyOf(secret)];
    if (previousSecret !== undefined && (previousSecretUntil ?? 0) > now) {
      signingKeys.push(signingKeyOf(previousSecret));
    }
    const message = { id: delivery.webhookId, timestamp: Math.floor(now / 1000), body: delivery.body };
    this.state.set('headers', {
      'content-type': 'application/json',
      [MCP_SUBSCRIPTION_ID_HEADER]: delivery.subscriptionId,
      ...webhookSignatureHeaders(message, signingKeys),
    });
  }

  /** POST the stored body, unchanged, through the hardened request; not after the lease, when it may be made again. */
  @Stage('send')
  async send() {
    if (this.state.outcome) return;
    const { webhook } = this.events.config;
    const { body, leaseUntil } = this.input.delivery;
    const leftMs = leaseUntil - Date.now();
    if (leftMs <= 0) {
      this.state.set('outcome', { result: 'waiting', reason: 'owner-unchecked' });
      return;
    }
    const answer = await sendOutboundRequest({
      url: this.state.required.target.url,
      method: 'POST',
      headers: this.state.required.headers,
      body,
      timeoutMs: Math.min(webhook.delivery.timeoutMs, leftMs),
      signal: this.input.signal,
      ...eventOutboundTargetOptions(webhook.unsafeAllowLocalCallbacks),
    });
    this.state.set('answer', answer);
  }

  /** Decide what the answer means, and record it on the subscription. */
  @Stage('classify')
  async classify() {
    if (this.state.outcome) return;
    const { answer } = this.state.required;
    if (!answer.answered && this.input.signal?.aborted) {
      // The callback did not fail: the stop of the process ended the attempt
      this.state.set('outcome', { result: 'waiting' });
      return;
    }
    const category = outboundFailureCategory(answer);
    if (!category) {
      await this.recordStatus(() => ({ status: { lastDeliveryAt: Date.now() } }));
      this.state.set('outcome', { result: 'delivered' });
      return;
    }
    if (answer.answered && (answer.status === GONE || answer.status === PAYLOAD_TOO_LARGE)) {
      await this.recordStatus((status) => ({ status: { ...status, lastError: category } }));
      this.state.set('outcome', { result: 'dropped', reason: 'refused' });
      return;
    }
    const failures = await this.recordFailure(category);
    this.state.set('outcome', { result: 'failed', category, failures });
  }

  /** Answer with the outcome of the attempt. */
  @Stage('buildResult')
  async buildResult() {
    this.respond(this.state.required.outcome);
  }

  /**
   * Count a failed attempt, and suspend the subscription once enough failed in a row for long enough. Gives the count,
   * undefined for a subscription that is no longer stored.
   */
  private async recordFailure(
    category: NonNullable<EventSubscriptionStatus['lastError']>,
  ): Promise<number | undefined> {
    const now = Date.now();
    const updated = await this.recordStatus((status, active) => {
      const failures = (status.failures ?? 0) + 1;
      // A refresh ends the count but leaves the client the old `failedSince`: the first failure after it starts anew.
      // A time to come is of a process whose clock is ahead
      const failedSince = failures > 1 ? Math.min(status.failedSince ?? now, now) : now;
      const failing = { ...status, lastError: category, failedSince, failures };
      const suspendsNow = active && this.isEnoughToSuspend(failures, now - failedSince);
      return suspendsNow ? { active: false, status: { ...failing, suspendedSince: now } } : { status: failing };
    });
    if (updated && !updated.active && updated.status.suspendedSince === now) {
      this.events.metrics?.count('suspended', updated.eventName);
      this.logger.warn(
        `Subscription ${updated.id} to event "${updated.eventName}" is suspended after ${updated.status.failures} ` +
          `failed attempts in a row since ${new Date(updated.status.failedSince ?? now).toISOString()} (${category}). ` +
          'Its next events/subscribe reactivates it.',
      );
    }
    return updated?.status.failures;
  }

  /** Whether this many failures in a row, over this time, suspend the delivery's subscription. */
  private isEnoughToSuspend(failures: number, failingForMs: number): boolean {
    if (failures >= SUSPEND_AFTER_FAILURES && (failingForMs >= SUSPEND_AFTER_MS || !isLongLivedProcess())) return true;
    const { outbox } = this.events;
    const { delivery } = this.input;
    if (!outbox || failures < FEW_FAILURES || outbox.waitingCount(delivery) <= SUSPEND_AFTER_WAITING) return false;
    // Failures from before these deliveries came may be days old, and would make this one enough
    return Math.min(failingForMs, outbox.failingForMs(delivery)) >= FEW_FAILURES_MS;
  }

  /** Whether the last check of a subscription's owner is older than `reauthorizeEveryMs`. */
  private isCheckDue({ lastAuthorizedAt }: EventSubscriptionRecord): boolean {
    return Date.now() - lastAuthorizedAt > this.events.config.subscriptions.reauthorizeEveryMs;
  }

  /** The event whose own checks an attempt asks: on each retry, and on any attempt once they are due; else undefined. */
  private eventToCheck(subscription: EventSubscriptionRecord): EventEntry | undefined {
    if (this.input.delivery.attempt === 0 && !this.isCheckDue(subscription)) return undefined;
    const event = this.events.findByName(subscription.eventName);
    if (!event) return undefined;
    return hasReauthorization(this.scope, event, event.create({}).authorize !== undefined) ? event : undefined;
  }

  /**
   * The owner's WAG entry, and with `event` its own checks too, in a request of the owner. Where these cannot be made,
   * as by an `authorize()` that needs the owner's token, the last ones hold until they are due again.
   */
  private async checkAccess(
    subscription: EventSubscriptionRecord,
    event: EventEntry | undefined,
  ): Promise<EventReauthorization> {
    const now = Date.now();
    const isDue = this.isCheckDue(subscription);
    const check = await this.askInTime(subscription, event);
    if (event && !isDue && check.outcome === 'failed') {
      return reauthorizeOwner({ scope: this.scope, record: subscription, event: undefined });
    }
    if (event && isDue && check.outcome === 'granted') {
      await this.subscriptions.store.update(subscription.id, { lastAuthorizedAt: now }, subscription);
    }
    return check;
  }

  /**
   * Ask the owner's entry and the event's checks, which have as long to answer as a callback: no answer in time counts as
   * a check that cannot be made. Without an async context they have no limit, as in `EventOutbox`.
   */
  private async askInTime(
    subscription: EventSubscriptionRecord,
    event: EventEntry | undefined,
  ): Promise<EventReauthorization> {
    const { timeoutMs } = this.events.config.webhook.delivery;
    let check: EventReauthorization = { outcome: 'failed', error: `no answer within ${timeoutMs} ms` };
    const ask = async () => {
      check = await reauthorizeOwner({ scope: this.scope, record: subscription, event });
    };
    if (getAsyncContextMode() === 'native') await outlasts(ask, timeoutMs);
    else await ask();
    return check;
  }

  /** Change the status of the delivery's subscription, while it is the one the attempt was made for; else nothing. */
  private async recordStatus(
    change: (status: EventSubscriptionStatus, active: boolean) => { active?: boolean; status: EventSubscriptionStatus },
  ): Promise<EventSubscriptionRecord | undefined> {
    const { subscription } = this.state;
    if (!subscription) return undefined;
    const isSameLifetime = (current: EventSubscriptionRecord) => current.createdAt === subscription.createdAt;
    const updated = await this.subscriptions.store.update(subscription.id, (current) =>
      isSameLifetime(current) ? change(current.status, current.active) : {},
    );
    return updated && isSameLifetime(updated) ? updated : undefined;
  }
}
