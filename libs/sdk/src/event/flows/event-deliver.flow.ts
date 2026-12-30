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
import { accessRevokedError, terminateEventSubscription } from '../subscription/event-subscription-termination';
import { type EventSubscriptionRecord, type EventSubscriptionStatus } from '../subscription/event-subscription.store';
import { type EventSubscriptions } from '../subscription/event-subscriptions';

const inputSchema = z.object({
  delivery: z.any() as z.ZodType<EventDeliveryRecord>,
});

const outputSchema = z.discriminatedUnion('result', [
  z.object({ result: z.literal('delivered') }),
  z.object({ result: z.literal('dropped'), reason: z.enum(['gone', 'refused']) }),
  z.object({ result: z.literal('failed'), category: EventDeliveryErrorCategorySchema }),
  z.object({ result: z.literal('waiting') }),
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
const SUSPEND_AFTER_MS = 900_000;
/** With more than this waiting for a slot of the owner in one process, a minute is enough: a callback that hangs does not fill the store. */
const MANY_WAITING = 250;
const SUSPEND_WITH_MANY_WAITING_AFTER_MS = 60_000;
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

  /** Find where the delivery goes: its subscription, or the target a `terminated` envelope carries; else nothing is sent. */
  @Stage('loadSubscription')
  async loadSubscription() {
    const { delivery } = this.input;
    if (delivery.target) {
      this.state.set('target', delivery.target);
      return;
    }
    const subscription = await this.subscriptions.store.get(delivery.subscriptionId);
    if (!subscription) {
      this.state.set('outcome', { result: 'dropped', reason: 'gone' });
      return;
    }
    if (this.subscriptions.isStoredWithoutTenant(subscription)) {
      // Stored before owner keys had the tenant (`auth.tenant`): ended, and nothing more is sent to it
      await this.revoke(subscription);
      this.state.set('outcome', { result: 'dropped', reason: 'gone' });
      return;
    }
    if (!subscription.active) {
      this.state.set('outcome', { result: 'waiting' });
      return;
    }
    this.state.set({ subscription, target: subscription.delivery });
  }

  /**
   * Check the owner against the event's `authorities` and `authorize()` again before a retry, and before any attempt
   * once `reauthorizeEveryMs` passed since the last check. A refusal ends the subscription. Where the check cannot be
   * made, the last one holds until then; after that the delivery waits.
   */
  @Stage('checkOwner')
  async checkOwner() {
    const { subscription } = this.state;
    if (this.state.outcome || !subscription) return;
    const now = Date.now();
    const isDue = now - subscription.lastAuthorizedAt > this.events.config.subscriptions.reauthorizeEveryMs;
    if (this.input.delivery.attempt === 0 && !isDue) return;
    const event = this.events.findByName(subscription.eventName);
    if (!event || !hasReauthorization(this.scope, event, event.create({}).authorize !== undefined)) return;

    const check = await this.askInTime(subscription, event);
    if (check.outcome === 'failed' && isDue) {
      this.logger.warn(`checkOwner: the access of subscription ${subscription.id} could not be checked`, check.error);
      this.state.set('outcome', { result: 'waiting' });
      return;
    }
    if (check.outcome === 'refused') {
      await this.revoke(subscription);
      this.state.set('outcome', { result: 'dropped', reason: 'gone' });
      return;
    }
    if (check.outcome === 'granted' && isDue) {
      await this.subscriptions.store.update(subscription.id, { lastAuthorizedAt: now });
    }
    // Its owner may have changed or ended it during the check
    await this.loadSubscription();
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
      this.state.set('outcome', { result: 'waiting' });
      return;
    }
    const answer = await sendOutboundRequest({
      url: this.state.required.target.url,
      method: 'POST',
      headers: this.state.required.headers,
      body,
      timeoutMs: Math.min(webhook.delivery.timeoutMs, leftMs),
      ...eventOutboundTargetOptions(webhook.unsafeAllowLocalCallbacks),
    });
    this.state.set('answer', answer);
  }

  /** Decide what the answer means, and record it on the subscription. */
  @Stage('classify')
  async classify() {
    if (this.state.outcome) return;
    const { answer } = this.state.required;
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
    await this.recordFailure(category);
    this.state.set('outcome', { result: 'failed', category });
  }

  /** Answer with the outcome of the attempt. */
  @Stage('buildResult')
  async buildResult() {
    this.respond(this.state.required.outcome);
  }

  /**
   * Ask the event's checks, which have as long to answer as a callback: no answer in time counts as a check that cannot
   * be made. Without an async context they have no limit, as in `EventOutbox`.
   */
  private async askInTime(subscription: EventSubscriptionRecord, event: EventEntry): Promise<EventReauthorization> {
    const { timeoutMs } = this.events.config.webhook.delivery;
    let check: EventReauthorization = { outcome: 'failed', error: `no answer within ${timeoutMs} ms` };
    const ask = async () => {
      check = await reauthorizeOwner({ scope: this.scope, record: subscription, event });
    };
    if (getAsyncContextMode() === 'native') await outlasts(ask, timeoutMs);
    else await ask();
    return check;
  }

  /** End a subscription whose owner may no longer have it. */
  private async revoke(subscription: EventSubscriptionRecord): Promise<void> {
    const { subscriptions, outbox, metrics } = this.events;
    const error = accessRevokedError(subscription.dialect);
    await terminateEventSubscription({ subscriptions, outbox, metrics, logger: this.logger, subscription, error });
  }

  /** Count a failed attempt, and suspend the subscription once too many failed in a row. */
  private async recordFailure(category: NonNullable<EventSubscriptionStatus['lastError']>): Promise<void> {
    const now = Date.now();
    const updated = await this.recordStatus((status, active) => {
      const failures = (status.failures ?? 0) + 1;
      // A refresh ends the count but leaves the client the old `failedSince`: the first failure after it starts anew.
      // A time to come is of a process whose clock is ahead
      const failedSince = failures > 1 ? Math.min(status.failedSince ?? now, now) : now;
      const failing = { ...status, lastError: category, failedSince, failures };
      const suspendsNow = active && failures >= SUSPEND_AFTER_FAILURES && this.isEnoughToSuspend(now - failedSince);
      return suspendsNow ? { active: false, status: { ...failing, suspendedSince: now } } : { status: failing };
    });
    if (updated && !updated.active && updated.status.suspendedSince === now) {
      this.events.metrics?.count('suspended', updated.eventName);
      this.logger.warn(
        `Subscription ${updated.id} to event "${updated.eventName}" is suspended after ${updated.status.failures} ` +
          `failed deliveries in a row since ${new Date(updated.status.failedSince ?? now).toISOString()} ` +
          `(${category}). Its next events/subscribe reactivates it.`,
      );
    }
  }

  /** Whether a row of failures over this time suspends the delivery's subscription. */
  private isEnoughToSuspend(failingForMs: number): boolean {
    if (failingForMs >= SUSPEND_AFTER_MS || !isLongLivedProcess()) return true;
    const waiting = this.events.outbox?.waitingCount(this.input.delivery) ?? 0;
    return failingForMs >= SUSPEND_WITH_MANY_WAITING_AFTER_MS && waiting > MANY_WAITING;
  }

  /** Change the status of the delivery's subscription; a `terminated` envelope has none to change. */
  private async recordStatus(
    change: (status: EventSubscriptionStatus, active: boolean) => { active?: boolean; status: EventSubscriptionStatus },
  ): Promise<EventSubscriptionRecord | undefined> {
    const { subscription } = this.state;
    if (!subscription) return undefined;
    return this.subscriptions.store.update(subscription.id, (current) => change(current.status, current.active));
  }
}
