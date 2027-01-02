/**
 * `subscriptions/listen` — protocol 2026-07-28, SEP-2575.
 *
 * Replaces the standalone HTTP GET stream and the
 * `resources/subscribe` / `resources/unsubscribe` RPC pair with ONE long-lived
 * POST-response stream. Two rules shape the implementation:
 *
 * - **Opt-in only.** The server MUST NOT push a notification type the client
 *   did not name in the request's filter.
 * - **Acknowledge first.** The acknowledgement MUST be the first message
 *   carrying the subscription's id, so a client never sees a change
 *   notification before it knows which of its requests was honored.
 *
 * The stream is produced as an `AsyncIterable<Uint8Array>` of SSE frames rather
 * than by writing to a runtime-specific response object, so the same code
 * renders on Node and on a Web `Response` body.
 */
import { MCP_20260728_META, SUBSCRIPTIONS_ACKNOWLEDGED_METHOD, type SubscriptionFilter } from '@frontmcp/protocol';

import { CHANNEL_NOTIFICATION_METHOD } from '../../channel/channel.utils';
import type { ListChangedKind } from '../../common/interfaces/flow.interface';
import { StreamNotReadError } from '../../errors/transport.errors';
import type { ChangeListener } from '../../notification/change-hub';
import type { SessionCaller } from '../../notification/notification.service';
import { type Scope } from '../../scope';
import { announcesListChangeNow } from '../../surface/list-change-batch';
import type { TaskRecord } from '../../task/task.types';
import { mcpRefusal } from '../mcp-refusal';
import { DEFAULT_STREAM_HEARTBEAT_MS } from '../stream-keep-alive';
import { piecesOf, streamLimitsOf, UnsentMessages, type StreamLimits } from '../stream-limits';
import { MAX_LISTEN_STREAMS } from './listen-streams';
import { watchTask } from './task-watch';
import { taskToWire20260728 } from './tasks-extension';

/** Whether a listener may be told of an update: its credentials unexpired both before and after the async check. */
export async function listenerMayReceive(isExpired: () => boolean, mayRead: () => Promise<boolean>): Promise<boolean> {
  if (isExpired()) return false;
  return (await mayRead()) && !isExpired();
}

export interface SubscriptionStreamOptions {
  scope: Scope;
  /** JSON-RPC id of the `subscriptions/listen` request; doubles as the stream id. */
  subscriptionId: string | number;
  /** Notification types the client asked for. */
  requested: SubscriptionFilter;
  /**
   * The channels whose `notifications/claude/channel` the stream carries: those the `channels:list`
   * flow returns when the request's client capabilities include `experimental['claude/channel']`.
   */
  channels?: readonly string[];
  /** The caller's tasks among the requested ones, which the stream tells of. */
  tasks?: { owner: string; records: readonly TaskRecord[] };
  /** Who opened the stream: a channel message whose audience does not name this caller is not sent on it. */
  caller?: SessionCaller;
  /** Fires when the client disconnects so the registry listeners are released. */
  signal?: AbortSignal;
  /**
   * Whether the stream may be told of an update to `uri`, under the acknowledged `watchedUri` (the longest that
   * matches), asked again for each update, so a caller that lost access stops hearing of it. Without it, all are sent.
   */
  mayReceiveUpdate?: (uri: string, watchedUri: string) => Promise<boolean>;
  /** Asked before each notification is sent, for a caller whose access can end early; the stream ends once it says no. */
  mayGoOn?: () => Promise<boolean>;
  /** Whose share of the hub's connections the stream uses, where streams are open in many places. */
  holder?: string;
  /** How long the stream stays quiet before it sends a bare SSE comment (`transport.sse.heartbeatMs`); `0` sends none. */
  keepAliveMs?: number;
  /** What the stream keeps for a client that does not read it (`transport.sse`). @default the defaults of `transport.sse` */
  limits?: StreamLimits;
  /** When the caller's credentials expire, in epoch milliseconds: the stream sends nothing after it and ends then. */
  endsAt?: number;
  /** Called once when the stream ends, whichever side ends it. */
  onEnd?: () => void;
}

/**
 * Narrow the client's filter to what this scope can actually deliver.
 *
 * A server that has no prompts cannot honor `promptsListChanged`; the spec says
 * to omit it from the acknowledgement rather than accept and stay silent, so
 * the client knows not to wait for it.
 */
