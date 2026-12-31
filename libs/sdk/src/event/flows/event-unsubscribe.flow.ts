import { internalZ as z } from '@frontmcp/lazy-zod';
import { UnsubscribeEventRequestSchema, UnsubscribeEventResultSchema, type AuthInfo } from '@frontmcp/protocol';

import { Flow, FlowBase, FlowHooksOf, type FlowPlan, type FlowRunOptions } from '../../common';
import { EventForbiddenError } from '../../errors';
import { answerWithoutSubscription, callerPlatformOf, EVENT_DIALECTS, resolveEventDialect } from '../event-dialect';
import { eventSubscriberOf, type EventSubscriberIdentity } from '../event-subscriber';
import type EventRegistry from '../event.registry';
import {
  subscriptionWithoutSecrets,
  type EventSubscriptionWithoutSecrets,
} from '../subscription/event-subscription.store';
import { type EventSubscriptions } from '../subscription/event-subscriptions';

const inputSchema = z.object({
  request: UnsubscribeEventRequestSchema,
  ctx: z.unknown(),
});

const outputSchema = UnsubscribeEventResultSchema;

const stateSchema = z.object({
  authInfo: z.any() as z.ZodType<Partial<AuthInfo>>,
  dialect: z.enum(['sep-3415', 'sketch']),
  owner: z.any() as z.ZodType<EventSubscriberIdentity>,
  /** The id the request names, derived from the caller, the callback, the event and its arguments. */
  subscriptionId: z.string(),
  /** The subscription this request removed, without its signing secrets; undefined when none matched. */
  removed: z.any() as z.ZodType<EventSubscriptionWithoutSecrets | undefined>,
});

const plan = {
  pre: ['parseInput', 'resolveDialect', 'requireSubscriber'],
  execute: ['removeSubscription'],
  post: ['buildResult'],
  finalize: ['finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'events:unsubscribe': FlowRunOptions<
      EventUnsubscribeFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'events:unsubscribe' as const;
const { Stage } = FlowHooksOf<'events:unsubscribe'>(name);

/** `events/unsubscribe`: remove the caller's subscription. One that does not exist is `NotFound`, or `{}` in the design sketch. */
@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'authorized',
})
export default class EventUnsubscribeFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('EventUnsubscribeFlow');

  /** The event registry of a scope that serves webhook subscriptions. */
  private get events(): EventRegistry {
    return this.scope.events as EventRegistry;
  }

  /** The subscriptions of the scope; the flow is registered only when it has them. */
  private get subscriptions(): EventSubscriptions {
    return this.events.subscriptions as EventSubscriptions;
  }

  /** Read the caller's auth from the request context. */
  @Stage('parseInput')
  async parseInput() {
    const authInfo = (this.input.ctx as { authInfo?: Partial<AuthInfo> } | undefined)?.authInfo ?? {};
    this.state.set('authInfo', authInfo);
  }

  /** Pick the dialect a refusal is answered in. */
  @Stage('resolveDialect')
  async resolveDialect() {
    const platform = callerPlatformOf(this.scope, this.state.required.authInfo, this.tryGetContext()?.platformType);
    this.state.set('dialect', resolveEventDialect(this.events.config.compat, platform));
  }

  /** Only its owner can name a subscription, so an anonymous caller has none to remove. */
  @Stage('requireSubscriber')
  async requireSubscriber() {
    const { authInfo, dialect } = this.state.required;
    const owner = eventSubscriberOf(authInfo, this.scope.authoritiesContextBuilder);
    if (!owner) {
      const eventName = this.input.request.params.name;
      const codes = EVENT_DIALECTS[dialect].errorCodes;
      throw new EventForbiddenError(codes, eventName, 'a webhook subscription needs a signed-in caller');
    }
    this.state.set('owner', owner);
  }

  /** Remove the subscription the caller's key names, tell its event and `events:ended`; keep it in the state. */
  @Stage('removeSubscription')
  async removeSubscription() {
    const { name: eventName, delivery } = this.input.request.params;
    const { owner, authInfo } = this.state.required;
    const { principalKey } = owner;
    const sentArguments = this.input.request.params.arguments ?? {};
    const { id } = this.subscriptions.identityOf(principalKey, delivery.url, eventName, sentArguments);
    this.subscriptions.sweepIfDue();

    const key = { id, principalKey, url: delivery.url, eventName };
    const earlier = await this.subscriptions.storedUnderParsedArguments(key, this.parsedArguments(sentArguments));
    const removedEarlier = earlier && (await this.subscriptions.unsubscribe(earlier.id, authInfo, earlier));
    const removed = (await this.subscriptions.unsubscribe(id, authInfo)) ?? removedEarlier;
    this.state.set({ subscriptionId: id, removed: removed && subscriptionWithoutSecrets(removed) });
    if (removed) this.logger.verbose(`removeSubscription: ${removed.id} removed from event "${eventName}"`);
  }

  /** Answer with an empty result, or as the dialect answers when there was nothing to remove. */
  @Stage('buildResult')
  async buildResult() {
    const { removed, required } = this.state;
    this.respond(removed ? {} : answerWithoutSubscription(required.dialect, this.input.request.params.name));
  }

  /** Runs after a success or a failure, so hooks that must see both attach here. */
  @Stage('finalize')
  async finalize() {
    this.logger.verbose('finalize');
  }

  /** The arguments as the event's schema parses them, or as sent when it refuses them or the event is unknown. */
  private parsedArguments(sentArguments: Record<string, unknown>): Record<string, unknown> {
    try {
      return this.events.findByName(this.input.request.params.name)?.parseArguments(sentArguments) ?? sentArguments;
    } catch {
      return sentArguments;
    }
  }
}
