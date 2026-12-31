import { isPublicMode } from '@frontmcp/auth/schemas';
import { internalZ as z } from '@frontmcp/lazy-zod';
import type { AuthInfo, EventDeliveryMode } from '@frontmcp/protocol';
import { canonicalJson, sha256Hex } from '@frontmcp/utils';

import { appIdOfEntry, isAppGranted } from '../auth/app-grant';
import { argumentsAsParsed } from '../builtin/authorities/authorities-input';
import {
  type EventContext,
  type EventEntry,
  type EventSubscriber,
  type EventSubscriptionRef,
  type ScopeEntry,
} from '../common';
import { callSurfaceOf, isOfferedOnSurface } from '../common/availability';
import {
  EventForbiddenError,
  EventNotFoundError,
  EventProtocolError,
  EventUnsupportedError,
  InvalidInputError,
  isPublicError,
  type EventErrorCodes,
} from '../errors';
import { STATELESS_SESSION_ID } from '../transport/transport.types';
import { eventSubscriberOf, type EventSubscriberIdentity } from './event-subscriber';
import type EventRegistry from './event.registry';

/** Who polls or streams an event: a signed-in caller, or the anonymous callers of a public server together. */
export interface EventReader {
  /** The owner's key; undefined for anonymous callers, who share one subscription per event and arguments. */
  principalKey: string | undefined;
  /**
   * Whose share of streams and poll leases the reader uses: the share of the session the server verified for an
   * anonymous caller; unset, the owner's (`principalKey`), and for an anonymous caller without a verified session
   * (a stateless request) one share with the others.
   */
  quotaKey?: string;
  subscriber: EventSubscriber;
}

/** The event a request names. */
export function namedEventOf(events: EventRegistry, eventName: string, codes: EventErrorCodes): EventEntry {
  const event = events.findByName(eventName);
  if (!event) throw new EventNotFoundError(codes, 'event', eventName);
  return event;
}

/** Answer an event `availableWhen.surface` keeps from the caller's surface as an unknown one. */
export function assertEventAvailable(event: EventEntry, requestContext: unknown, codes: EventErrorCodes): void {
  if (!isOfferedOnSurface(event.metadata.availableWhen, callSurfaceOf(requestContext))) {
    throw new EventNotFoundError(codes, 'event', event.name);
  }
}

/** Refuse a delivery mode other than webhook to an `events/subscribe`, and an event that is not offered by webhook. */
export function assertWebhookOffered(
  events: EventRegistry,
  event: EventEntry,
  requestedMode: string,
  codes: EventErrorCodes,
): void {
  const subscribableModes = events.deliveryModesOf(event).filter((mode) => mode === 'webhook');
  if (requestedMode !== 'webhook' || subscribableModes.length === 0) {
    throw new EventUnsupportedError(codes, 'deliveryMode', requestedMode, subscribableModes);
  }
}

/** The event a poll or a stream names, when the caller's surface is offered it in `mode`. */
export function offeredEventOf(
  events: EventRegistry,
  eventName: string,
  mode: Exclude<EventDeliveryMode, 'webhook'>,
  requestContext: unknown,
  codes: EventErrorCodes,
): EventEntry {
  const event = namedEventOf(events, eventName, codes);
  assertEventAvailable(event, requestContext, codes);
  const offeredModes = events.deliveryModesOf(event);
  if (!offeredModes.includes(mode)) throw new EventUnsupportedError(codes, 'deliveryMode', mode, offeredModes);
  return event;
}

/** The reader of a poll or a stream: anonymous callers are readers on a server in public auth mode only. */
export function eventReaderOf(
  scope: ScopeEntry,
  authInfo: Partial<AuthInfo>,
  eventName: string,
  codes: EventErrorCodes,
): EventReader {
  const owner = eventSubscriberOf(authInfo, scope.authoritiesContextBuilder);
  if (owner) return owner;
  const authOptions = scope.auth?.options;
  if (authOptions !== undefined && !isPublicMode(authOptions)) {
    throw new EventForbiddenError(codes, eventName, 'this server needs a signed-in caller');
  }
  const sessionId = verifiedSessionOf(authInfo);
  const quotaKey = sessionId ? `session:${sessionId}` : undefined;
  // A new object for each request: the event's methods get it, and a change one makes stays with that request
  const subscriber: EventSubscriber = { sub: '', roles: [], permissions: [], scopes: [], claims: {} };
  return { principalKey: undefined, ...(quotaKey && { quotaKey }), subscriber };
}

