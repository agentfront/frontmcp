// file: libs/sdk/src/channel/sources/app-event.source.ts

import { heldTurn, runRequestExclusive } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../common';
import type { ChannelInstance } from '../channel.instance';

type EventHandler = (payload: unknown) => void;

/** How a handler listens: a `trusted` one runs inside the server and also hears events meant for some owners only. */
export interface ChannelEventHandlerOptions {
  trusted?: boolean;
}

/** How an event is emitted: `forSomeOwners` reaches trusted handlers only, never a channel that tells every session. */
export interface ChannelEventEmitOptions {
  forSomeOwners?: boolean;
}

/**
 * In-process event bus for app-event channel sources.
 *
 * Applications can emit events to this bus, and channels subscribed
 * to matching event names will receive them and push notifications.
 *
 * @example
 * ```typescript
 * // In your application code:
 * const eventBus = scope.channelEventBus;
 * eventBus.emit('error', { message: 'Connection failed', level: 'critical' });
 * eventBus.emit('deploy', { version: '1.2.3', status: 'success' });
 * ```
 */
export class ChannelEventBus {
  private readonly handlers = new Map<string, Set<EventHandler>>();
  private readonly trustedHandlers = new WeakSet<EventHandler>();
  private readonly logger: FrontMcpLogger;
  /** The turns taken for events, see {@link startInOwnTurn}. */
  private readonly eventTurns = new WeakSet<object>();
  /**
   * Whether the event the handlers are called for now was emitted while a request held the turn, for a handler that
   * takes one. Read it before the handler's first `await`.
   * @internal
   */
  isEmittedInTurn = false;

  constructor(logger: FrontMcpLogger) {
    this.logger = logger.child('ChannelEventBus');
  }

  /**
   * Subscribe to events of a specific name.
   *
   * @param event - The event name to subscribe to
   * @param handler - The handler function called with the event payload
   * @returns Unsubscribe function
   */
  on(event: string, handler: EventHandler, options: ChannelEventHandlerOptions = {}): () => void {
    if (options.trusted) this.trustedHandlers.add(handler);
    let handlers = this.handlers.get(event);
    if (!handlers) {
      handlers = new Set();
      this.handlers.set(event, handlers);
    }
    handlers.add(handler);

    return () => {
      handlers!.delete(handler);
      // Only remove the map entry if the set reference hasn't been replaced
      if (handlers!.size === 0 && this.handlers.get(event) === handlers) {
        this.handlers.delete(event);
      }
    };
  }

  /**
   * Emit an event to all subscribed handlers.
   *
   * @param event - The event name
   * @param payload - The event payload
   */
  emit(event: string, payload: unknown, options: ChannelEventEmitOptions = {}): void {
    const handlers = this.handlers.get(event);
    if (!handlers || handlers.size === 0) {
      this.logger.verbose(`No handlers for event "${event}"`);
      return;
    }

    this.logger.verbose(`Emitting event "${event}" to ${handlers.size} handler(s)`);

    // Asked once for all handlers, since the first of them may take a turn
    const turn = heldTurn();
    const isInTurn = turn !== undefined && !this.eventTurns.has(turn);
    for (const handler of handlers) {
      if (options.forSomeOwners && !this.trustedHandlers.has(handler)) continue;
      this.isEmittedInTurn = isInTurn;
      try {
        handler(payload);
      } catch (err) {
        this.logger.error(`Handler error for event "${event}"`, { error: err });
      }
    }
  }

  /**
   * Runs work for an event in a turn of its own. An event emitted while that turn lasts is not one of a request.
   * @internal
   */
  startInOwnTurn<R>(work: () => Promise<R>): Promise<R> {
    const noteTurn = () => {
      const turn = heldTurn();
      if (turn) this.eventTurns.add(turn);
    };
    const isFree = heldTurn() === undefined;
    const started = runRequestExclusive(() => {
      noteTurn();
      return work();
    });
    // A free turn is taken at once, and the work starts a moment later
    if (isFree) noteTurn();
    return started;
  }

  /**
   * Remove all handlers.
   */
  clear(): void {
    this.handlers.clear();
  }

  /**
   * Get the number of registered event types.
   */
  get eventCount(): number {
    return this.handlers.size;
  }
}

/**
 * Wires an app-event channel source to the ChannelEventBus. An event that code of a request emits is handled in that
 * request's turn, since the request may go on beside it; one that nobody's request emits takes a turn of its own.
 *
 * @param channel - The channel instance to push notifications to
 * @param eventName - The event name to subscribe to
 * @param eventBus - The event bus instance
 * @param logger - Logger instance
 * @returns Unsubscribe function
 */
export function wireAppEventSource(
  channel: ChannelInstance,
  eventName: string,
  eventBus: ChannelEventBus,
  logger: FrontMcpLogger,
): () => void {
  return eventBus.on(eventName, (payload) => {
    logger.verbose(`App event "${eventName}" received for channel "${channel.name}"`);

    const handle = () => channel.handleEvent(payload);
    (eventBus.isEmittedInTurn ? handle() : eventBus.startInOwnTurn(handle)).catch((err) => {
      logger.error(`Failed to handle app event "${eventName}" in channel "${channel.name}"`, { error: err });
    });
  });
}
