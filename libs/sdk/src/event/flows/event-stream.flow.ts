import { resolvePartitionKey } from '@frontmcp/guard';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { StreamEventsRequestSchema, type AuthInfo } from '@frontmcp/protocol';
import { getAsyncContextMode, runOutsideRequest } from '@frontmcp/utils';

import {
  EventEntry,
  Flow,
  FlowBase,
  FlowHooksOf,
  type EventContext,
  type EventSubscriptionRef,
  type FlowPlan,
  type FlowRunOptions,
} from '../../common';
import { buildPartitionContext } from '../../common/utils/guard.utils';
import { followUpRequest } from '../../context/request-owner';
import { EventForbiddenError, EventResourceExhaustedError, type EventErrorCodes } from '../../errors';
import { sessionCallerOf } from '../../notification/notification.service';
import { streamLimitsOf } from '../../transport/stream-limits';
import { callerPlatformOf, EVENT_DIALECTS, resolveEventDialect } from '../event-dialect';
import {
  assertEventAuthorities,
  assertEventAuthorizes,
  eventReaderOf,
  offeredEventOf,
  parsedEventArguments,
  readerSubscriptionOf,
  type EventReader,
} from '../event-gates';
import { reauthorizeSubscriber, streamOwnerCheck } from '../event-reauthorization';
import type EventRegistry from '../event.registry';
import { EventStream } from '../stream/event-stream';
import { type EventStreams } from '../stream/event-streams';
import { assertSubscriptionSize } from '../subscription/event-subscription-size';
import { refusedAccessError } from '../subscription/event-subscription-termination';

const inputSchema = z.object({
  request: StreamEventsRequestSchema,
  ctx: z.unknown(),
  /** The JSON-RPC id of the request: the subscription id of every notification of the stream. */
  requestId: z.union([z.string(), z.number()]),
  /** Aborted when the client cancels the request or disconnects. */
  signal: z.any().optional() as z.ZodType<AbortSignal | undefined>,
});

const outputSchema = z.object({
  stream: z.instanceof(EventStream),
});

const stateSchema = z.object({
  authInfo: z.any() as z.ZodType<Partial<AuthInfo>>,
  dialect: z.enum(['sep-3415', 'sketch']),
  event: z.instanceof(EventEntry),
  reader: z.any() as z.ZodType<EventReader>,
  arguments: z.record(z.string(), z.unknown()),
  context: z.any() as z.ZodType<EventContext>,
  subscription: z.any() as z.ZodType<EventSubscriptionRef>,
  stream: z.instanceof(EventStream),
});

const plan = {
  pre: [
    'parseInput',
    'resolveDialect',
    'findEvent',
    'resolveReader',
    'checkEntryAuthorities',
    'validateArguments',
    'authorize',
  ],
  execute: ['openStream'],
  post: ['buildResult'],
  finalize: ['finalize'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'events:stream': FlowRunOptions<
      EventStreamFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

/** The shortest heartbeat interval a client is granted, unless the server's own is shorter. */
const MIN_HEARTBEAT_MS = 5_000;

/** The interval a client asked for, within bounds: a reader's access is checked again at the heartbeats. */
function grantedHeartbeatMs(suggestedMs: number | undefined, serverMs: number): number {
  return Math.min(Math.max(suggestedMs ?? serverMs, MIN_HEARTBEAT_MS), serverMs);
}

const name = 'events:stream' as const;
const { Stage } = FlowHooksOf<'events:stream'>(name);

/** `events/stream`: open the stream one subscription is pushed on, for as long as its request lives. */
@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'authorized',
})
export default class EventStreamFlow extends FlowBase<typeof name> {
  logger = this.scopeLogger.child('EventStreamFlow');

