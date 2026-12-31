import type { AuthInfo, EventDeliveryStatus } from '@frontmcp/protocol';
import { canonicalJson, getRuntimeContext, sha256Hex, type RequestEntry } from '@frontmcp/utils';

import {
  type EventEntry,
  type EventSubscriptionRef,
  type EventUnsubscribeReason,
  type FrontMcpLogger,
} from '../../common';
import { type EventsConfig } from '../../common/metadata/event.metadata';
import { keepRequestAlive } from '../../context/frontmcp-context-storage';
import { OUTSIDE } from '../../context/request-owner';
import { type OwnedSubscription } from '../event-owner';
import { type EventCallbackVerifier } from './event-callback-verifier';
import { type EventTerminationError } from './event-subscription-termination';
import {
  subscriptionWithoutSecrets,
  type EventSubscriptionRecord,
  type EventSubscriptionStore,
  type EventSubscriptionWithoutSecrets,
  type EventWebhookDelivery,
} from './event-subscription.store';

export interface EventSubscriptionsOptions {
  /** The registered events, by name. */
  events: { findByName(name: string): EventEntry | undefined };
  store: EventSubscriptionStore;
  /** Whether the store outlives the process; a subscription without expiry needs one that does. */
  durable: boolean;
  verifier: EventCallbackVerifier;
  settings: EventsConfig['subscriptions'];
  /** `events.webhook.rotationGraceMs`. */
  rotationGraceMs: number;
  logger: FrontMcpLogger;
  /** Whether owner keys have the caller's tenant: `auth.tenant` is set. */
  keysByTenant?: boolean;
  /** Whether a subscription still says whose it is (`mayKeepOwner`). @default always */
  mayKeepOwner?: (subscription: OwnedSubscription) => Promise<boolean>;
  /** A request that names no caller, for an end its owner did not ask for. @default outside every request */
  nobody?: () => RequestEntry;
  /** Runs the `events:ended` flow for a subscription that ended; the scope sets it. */
  ended?: (ending: EventSubscriptionEnding) => Promise<unknown>;
}

/** A webhook subscription that ended, and why: what the `events:ended` flow runs with. */
export interface EventSubscriptionEnding {
  /** The subscription as it was stored when it was removed, without its signing secrets. */
  record: EventSubscriptionWithoutSecrets;
  /** `'unsubscribed'`, `'expired'` or `'terminated'` for a webhook subscription. */
  reason: EventUnsubscribeReason;
  /** For `'terminated'`: the error its callback is told, access revoked or a callback that kept failing. */
  termination?: EventTerminationError;
}

export interface EventSubscriptionIdentity {
  id: string;
  /** The canonical JSON of the arguments as sent. */
  argumentsKey: string;
}

/** How often expired subscriptions are looked for. */
export const SUBSCRIPTION_SWEEP_INTERVAL_MS = 60_000;

/** The value kept within `lowest` and `highest`. */
function clamp(value: number, lowest: number, highest: number): number {
  return Math.min(Math.max(value, lowest), highest);
}

/** The subscription as an event's lifecycle methods see it. */
export function subscriptionRefOf(record: EventSubscriptionWithoutSecrets): EventSubscriptionRef {
  return { id: record.id, name: record.eventName, mode: record.delivery.mode, subscriber: record.subscriber };
}

/** A time in Unix milliseconds as an ISO 8601 string, or `null` without one. */
function isoTimeOf(time: number | undefined): string | null {
  return time === undefined ? null : new Date(time).toISOString();
}

/** The delivery status a client reads on a refresh. */
export function deliveryStatusOf(record: EventSubscriptionRecord): EventDeliveryStatus {
  const { lastDeliveryAt, lastError, failedSince } = record.status;
  return {
    active: record.active,
    lastDeliveryAt: isoTimeOf(lastDeliveryAt),
    lastError: lastError ?? null,
    ...(failedSince !== undefined && { failedSince: new Date(failedSince).toISOString() }),
  };
}

/** The stored subscriptions of a server: their identity, their lifetime, and the event methods their life calls. */
export class EventSubscriptions {
  readonly store: EventSubscriptionStore;
  readonly verifier: EventCallbackVerifier;
  private readonly logger: FrontMcpLogger;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private lastSweepAt = 0;

  /** Takes the store, the verifier and the lifetime rules of the scope's subscriptions. */
  constructor(private readonly options: EventSubscriptionsOptions) {
    this.store = options.store;
    this.verifier = options.verifier;
    this.logger = options.logger.child('EventSubscriptions');
  }

