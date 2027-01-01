import { isPublicMode } from '@frontmcp/auth/schemas';
import { type Token } from '@frontmcp/di';
import { getRuntimeContext, isEdgeRuntime, sha256Hex, type NamespacedStorage } from '@frontmcp/utils';

import { layoutScopeOf } from '../auth/user-store-issuer';
import { doAtEveryTick, serverClockOf } from '../clock/server-clock.flag';
import {
  ProviderScope,
  type EntryOwnerRef,
  type EventEntry,
  type EventType,
  type FrontMcpLogger,
  type ScopeEntry,
} from '../common';
import { eventsConfigSchema, type EventsConfig, type EventsConfigOptions } from '../common/metadata/event.metadata';
import { EVENT_PUBLISHER } from '../common/tokens/event.tokens';
import { type HealthProbeResult } from '../common/types/options/health';
import { serverKeyPart } from '../common/utils/server-keys.utils';
import { contextStorageOf } from '../context/frontmcp-context-storage';
import { ownRequest } from '../context/request-owner';
import { isLongLivedProcess } from '../duty/lease-store';
import { EventSubscriptionStoreError } from '../errors';
import { mayOmitArgument } from '../front-mcp/authorities-missing-values.check';
import { assertEntryAuthorities, type EntryAuthorities } from '../front-mcp/authorities-rules.check';
import { isManifestMode } from '../front-mcp/manifest-mode.flag';
import { outlasts } from '../provider/provider.lifecycle';
import type ProviderRegistry from '../provider/provider.registry';
import { createEventMetrics } from './delivery/event-metrics';
import { EventOutbox } from './delivery/event-outbox';
import { eventWebhookIds } from './delivery/event-webhook-id';
import { ScopeEventPublisher } from './event-publisher';
import { mayKeepOwner, reauthorizeOwner } from './event-reauthorization';
import EventRegistry from './event.registry';
import EventDeliverFlow from './flows/event-deliver.flow';
import EventEndedFlow from './flows/event-ended.flow';
import EventPollFlow from './flows/event-poll.flow';
import EventPublishFlow, { EVENT_DELIVERY_MAX_BYTES } from './flows/event-publish.flow';
import EventStreamFlow from './flows/event-stream.flow';
import EventSubscribeFlow from './flows/event-subscribe.flow';
import EventUnsubscribeFlow from './flows/event-unsubscribe.flow';
import ListEventsFlow from './flows/list-events.flow';
import { EventBuffer } from './poll/event-buffer';
import { EventPollLeases } from './poll/event-poll-leases';
import { enablePublishEndpoint } from './publish-endpoint/event-publish-endpoint';
import { EventReplays, READING_IN_TICK_MS } from './replay/event-replays';
import { EventStreams } from './stream/event-streams';
import { EventCallbackVerifier } from './subscription/event-callback-verifier';
import { createEventSubscriptionStore } from './subscription/event-subscription-store.factory';
import { refusedAccessError, terminateEventSubscription } from './subscription/event-subscription-termination';
import { EventSubscriptions } from './subscription/event-subscriptions';

/** How many subscriptions whose time is over end in one tick of the clock. */
const MAX_EXPIRED_IN_TICK = 100;

export interface RegisterEventCapabilitiesArgs {
  providers: ProviderRegistry;
  owner: EntryOwnerRef;
  eventsList: EventType[];
  /** The provider registry of each event declared on an app, by its token. */
  eventProviders: ReadonlyMap<Token, ProviderRegistry>;
  /** `@FrontMcp({ events })`. */
  eventsConfig?: EventsConfigOptions;
  /** `@FrontMcp({ channels: { enabled } })`: `false` turns the `channel` option of events off. */
  channelsEnabled?: boolean;
  logger: FrontMcpLogger;
}

export interface EventCapabilitiesResult {
  eventRegistry: EventRegistry;
}

/** The events that declare an `authorities` rule, labelled for the startup check. */
function eventsWithAuthorities(events: readonly EventEntry[]): EntryAuthorities[] {
  const guarded: EntryAuthorities[] = [];
  for (const event of events) {
    const authorities = event.getAuthorities();
    if (authorities === undefined) continue;
    guarded.push({
      label: `Event "${event.name}"`,
      authorities,
      mayOmit: (argument) => mayOmitArgument(event.metadata, argument),
    });
  }
  return guarded;
}