  /** The event registry of a scope that performs the push mode. */
  private get events(): EventRegistry {
    return this.scope.events as EventRegistry;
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

  /** Pick the dialect a refusal is answered in. */
  @Stage('resolveDialect')
  async resolveDialect() {
    const platform = callerPlatformOf(this.scope, this.state.required.authInfo, this.tryGetContext()?.platformType);
    this.state.set('dialect', resolveEventDialect(this.events.config.compat, platform));
  }

  /** Find the event, offered to the caller's surface in the push mode. */
  @Stage('findEvent')
  async findEvent() {
    const eventName = this.input.request.params.name;
    this.state.set('event', offeredEventOf(this.events, eventName, 'push', this.input.ctx, this.codes));
  }

  /**
   * Name the reader: a signed-in caller, or an anonymous caller of a public server. A caller whose credentials had
   * expired before the request, as those a `connect()` client holds for its life can, is told that no stream opens.
   */
  @Stage('resolveReader')
  async resolveReader() {
    const { authInfo, event } = this.state.required;
    const { expiresAt } = sessionCallerOf(authInfo);
    const startedAt = this.tryGetContext()?.timestamp ?? Date.now();
    if (expiresAt !== undefined && expiresAt * 1000 <= startedAt) {
      throw new EventForbiddenError(this.codes, event.name, "the caller's credentials have expired");
    }
    this.state.set('reader', eventReaderOf(this.scope, authInfo, event.name, this.codes));
  }

  /** Evaluate the event's `authorities` with the request's arguments as input. */
  @Stage('checkEntryAuthorities')
  async checkEntryAuthorities() {
    const { event, authInfo } = this.state.required;
    const sentArguments = this.input.request.params.arguments ?? {};
    await assertEventAuthorities(this.scope, event, authInfo, sentArguments, this.codes);
  }

  /** Parse the arguments with the event's input schema, and name the subscription this stream stands for. */
  @Stage('validateArguments')
  async validateArguments() {
    const { event, reader } = this.state.required;
    const parsedArguments = parsedEventArguments(event, this.input.request.params.arguments);
    this.state.set({
      arguments: parsedArguments,
      subscription: readerSubscriptionOf(reader, 'push', event.name, parsedArguments),
    });
  }

  /** Run the event's own `authorize()` on the context its other methods run on. */
  @Stage('authorize')
  async authorize() {
    const { event, authInfo, reader } = this.state.required;
    const context = event.create(authInfo);
    await assertEventAuthorizes(context, event.name, this.state.required.arguments, reader.subscriber, this.codes);
    this.state.set('context', context);
  }

  /**
   * Open the stream within the caller's limit: `onSubscribe` first, `onUnsubscribe(..., 'closed')` when it ends. What
   * the stream does after this request, it does in follow-up requests of its reader, whoever publishes or ends it.
   */
  @Stage('openStream')
  async openStream() {
    const streams = this.events.streams as EventStreams;
    const { event, context, reader, subscription, authInfo } = this.state.required;
    const { config } = this.events;
    const subscriptionArguments = this.state.required.arguments;
    const { dialect } = this.state.required;
    const inRequest = followUpRequest(this.scope);
    const checkOwner = streamOwnerCheck(this.scope, reader.subscriber, authInfo);
    const { expiresAt } = sessionCallerOf(authInfo);
    const stream = new EventStream({
      requestId: this.input.requestId,
      event,
      context,
      reader,
      subscription,
      arguments: subscriptionArguments,
      cursor: this.input.request.params.cursor,
      maxAgeMs: this.input.request.params.maxAgeMs,
      buffer: context.check ? undefined : streams.replayBuffer(),
      heartbeatMs: grantedHeartbeatMs(this.input.request.params.heartbeatMs, config.push.heartbeatMs),
      limits: streamLimitsOf(this.scope.metadata.transport),
      checkIntervalMs: config.poll.nextPollMs,
      checkMaxEvents: config.poll.maxEvents,
      reauthorizeEveryMs: config.subscriptions.reauthorizeEveryMs,
      reauthorize: () =>
        reauthorizeSubscriber({
          scope: this.scope,
          event,
          subscriber: reader.subscriber,
          arguments: subscriptionArguments,
          authInfo,
        }),
      ...(checkOwner && {
        // Whoever takes the next notification asks too, in a browser after it passed its turn on: no request to leave
        checkOwner: () => (getAsyncContextMode() === 'native' ? runOutsideRequest(checkOwner) : checkOwner()),
      }),
      ...(expiresAt !== undefined && { expiresAt: expiresAt * 1000 }),
      refusalError: (reason) => refusedAccessError(dialect, reason),
      signal: this.input.signal,
      inRequest,
      logger: this.logger,
    });

    if (!streams.reserve(stream)) {
      stream.close();
      throw new EventResourceExhaustedError(this.codes, 'streams', config.subscriptions.maxPerPrincipal);
    }
    try {
      await context.onSubscribe?.(subscriptionArguments, subscription);
    } catch (error) {
      stream.close();
      throw error;
    }
    stream.onClose(() => {
      const warn = (error: unknown) =>
        this.logger.warn(`onUnsubscribe of event "${event.name}" failed for stream ${subscription.id}`, error);
      const unsubscribed = async () => context.onUnsubscribe?.(subscriptionArguments, subscription, 'closed');
      inRequest.start(() => unsubscribed().catch(warn)).catch(warn);
    });
    try {
      const caller = resolvePartitionKey('caller', buildPartitionContext(this.tryGetContext()));
      if (!(await streams.add(stream, caller))) {
        throw new EventResourceExhaustedError(this.codes, 'streams', config.subscriptions.maxPerPrincipal);
      }
      await stream.open();
    } catch (error) {
      stream.close();
      throw error;
    }
    this.state.set('stream', stream);
    this.logger.verbose(`openStream: stream ${subscription.id} opened for event "${event.name}"`);
  }

  /** Answer with the open stream: the transport sends its notifications, then the final frame. */
  @Stage('buildResult')
  async buildResult() {
    this.respond({ stream: this.state.required.stream });
  }

  /** Runs however the open ended, answered or refused, so a hook on it sees every stream request. */
  @Stage('finalize')
  async finalize() {
    this.logger.verbose('finalize');
  }
}