  /** The limits of `events.subscriptions`, with their defaults. */
  get settings(): EventsConfig['subscriptions'] {
    return this.options.settings;
  }

  /** Whether the subscriptions outlive the process. */
  get isDurable(): boolean {
    return this.options.durable;
  }

  /** Whether subscriptions stored now are marked `tenantKeyed`: `auth.tenant` is set. */
  get keysByTenant(): boolean {
    return this.options.keysByTenant === true;
  }

  /**
   * Whether a subscription was stored without a tenant that says whose it is: before its owner key had the tenant
   * (`auth.tenant`), or with one the owner's issuer may not name (`auth.issuerTenants`), so a request of the owner has
   * it no longer. The same holds for one that does not say whose user an ID-JAG named. It is ended, never served or
   * taken over by a refresh.
   * @throws when the host could not say whether the provider of an ID-JAG's person still has an entry
   */
  async isStoredWithoutTenant({
    tenantKeyed,
    subscriber,
    ...named
  }: Pick<EventSubscriptionRecord, 'tenantKeyed'> & Partial<OwnedSubscription>): Promise<boolean> {
    if (this.keysByTenant && tenantKeyed !== true) return true;
    return subscriber !== undefined && (await this.options.mayKeepOwner?.({ ...named, subscriber })) === false;
  }

  /** The identity of a subscription: the same owner, callback, event and arguments, as sent, always give the same id. */
  identityOf(
    principalKey: string,
    url: string,
    eventName: string,
    args: Record<string, unknown>,
  ): EventSubscriptionIdentity {
    const canonicalKey = canonicalJson({ principalKey, url, name: eventName, arguments: args });
    return { id: `sub_${sha256Hex(canonicalKey).slice(0, 32)}`, argumentsKey: canonicalJson(args) };
  }

  /**
   * What an earlier version stored for the same owner, callback and event under an id made of the parsed arguments:
   * with a default or a transform in the event's schema it is another id than `id`.
   */
  async storedUnderParsedArguments(
    { id, principalKey, url, eventName }: { id: string; principalKey: string; url: string; eventName: string },
    parsedArguments: Record<string, unknown>,
  ): Promise<EventSubscriptionRecord | undefined> {
    let earlierId: string;
    try {
      earlierId = this.identityOf(principalKey, url, eventName, parsedArguments).id;
    } catch {
      // Arguments that JSON cannot hold never had an id
      return undefined;
    }
    if (earlierId === id) return undefined;
    const stored = await this.store.get(earlierId);
    return stored?.keyedAsSent ? undefined : stored;
  }

  /** Remove a subscription at its owner's request, and tell its event and `events:ended`; undefined when it is gone. */
  async unsubscribe(
    id: string,
    authInfo: Partial<AuthInfo>,
    revision?: EventSubscriptionRecord,
  ): Promise<EventSubscriptionRecord | undefined> {
    const removed = await this.store.delete(id, revision);
    if (!removed) return undefined;
    await this.notifyUnsubscribed(removed, 'unsubscribed', authInfo);
    await this.notifyEnded({ record: removed, reason: 'unsubscribed' });
    return removed;
  }

  /** When a subscription that asks for `requestedTtlMs` ends: `null` only for a granted request for no expiry. */
  grantExpiry(event: EventEntry, requestedTtlMs: number | null | undefined, now: number): number | null {
    const { defaultTtlMs, maxTtlMs, minTtlMs, allowNoExpiry } = this.options.settings;
    const eventTtl = event.metadata.ttl;
    const longestMs = Math.min(eventTtl?.maxMs ?? maxTtlMs, maxTtlMs);
    const shortestMs = Math.min(minTtlMs, longestMs);

    if (requestedTtlMs === null) {
      const grantsNoExpiry = allowNoExpiry && this.options.durable && eventTtl?.maxMs === undefined;
      return grantsNoExpiry ? null : now + longestMs;
    }
    if (requestedTtlMs === undefined) {
      return now + clamp(eventTtl?.defaultMs ?? defaultTtlMs, shortestMs, longestMs);
    }
    return now + clamp(requestedTtlMs, shortestMs, longestMs);
  }