/** Refuse to start with an event whose `authorities` nothing enforces, or whose rule is malformed. */
function assertEventAuthorities(scope: ScopeEntry, events: readonly EventEntry[]): void {
  const guarded = eventsWithAuthorities(events);
  if (guarded.length === 0) return;
  assertEntryAuthorities(scope.authoritiesEngine, scope.authoritiesContextBuilder, guarded, scope.logger);
}

/** Turn the `channel` option of events off, and say once which events lose it. */
function ignoreChannelOption(eventRegistry: EventRegistry, logger: FrontMcpLogger): void {
  const ignoredEvents = eventRegistry.getChannelEvents().map((event) => `"${event.name}"`);
  eventRegistry.channelDelivery = false;
  if (ignoredEvents.length === 0) return;
  logger.warn(
    `Channels are disabled (channels.enabled: false), so the channel option of ${ignoredEvents.length} event(s) is ` +
      `ignored: ${ignoredEvents.join(', ')}. Remove channels.enabled: false to send them to Claude Code sessions.`,
  );
}

/**
 * Say which `app-event` channels listen to a published event: one whose event has the `channel` option tells a Claude
 * Code session twice, and any other is what that option replaces.
 */
function describeEventChannels(scope: ScopeEntry, eventRegistry: EventRegistry, logger: FrontMcpLogger): void {
  if (!eventRegistry.config.bridge) return;
  for (const channel of scope.channels?.getChannelInstances() ?? []) {
    const { source } = channel.metadata;
    if (source.type !== 'app-event') continue;
    const event = eventRegistry.findByName(source.event);
    if (!event) continue;
    if (eventRegistry.sendsToChannelSessions(event)) {
      logger.warn(
        `Channel "${channel.name}" listens to event "${event.name}", which has the channel option: Claude Code ` +
          'sessions get each occurrence twice, once from the event and once from the channel. Keep one: remove ' +
          'the channel, or the option when the channel does what the option cannot.',
      );
      continue;
    }
    logger.info(
      `Channel "${channel.name}" listens to event "${event.name}": the event has no channel option. Setting it can ` +
        "replace this channel, and checks each session's access.",
    );
  }
}

/** Whether the server's auth names its callers: a subscription needs an owner, which public mode cannot give. */
function canIdentifyCallers(scope: ScopeEntry): boolean {
  const authOptions = scope.auth?.options;
  return authOptions !== undefined && !isPublicMode(authOptions);
}

/** Whether the server reads a tenant from its callers' tokens (`auth.tenant`), which subscription owner keys then have. */
function keysByTenant(scope: ScopeEntry): boolean {
  return (scope.auth?.options as { tenant?: unknown } | undefined)?.tenant !== undefined;
}

/**
 * The key prefix of what the scope stores of its events. An app with an endpoint of its own keeps them apart from the
 * other apps of the server, and servers with other names apart from each other.
 */
function storeKeyPrefixOf(scope: ScopeEntry, eventsConfig: EventsConfig): string {
  const serverPrefix = eventsConfig.store?.keyPrefix ?? `mcp:events:${serverKeyPart(scope.metadata.info.name)}:`;
  const appId = layoutScopeOf(scope);
  return appId === undefined ? serverPrefix : `${serverPrefix}app:${sha256Hex(appId).slice(0, 16)}:`;
}

/** The readiness of the outbox: healthy with its depth while its storage answers. */
async function outboxHealth(outbox: EventOutbox): Promise<HealthProbeResult> {
  try {
    return { status: 'healthy', details: { pendingDeliveries: await outbox.depth() } };
  } catch (error) {
    return { status: 'unhealthy', error: error instanceof Error ? error.message : String(error) };
  }
}

/** Do what is due for webhooks at each tick: read the events with `check()`, then deliver what is found and left. */
function deliverAtEveryTick(scope: ScopeEntry, eventRegistry: EventRegistry, outbox: EventOutbox): void {
  doAtEveryTick(scope, 'The delivery of events by webhook', async () => {
    const { replays } = eventRegistry;
    const deliver = () => outbox.forRequest().sweepInTick();
    const reading = replays?.readInTick(eventRegistry.getEvents().filter((event) => replays.isReplayable(event)));
    const isSlow = await outlasts(() => reading?.catch(() => undefined), READING_IN_TICK_MS);
    const results = await Promise.allSettled([deliver(), reading]);
    if (isSlow) await deliver();
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  });
}