/** The owner of a webhook subscription: an anonymous caller has none. */
export function webhookOwnerOf(
  scope: ScopeEntry,
  authInfo: Partial<AuthInfo>,
  eventName: string,
  codes: EventErrorCodes,
): EventSubscriberIdentity {
  const owner = eventSubscriberOf(authInfo, scope.authoritiesContextBuilder);
  if (!owner) throw new EventForbiddenError(codes, eventName, 'a webhook subscription needs a signed-in caller');
  return owner;
}

/** The session the server verified for the request (`authInfo.extra.sessionId`); a stateless request has none. */
function verifiedSessionOf(authInfo: Partial<AuthInfo>): string | undefined {
  const recorded = authInfo.extra?.['sessionId'];
  return typeof recorded === 'string' && recorded !== '' && recorded !== STATELESS_SESSION_ID ? recorded : undefined;
}

/**
 * Refuse a caller whose token was not granted the event's app, or whom the event's `authorities` do not allow, with the
 * parsed arguments as the rule's input.
 */
export async function assertEventAuthorities(
  scope: ScopeEntry,
  event: EventEntry,
  authInfo: Partial<AuthInfo>,
  args: Record<string, unknown>,
  codes: EventErrorCodes,
): Promise<void> {
  const appId = appIdOfEntry(scope, event);
  if (!isAppGranted(scope, appId, authInfo)) {
    throw new EventForbiddenError(codes, event.name, `the token is not authorized for the app "${appId}"`);
  }
  const engine = scope.authoritiesEngine;
  const contextBuilder = scope.authoritiesContextBuilder;
  const authorities = event.getAuthorities();
  if (!engine || !contextBuilder || !authorities) return;
  const input = await argumentsAsParsed(() => event.parseArguments(args), args);
  const result = await engine.evaluate(authorities, contextBuilder.build(authInfo as never, input));
  if (!result.granted) throw new EventForbiddenError(codes, event.name, result.deniedBy ?? 'policy denied');
}

/** The arguments of a request as the event's `inputSchema` parses them. */
export function parsedEventArguments(
  event: EventEntry,
  args: Record<string, unknown> | undefined,
): Record<string, unknown> {
  try {
    return event.parseArguments(args ?? {});
  } catch (error) {
    throw new InvalidInputError(
      'Invalid subscription arguments',
      error instanceof z.ZodError ? error.issues : undefined,
    );
  }
}

/** Run the event's own `authorize()`: whatever it throws refuses the reader. */
export async function assertEventAuthorizes(
  context: EventContext,
  eventName: string,
  args: Record<string, unknown>,
  subscriber: EventSubscriber,
  codes: EventErrorCodes,
): Promise<void> {
  try {
    await context.authorize?.(args, subscriber);
  } catch (error) {
    if (error instanceof EventProtocolError) throw error;
    const reason = isPublicError(error) ? error.getPublicMessage() : 'the event refused it';
    throw new EventForbiddenError(codes, eventName, reason);
  }
}

/** The subscription a poll or a stream stands for: one per reader, mode, event and arguments. */
export function readerSubscriptionOf(
  reader: EventReader,
  mode: 'poll' | 'push',
  eventName: string,
  args: Record<string, unknown>,
): EventSubscriptionRef {
  const key = canonicalJson({ principalKey: reader.principalKey ?? null, mode, name: eventName, arguments: args });
  return { id: `sub_${sha256Hex(key).slice(0, 32)}`, name: eventName, mode, subscriber: reader.subscriber };
}
