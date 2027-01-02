import { type MachineClientRef } from '@frontmcp/auth';
import { type FuncType, type Type } from '@frontmcp/di';
import type { EventDeliveryMode, EventOccurrence } from '@frontmcp/protocol';

import { type EventMetadata, type EventPriority } from '../metadata/event.metadata';
import { ExecutionContextBase, type ExecutionContextBaseArgs } from './execution-context.interface';

/** An event listed in `@App({ events })`: an `@Event` class or an `event()` function. */
export type EventType<T = unknown> = Type<T> | FuncType<T>;

export type EventCtorArgs = ExecutionContextBaseArgs & {
  metadata: EventMetadata;
};

/** The owner of a subscription, as the server knew them when it was created or last refreshed. */
export interface EventSubscriber {
  sub: string;
  iss?: string;
  /** The issuer that named `sub`, when it is not the server's own (`authInfo.extra.principalIssuer`). */
  principalIssuer?: string;
  tenantId?: string;
  roles: string[];
  permissions: string[];
  scopes: string[];
  claims: Record<string, unknown>;
  /**
   * The Workload Identity Provider entry of a WAG principal: the token's `wag.entry` and the provider's issuer.
   * @experimental
   */
  workload?: { entry: string; issuer: string };
  /** The client that subscribed for itself (`client_credentials`): what it authenticated with, and its scopes. */
  client?: MachineClientRef;
  /** The `auth.assertionGrants` entry of a person an ID-JAG named, as their token names it, whatever `claims` hold. */
  idJagEntry?: { entry: string; issuer: string };
}

/** An occurrence whose `data` has the type of the event's `payloadSchema`. */
export type EventOccurrenceOf<Payload> = Omit<EventOccurrence, 'data'> & { data: Payload };

/** The subscription a lifecycle method or `check()` is called for. */
export interface EventSubscriptionRef {
  id: string;
  name: string;
  mode: EventDeliveryMode;
  subscriber: EventSubscriber;
}

/** The client unsubscribed, the TTL lapsed, the push stream closed, or the server ended the subscription. */
export type EventUnsubscribeReason = 'unsubscribed' | 'expired' | 'closed' | 'terminated';

/** An event `check()` found; the server gives it an `eventId` and a `timestamp` when it has none. */
export interface EventCheckItem<Payload> {
  data: Payload;
  /** The upstream's id of the event. Without one, an event that is read again after a reconnect has another id. */
  eventId?: string;
  timestamp?: string;
  /** The position after this event: a push stream that ends behind it goes on from here, not from the read's start. */
  cursor?: string;
}

export interface EventCheckResult<Payload> {
  events: EventCheckItem<Payload>[];
  /** The position after these events, or `null` when the upstream cannot replay. */
  cursor: string | null;
  truncated?: boolean;
  /** More events are waiting after `cursor`: the client polls again at once. */
  hasMore?: boolean;
  nextPollMs?: number;
}

/** What the caller of `check()` asks for; an upstream that can bound a read honors it. */
export interface EventCheckLimits {
  /** The most events to return. */
  maxEvents: number;
  /** Do not return events older than this many milliseconds. */
  maxAgeMs?: number;
}

declare const EVENT_TYPES: unique symbol;

/** Carries the argument and payload types of an event; it has no runtime value. */
export interface EventTyping<In, Payload> {
  readonly [EVENT_TYPES]?: { input: In; payload: Payload };
}

/** An event as `publish()` takes it: its `@Event` class, or what `event()` returned. */
export type EventReference<Payload = Record<string, unknown>> =
  (abstract new (...args: never[]) => EventTyping<unknown, Payload>) | EventTyping<unknown, Payload>;

/** Narrows a published event to the subscriptions of some owners, before `match()` runs. */
export interface EventAudience {
  /**
   * The owner's subject, or one of several: `qualifiedSubject(sub, { issuer })` for a user of another issuer. An issuer
   * with several tenants may give one subject to a person in each: name `tenantId` beside it.
   */
  sub?: string | string[];
  /** The owner's tenant, or one of several. */
  tenantId?: string | string[];
  /** The owner has one of `any` and every one of `all`. */
  roles?: { any?: string[]; all?: string[] };
}