/** Run the webhook loops of the events with `check()`, or keep them off webhook where neither a loop nor a clock runs. */
async function startReplays(
  eventRegistry: EventRegistry,
  replays: EventReplays,
  isReadInTick: boolean,
  logger: FrontMcpLogger,
): Promise<void> {
  const replayable = eventRegistry.getEvents().filter((event) => replays.isReplayable(event));
  if (replayable.length === 0) return;
  if (isReadInTick) {
    eventRegistry.replays = replays;
    return;
  }
  if (isLongLivedProcess()) {
    eventRegistry.replays = replays;
    await replays.start(replayable);
    return;
  }
  for (const event of replayable) eventRegistry.withholdWebhookFrom(event.name);
  logger.warn(
    `${replayable.length} event(s) with check() are not offered by webhook here: delivering them needs a ` +
      'long-lived process, or on a Cloudflare Worker deployments[].clock and an events.store that its isolates ' +
      'share. They are offered by poll.',
  );
}

/** Open the subscription store and the outbox, start their sweeps, and serve subscriptions and deliveries. */
async function enableWebhookDelivery(
  scope: ScopeEntry,
  eventRegistry: EventRegistry,
  eventsConfig: EventsConfig,
  logger: FrontMcpLogger,
): Promise<NamespacedStorage> {
  const { webhook, store: storeConfig } = eventsConfig;
  const { store, durable, storage, secret } = await createEventSubscriptionStore({
    ...storeConfig,
    keyPrefix: storeKeyPrefixOf(scope, eventsConfig),
    logger,
  });
  // A build reads the server without its stores
  if (eventsConfig.subscriptions.allowNoExpiry && !durable && !isManifestMode(scope.metadata)) {
    throw new EventSubscriptionStoreError(
      'events.subscriptions.allowNoExpiry needs events.store.redis or events.store.sqlite, or on Cloudflare Workers ' +
        "events.store.type: 'cloudflare-d1' or 'cloudflare-durable-object'.",
    );
  }
  if (!durable && serverClockOf(scope.metadata)) {
    logger.warn(
      'events.store is in memory, which each isolate of the Worker has for itself: its clock retries deliveries and ' +
        'ends expired subscriptions only in the isolate that is called. Set events.store.type to ' +
        "'cloudflare-d1' or 'cloudflare-durable-object'.",
    );
  }
  const verifier = new EventCallbackVerifier({
    allowedCallbacks: webhook.allowedCallbacks,
    allowLocal: webhook.unsafeAllowLocalCallbacks,
    cacheTtlMs: webhook.verification.cacheTtlMs,
    timeoutMs: webhook.verification.timeoutMs,
    maxAttemptsPerHost: webhook.verification.maxAttemptsPerHost,
  });
  const subscriptions = new EventSubscriptions({
    events: eventRegistry,
    store,
    durable,
    verifier,
    settings: eventsConfig.subscriptions,
    rotationGraceMs: webhook.rotationGraceMs,
    logger,
    keysByTenant: keysByTenant(scope),
    mayKeepOwner: (subscription) => mayKeepOwner(scope, subscription),
    nobody: () => ownRequest(scope, {}),
    // An end its owner did not ask for runs as a request of its own, not in the context of whichever request found it
    ended: (ending) =>
      scope.runFlow(
        'events:ended',
        ending.reason === 'unsubscribed' ? ending : { ...ending, ctx: { ownRequest: true } },
      ),
  });
  const outbox = new EventOutbox({
    storage,
    secret,
    durable,
    settings: webhook.delivery,
    // Whichever request queued, retries or finds a delivery, the attempt names no caller; it keeps the trace
    attempt: (delivery, signal) =>
      ownRequest(scope, {}).run(() => scope.runFlowForOutput('events:deliver', { delivery, signal })),
    isSuspended: async ({ subscriptionId, subscriptionCreatedAt }) => {
      const stored = await store.get(subscriptionId);
      // The deliveries of an ended subscription do not wait for a newer one with its id
      return stored?.active === false && (subscriptionCreatedAt ?? stored.createdAt) === stored.createdAt;
    },
    runningRequest: isEdgeRuntime() ? () => contextStorageOf(scope)?.getStore() : undefined,
    metrics: eventRegistry.metrics ?? createEventMetrics(undefined),
    logger,
  });
  eventRegistry.subscriptions = subscriptions;
  eventRegistry.outbox = outbox;
  eventRegistry.storage = storage;
  eventRegistry.webhookIdOf = eventWebhookIds(secret);
  await scope.registryFlows(EventDeliverFlow, EventEndedFlow);
  subscriptions.start();
  outbox.start();
  doAtEveryTick(scope, 'The end of expired event subscriptions', () =>
    subscriptions.sweep(Date.now(), MAX_EXPIRED_IN_TICK),
  );
  deliverAtEveryTick(scope, eventRegistry, outbox);
  // The clock calls any isolate, which knows only the subscriptions of a shared store
  const isReadInTick = durable && serverClockOf(scope.metadata) !== undefined;
  const replays = new EventReplays({
    store,
    outbox: isReadInTick
      ? { enqueue: (delivery) => outbox.leaveToSweep(delivery), isPending: (id) => outbox.isPending(id) }
      : outbox,
    storage,
    intervalMs: eventsConfig.poll.nextPollMs,
    maxEvents: eventsConfig.poll.maxEvents,
    maxBodyBytes: EVENT_DELIVERY_MAX_BYTES,
    webhookIdOf: eventRegistry.webhookIdOf,
    reauthorizeEveryMs: eventsConfig.subscriptions.reauthorizeEveryMs,
    reauthorize: (event, record) => reauthorizeOwner({ scope, record, event }),
    storedWithoutTenant: (record) => subscriptions.isStoredWithoutTenant(record),
    checkOwner: (record) => reauthorizeOwner({ scope, record, event: undefined }),
    terminate: (record, reason) =>
      terminateEventSubscription({
        subscriptions,
        outbox,
        metrics: eventRegistry.metrics,
        logger,
        subscription: record,
        error: refusedAccessError(record.dialect, reason),
      }),
    logger,
  });
  await startReplays(eventRegistry, replays, isReadInTick, logger);
  scope.onDispose(async () => {
    await replays.stop();
    await outbox.stop();
    await subscriptions.close();
  });
  scope.registerHealthProbe({ name: 'events-outbox', check: () => outboxHealth(outbox) });

  if (webhook.unsafeAllowLocalCallbacks) {
    logger.warn(
      'events.webhook.unsafeAllowLocalCallbacks is on: callbacks may be http and local. Use it in tests only.',
    );
  }
  eventRegistry.enableDeliveryMode('webhook');
  await scope.registryFlows(EventSubscribeFlow, EventUnsubscribeFlow);
  return storage;
}