export function resolveAcknowledgedFilter(scope: Scope, requested: SubscriptionFilter): SubscriptionFilter {
  const acknowledged: SubscriptionFilter = {};

  if (requested.toolsListChanged && scope.tools.getCapabilities().tools?.listChanged) {
    acknowledged.toolsListChanged = true;
  }
  if (requested.promptsListChanged && scope.prompts.getCapabilities().prompts?.listChanged) {
    acknowledged.promptsListChanged = true;
  }
  if (requested.resourcesListChanged && scope.resources.getCapabilities().resources?.listChanged) {
    acknowledged.resourcesListChanged = true;
  }
  if (requested.resourceSubscriptions && requested.resourceSubscriptions.length > 0) {
    acknowledged.resourceSubscriptions = [...requested.resourceSubscriptions];
  }

  return acknowledged;
}

const encoder = new TextEncoder();

/**
 * Serialize one JSON-RPC message as an SSE `message` event.
 *
 * Emitted as bytes so the same iterable feeds the Node writer and a Web
 * `Response` body without a per-runtime conversion step.
 */
function frame(message: unknown): Uint8Array {
  return encoder.encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
}

/** The error that ends a stream its client does not read: the answer to the `subscriptions/listen` request. */
function unreadErrorFrame(id: string | number): Uint8Array {
  return frame(mcpRefusal(new StreamNotReadError(), { id }).body);
}

/** A bare SSE comment — ignored by clients, keeps intermediaries from timing out. */
const KEEPALIVE_FRAME = encoder.encode(':\n\n');

/** The longest delay a timer keeps. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Build the SSE body for a `subscriptions/listen` request.
 *
 * Returns the acknowledged filter alongside the stream so the caller can log or
 * assert on it without consuming the stream.
 */