export interface EventPublishOptions {
  /** The id of the occurrence. @default `evt_` and a random value */
  eventId?: string;
  /** When it happened. @default now */
  timestamp?: string | Date;
  /** Deliver to this one subscription only. */
  subscriptionId?: string;
  audience?: EventAudience;
  /** The priority of this occurrence's webhook deliveries. @default the event's own `priority` */
  priority?: EventPriority;
}

export interface EventPublishResult {
  eventId: string;
  /** How many webhook subscriptions a delivery was queued for. Readers that poll or hold a stream are not counted. */
  matched: number;
}

/** Publishes the server's events: `this.events` in a context, a constructor parameter of a provider, a duty or a worker. */
export abstract class EventPublisher {
  /** Publish by name; `data` is checked against the event's `payloadSchema`. */
  abstract publish(
    eventName: string,
    data: Record<string, unknown>,
    options?: EventPublishOptions,
  ): Promise<EventPublishResult>;
  /** Publish by the `@Event` class or the `event()` function; `data` has the type of its `payloadSchema`. */
  abstract publish<Payload>(
    event: EventReference<Payload>,
    data: Payload,
    options?: EventPublishOptions,
  ): Promise<EventPublishResult>;
}

type MaybePromise<T> = T | Promise<T>;

/** Base class of an `@Event` class. Its methods are optional: without them, every subscription gets each event as published. */
export abstract class EventContext<In = Record<string, unknown>, Payload = Record<string, unknown>>
  extends ExecutionContextBase<void>
  implements EventTyping<In, Payload>
{
  declare readonly [EVENT_TYPES]?: { input: In; payload: Payload };

  readonly metadata: EventMetadata;

  /** Takes the event's metadata and providers, with a logger scoped to the event's name. */
  constructor(args: EventCtorArgs) {
    const { metadata, providers, logger, authInfo, signal } = args;
    super({ providers, logger: logger.child(`event:${metadata.name}`), authInfo, signal });
    this.metadata = metadata;
  }

  /**
   * Throw to refuse a subscription the event's `authorities` allow. When the server asks again later, it runs in a
   * request of the subscription's owner, which has no token.
   */
  authorize?(args: In, subscriber: EventSubscriber): MaybePromise<void>;

  /**
   * Whether a subscription receives a published event. Without it, every subscription of the event does. It runs for
   * the subscription's owner, whoever publishes: `this.authInfo` and a tool it calls name that owner.
   */
  match?(event: EventOccurrenceOf<Payload>, args: In, subscriber: EventSubscriber): MaybePromise<boolean>;

  /** The event as one subscription receives it. It runs for the subscription's owner, as `match` does. */
  transform?(
    event: EventOccurrenceOf<Payload>,
    args: In,
    subscriber: EventSubscriber,
  ): MaybePromise<EventOccurrenceOf<Payload>>;

  /**
   * The events since `cursor`, for an upstream that can replay. A `null` cursor asks for the current position. It may
   * be asked again from the same cursor, and then answers the same events. An answer is kept whole until its client
   * took it: where events are large, answer fewer than `limits.maxEvents`, with `hasMore`. The server names the
   * `subscription` it reads for in every delivery mode; only code that calls `check()` itself may leave it out.
   */
  check?(
    args: In,
    cursor: string | null,
    limits?: EventCheckLimits,
    subscription?: EventSubscriptionRef,
  ): MaybePromise<EventCheckResult<Payload>>;

  /** Set up what a new subscription needs, in the request that creates it. */
  onSubscribe?(args: In, subscription: EventSubscriptionRef): MaybePromise<void>;

  /**
   * Tear down what `onSubscribe` set up. An `'unsubscribed'` runs in the request that asks for it, the end of a poll
   * subscription or a stream in one of its caller, and any other end of a webhook subscription in one with no caller:
   * `subscription.subscriber` says whose it was.
   */
  onUnsubscribe?(args: In, subscription: EventSubscriptionRef, reason: EventUnsubscribeReason): MaybePromise<void>;
}

/** The optional methods of an event, as `event()` takes them. */
export type EventHandlers<In = Record<string, unknown>, Payload = Record<string, unknown>> = Pick<
  EventContext<In, Payload>,
  'authorize' | 'match' | 'transform' | 'check' | 'onSubscribe' | 'onUnsubscribe'
>;

/** What `event()` returns: list it in `@App({ events })`. */
export type EventFunction<In = Record<string, unknown>, Payload = Record<string, unknown>> = (() => EventHandlers<
  In,
  Payload
>) &
  EventTyping<In, Payload>;