/** Keep published occurrences for `events/poll`, start the poll leases and serve the method. */
async function enablePollDelivery(
  scope: ScopeEntry,
  eventRegistry: EventRegistry,
  eventsConfig: EventsConfig,
  logger: FrontMcpLogger,
): Promise<void> {
  const pollLeases = new EventPollLeases({ maxPerPrincipal: eventsConfig.subscriptions.maxPerPrincipal, logger });
  eventRegistry.pollLeases = pollLeases;
  pollLeases.start();
  scope.onDispose(() => pollLeases.stop());
  eventRegistry.enableDeliveryMode('poll');
  await scope.registryFlows(EventPollFlow);
  const readsBuffer = eventRegistry.getEvents().some((event) => typeof event.create({}).check !== 'function');
  if (readsBuffer && getRuntimeContext().deployment === 'serverless') {
    logger.warn(
      'events/poll reads published events from the memory of the process that published them, which a serverless ' +
        'function does not keep between calls. Give those events a check(), or deliver them by webhook.',
    );
  }
}

/**
 * Whether a stream here hears what is published: a serverless function does not live as long as one, and a Cloudflare
 * Worker, which does, needs the hub (`notifications`).
 */
function canHoldStreams(scope: ScopeEntry): boolean {
  return getRuntimeContext().deployment !== 'serverless' || scope.notifications.changes !== undefined;
}

/** The startup line of streams nothing relays: what to set, or why a configured `events.store.redis` relays nothing. */
function describeUnrelayedStreams(scope: ScopeEntry, eventsConfig: EventsConfig): string {
  if (isEdgeRuntime()) {
    return (
      'Event streams carry what this isolate publishes. On a Cloudflare Worker, set `notifications` so an event ' +
      'published in one isolate reaches the streams of the others.'
    );
  }
  const carried = 'Event streams carry what this process publishes.';
  if (!eventsConfig.store?.redis) {
    return (
      `${carried} With several processes, set events.store.redis so an event published on one reaches the streams ` +
      'the others hold.'
    );
  }
  const reasons: string[] = [];
  if (!eventsConfig.webhook.enabled) reasons.push('events.webhook.enabled is false, so remove that setting');
  if (!canIdentifyCallers(scope)) {
    reasons.push('the server runs in public auth mode, so configure an auth mode that signs callers in');
  }
  return (
    `${carried} events.store.redis is set, but it relays events between processes only with webhook delivery, ` +
    `which is off: ${reasons.join('; ')}. Then an event published on one process reaches the streams the others hold.`
  );
}