export function createSubscriptionStream(options: SubscriptionStreamOptions): {
  acknowledged: SubscriptionFilter;
  stream: AsyncIterable<Uint8Array>;
  /** False when the caller has as many streams open, in all places together, as it may. */
  opened: Promise<boolean>;
} {
  const { scope, subscriptionId, requested, channels, tasks, caller, signal, mayReceiveUpdate, mayGoOn, endsAt } =
    options;
  const keepAliveMs = options.keepAliveMs ?? DEFAULT_STREAM_HEARTBEAT_MS;
  const acknowledged = resolveAcknowledgedFilter(scope, requested);
  if (tasks?.records.length) acknowledged.taskIds = tasks.records.map(({ taskId }) => taskId);

  const meta = { [MCP_20260728_META.subscriptionId]: subscriptionId };
  const queue: Uint8Array[] = [];
  let notify: (() => void) | undefined;
  let closed = false;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const hasExpired = (): boolean => endsAt !== undefined && Date.now() >= endsAt;

  const push = (method: string, params: Record<string, unknown> = {}): void => {
    if (closed || hasExpired()) return;
    const next = frame({ jsonrpc: '2.0', method, params: { ...params, _meta: meta } });
    if (!unsent.add(next.byteLength)) return endUnread();
    queue.push(next);
    notify?.();
  };
  // The client does not read: what waits for it is let go, and the stream ends with the error that answers its request
  const endUnread = (): void => {
    queue.splice(0, queue.length, unreadErrorFrame(subscriptionId));
    cleanup();
  };
  const unsent = new UnsentMessages(options.limits ?? streamLimitsOf(undefined), endUnread);
  const pushListChanged = (kind: ListChangedKind): void => {
    if (announcesListChangeNow(scope, kind)) push(`notifications/${kind}/list_changed`);
  };

  const unsubscribes: Array<() => void> = options.onEnd ? [options.onEnd] : [];

  if (acknowledged.toolsListChanged) {
    unsubscribes.push(scope.tools.subscribe({}, () => pushListChanged('tools')));
  }
  if (acknowledged.promptsListChanged) {
    unsubscribes.push(scope.prompts.subscribe({}, () => pushListChanged('prompts')));
  }

  const watchedUris = new Set(acknowledged.resourceSubscriptions ?? []);
  const counted: string[] = [];
  const unwatchCounted = () => {
    for (const uri of counted.splice(0)) scope.resources.unwatchUri(uri, 'prefix');
  };
  try {
    for (const uri of watchedUris) {
      counted.push(uri);
      scope.resources.watchUri(uri, 'prefix');
    }
  } catch (error) {
    unwatchCounted();
    throw error;
  }
  unsubscribes.push(unwatchCounted);
  const pushUpdated = (uri: string): void => {
    // A subscription is on a URI prefix, so a sub-resource update counts once the caller may receive it.
    const watchedUri = [...watchedUris]
      .filter((watched) => uri.startsWith(watched))
      .sort((longer, shorter) => shorter.length - longer.length)[0];
    if (watchedUri === undefined) return;
    void (mayReceiveUpdate?.(uri, watchedUri) ?? Promise.resolve(true)).then(
      (allowed) => allowed && push('notifications/resources/updated', { uri }),
      () => undefined,
    );
  };
  let elsewhere: ChangeListener | undefined;
  if (acknowledged.resourcesListChanged || watchedUris.size > 0) {
    unsubscribes.push(
      scope.resources.subscribe({}, (event) => {
        const updatedUri = (event as { updatedUri?: unknown }).updatedUri;
        if (event.kind === 'updated') {
          if (typeof updatedUri === 'string') pushUpdated(updatedUri);
          return;
        }
        if (acknowledged.resourcesListChanged) {
          pushListChanged('resources');
        }
      }),
    );
    const share = { holder: options.holder ?? '', max: MAX_LISTEN_STREAMS };
    elsewhere = scope.notifications.changes?.listen(share, (change, isOwn) => {
      if (change.kind === 'resource' && !isOwn) pushUpdated(change.uri);
      if (change.kind === 'resource-list' && acknowledged.resourcesListChanged) {
        push('notifications/resources/list_changed');
      }
    });
    if (elsewhere) unsubscribes.push(elsewhere.stop);
  }

  if (channels && channels.length > 0 && scope.channelNotifications) {
    unsubscribes.push(
      scope.channelNotifications.listen(
        channels,
        (content, meta) => push(CHANNEL_NOTIFICATION_METHOD, { content, meta }),
        caller,
      ),
    );
  }

  if (tasks && scope.taskStore) {
    for (const record of tasks.records) {
      const onState = (state: TaskRecord) => push('notifications/tasks', taskToWire20260728(state));
      unsubscribes.push(watchTask(scope.taskStore, tasks.owner, record, onState));
    }
  }

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    clearTimeout(expiryTimer);
    unsent.clear();
    for (const unsubscribe of unsubscribes) {
      try {
        unsubscribe();
      } catch {
        // A listener that is already detached is not an error worth surfacing.
      }
    }
    notify?.();
  };

  const endAtExpiry = (): void => {
    const left = (endsAt ?? 0) - Date.now();
    expiryTimer = left > MAX_TIMER_MS ? setTimeout(endAtExpiry, MAX_TIMER_MS) : setTimeout(cleanup, Math.max(left, 0));
    expiryTimer.unref?.();
  };

  if (signal?.aborted) cleanup();
  else signal?.addEventListener('abort', cleanup, { once: true });
  if (endsAt !== undefined && !closed) endAtExpiry();

  async function* generate(): AsyncGenerator<Uint8Array, void, undefined> {
    try {
      // MUST be the first message carrying this subscription's id.
      yield frame({
        jsonrpc: '2.0',
        method: SUBSCRIPTIONS_ACKNOWLEDGED_METHOD,
        params: {
          notifications: acknowledged,
          _meta: meta,
        },
      });

      for (;;) {
        while (queue.length > 0 && !hasExpired()) {
          if (mayGoOn && !(await mayGoOn())) return;
          if (hasExpired()) break;
          for (const piece of piecesOf(queue.shift() as Uint8Array)) {
            if (hasExpired()) return;
            yield piece;
            unsent.take(piece.byteLength);
          }
        }

        if (closed || signal?.aborted) break;

        const woke = await new Promise<boolean>((resolve) => {
          const timer =
            keepAliveMs > 0
              ? setTimeout(() => {
                  notify = undefined;
                  resolve(false);
                }, keepAliveMs)
              : undefined;
          notify = () => {
            clearTimeout(timer);
            notify = undefined;
            resolve(true);
          };
        });

        // Timed out with nothing queued — emit an SSE comment so intermediaries
        // and idle timeouts don't tear down a healthy but quiet stream.
        if (!woke && !closed && !signal?.aborted) yield KEEPALIVE_FRAME;
      }
    } finally {
      cleanup();
    }
  }

  // A reader that stops releases the listeners at once. The generator's own return() waits behind the read in
  // progress, which with keep-alives off only the next update ends: a web response's cancel would leave them on.
  const frames = generate();
  const stream: AsyncIterableIterator<Uint8Array> = {
    next: () => frames.next(),
    return: (value?: unknown) => {
      cleanup();
      return frames.return(value as undefined);
    },
    throw: (error?: unknown) => {
      cleanup();
      return frames.throw(error);
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
  return { acknowledged, stream, opened: elsewhere?.connected ?? Promise.resolve(true) };
}