  /** The delivery of a subscription after a refresh: a replaced secret keeps signing until the grace ends. */
  rotatedDelivery(
    current: EventWebhookDelivery | undefined,
    url: string,
    secret: string,
    now: number,
  ): EventWebhookDelivery {
    const delivery: EventWebhookDelivery = { mode: 'webhook', url, secret };
    if (!current) return delivery;
    if (current.secret !== secret) {
      return { ...delivery, previousSecret: current.secret, previousSecretUntil: now + this.options.rotationGraceMs };
    }
    const graceIsRunning = current.previousSecret !== undefined && (current.previousSecretUntil ?? 0) > now;
    if (!graceIsRunning) return delivery;
    return { ...delivery, previousSecret: current.previousSecret, previousSecretUntil: current.previousSecretUntil };
  }

  /** Call the event's `onSubscribe` for a subscription that was just created. */
  async notifySubscribed(
    event: EventEntry,
    record: EventSubscriptionRecord,
    authInfo: Partial<AuthInfo>,
  ): Promise<void> {
    await event.create(authInfo).onSubscribe?.(record.arguments, subscriptionRefOf(record));
  }

  /**
   * Call the event's `onUnsubscribe` for a removed subscription; a failure there is logged, never thrown. An
   * `'unsubscribed'` runs in the request of the caller who asked for it, any other end in one that names no caller.
   */
  async notifyUnsubscribed(
    record: EventSubscriptionRecord,
    reason: EventUnsubscribeReason,
    authInfo: Partial<AuthInfo> = {},
  ): Promise<void> {
    const event = this.options.events.findByName(record.eventName);
    if (!event) return;
    const tell = async () =>
      event.create(authInfo).onUnsubscribe?.(record.arguments, subscriptionRefOf(record), reason);
    try {
      await (reason === 'unsubscribed' ? tell() : this.nobody().run(tell));
    } catch (error) {
      this.logger.warn(`onUnsubscribe of event "${record.eventName}" failed for subscription ${record.id}`, error);
    }
  }

  /**
   * Run the `events:ended` flow for a subscription this caller removed, after its event was told. Only the caller the
   * store gave the removed subscription to calls it, so it runs once across every node. A failure there is logged,
   * never thrown.
   */
  async notifyEnded(ending: EventSubscriptionEnding): Promise<void> {
    const { ended } = this.options;
    if (!ended) return;
    try {
      await ended({ ...ending, record: subscriptionWithoutSecrets(ending.record) });
    } catch (error) {
      this.logger.warn(`events:ended failed for subscription ${ending.record.id} (${ending.reason})`, error);
    }
  }

  /** End one subscription whose lifetime is over, telling its event and `events:ended`, once across every node. */
  async expire(id: string, now = Date.now()): Promise<void> {
    const removed = await this.store.deleteExpired(id, now);
    if (!removed) return;
    await this.notifyUnsubscribed(removed, 'expired');
    await this.notifyEnded({ record: removed, reason: 'expired' });
  }

  /** End the subscriptions whose lifetime is over: all of them, or `atMost` of those that ended first. */
  async sweep(now = Date.now(), atMost?: number): Promise<void> {
    this.lastSweepAt = now;
    const expired = await this.store.listExpired(now, atMost);
    for (const record of expired) {
      await this.expire(record.id, now);
    }
  }

  /** Sweep in the background when the last sweep is old enough: the only sweep on serverless and edge runtimes. */
  sweepIfDue(now = Date.now()): void {
    if (now - this.lastSweepAt < SUBSCRIPTION_SWEEP_INTERVAL_MS) return;
    this.sweepInBackground(now);
  }

  /** Sweep on a timer, where the process is long-lived. */
  start(): void {
    const { runtime, deployment } = getRuntimeContext();
    if (deployment === 'serverless' || runtime === 'edge' || runtime === 'browser') return;
    this.sweepTimer = setInterval(() => this.sweepInBackground(Date.now()), SUBSCRIPTION_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  /** Stop the timer and close the store. */
  async close(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    await this.store.close();
  }

  /** A request that names no caller; it keeps the trace and the platform bindings of the running one. */
  private nobody(): RequestEntry {
    return this.options.nobody?.() ?? OUTSIDE;
  }

  /** Run a sweep nobody waits for, in a request that names no caller; its failure is logged. */
  private sweepInBackground(now: number): void {
    // Before the sweep has its turn, so nothing starts another meanwhile
    this.lastSweepAt = now;
    const sweeping = this.nobody()
      .start(() => this.sweep(now))
      .catch((error: unknown) => this.logger.warn('The subscription expiry sweep failed', error));
    keepRequestAlive(sweeping);
  }
}