/** Keep the open `events/stream` requests, relay occurrences between processes when the storage can, and serve the method. */
async function enableStreamDelivery(
  scope: ScopeEntry,
  eventRegistry: EventRegistry,
  buffer: EventBuffer,
  eventsConfig: EventsConfig,
  storage: NamespacedStorage | undefined,
  logger: FrontMcpLogger,
): Promise<void> {
  const streams = new EventStreams({
    buffer,
    maxPerPrincipal: eventsConfig.subscriptions.maxPerPrincipal,
    // Only redis carries pub/sub between processes; a memory or SQLite store's reaches this process alone
    storage: eventsConfig.store?.redis ? storage : undefined,
    changes: scope.notifications.changes,
    logger,
  });
  eventRegistry.streams = streams;
  await streams.start();
  scope.onDispose(() => streams.stop());
  if (!streams.isRelayed) logger.info(describeUnrelayedStreams(scope, eventsConfig));
  eventRegistry.enableDeliveryMode('push');
  await scope.registryFlows(EventStreamFlow);
}

/** Register the scope's events and their flows. Resolves to `undefined` with `events.enabled: false`. */
export async function registerEventCapabilities(
  args: RegisterEventCapabilitiesArgs,
): Promise<EventCapabilitiesResult | undefined> {
  const { providers, owner, eventsList, eventProviders, logger } = args;
  const eventsConfig = eventsConfigSchema.parse(args.eventsConfig ?? {});

  if (eventsConfig.enabled === false) {
    logger.warn(
      `Events are disabled (events.enabled: false), so the ${eventsList.length} event(s) apps declare are not served. ` +
        'Remove events.enabled: false to serve them.',
    );
    return undefined;
  }

  const scope = providers.getActiveScope();
  const eventRegistry = new EventRegistry(providers, eventsList, owner, eventsConfig, eventProviders);
  await eventRegistry.ready;
  assertEventAuthorities(scope, eventRegistry.getEvents());
  if (args.channelsEnabled === false) ignoreChannelOption(eventRegistry, logger);
  describeEventChannels(scope, eventRegistry, logger);

  const publisher = new ScopeEventPublisher(scope, eventRegistry);
  eventRegistry.publisher = publisher;
  eventRegistry.metrics = createEventMetrics(scope.metadata.metrics);
  providers.injectProvider({
    provide: EVENT_PUBLISHER,
    value: publisher,
    metadata: {
      id: 'frontmcp-event-publisher',
      name: 'EventPublisher',
      scope: ProviderScope.GLOBAL,
      description: 'Publishes the events of the server to their subscribers.',
    },
  });

  await scope.registryFlows(ListEventsFlow, EventPublishFlow);

  let storage: NamespacedStorage | undefined;
  if (eventsConfig.webhook.enabled && canIdentifyCallers(scope)) {
    storage = await enableWebhookDelivery(scope, eventRegistry, eventsConfig, logger);
  } else if (eventsConfig.webhook.enabled) {
    logger.warn(
      'Webhook event delivery is off: the server runs in public auth mode, so a subscription would have no owner. ' +
        'Configure an auth mode that signs callers in to deliver events by webhook.',
    );
  }
  const pushes = eventsConfig.push.enabled && canHoldStreams(scope);
  const buffer = eventsConfig.poll.enabled || pushes ? new EventBuffer(eventsConfig.buffer) : undefined;
  eventRegistry.buffer = buffer;
  if (eventsConfig.poll.enabled) await enablePollDelivery(scope, eventRegistry, eventsConfig, logger);
  if (buffer && pushes) await enableStreamDelivery(scope, eventRegistry, buffer, eventsConfig, storage, logger);

  if (eventsConfig.publishEndpoint.enabled) {
    await enablePublishEndpoint({
      scope,
      eventRegistry,
      identifiesCallers: canIdentifyCallers(scope),
      keyPrefix: storeKeyPrefixOf(scope, eventsConfig),
      logger,
    });
  }

  logger.info(`Event system initialized: ${eventRegistry.getEvents().length} event(s)`);
  return { eventRegistry };
}
