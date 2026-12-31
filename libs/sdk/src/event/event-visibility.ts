import type { AIPlatformType } from '@frontmcp/auth';
import { EVENTS_METHODS, type AuthInfo } from '@frontmcp/protocol';

import { type EventEntry, type ScopeEntry } from '../common';
import { callerPlatformOf, EVENT_DIALECTS, resolveEventDialect } from './event-dialect';
import {
  assertEventAuthorities,
  assertEventAvailable,
  assertWebhookOffered,
  eventReaderOf,
  namedEventOf,
  offeredEventOf,
  webhookOwnerOf,
} from './event-gates';
import type EventRegistry from './event.registry';

/** An events request, before a flow has read it. */
export interface NamedEventRequest {
  method: string;
  name: string;
  arguments: Record<string, unknown>;
  ctx: { authInfo?: Partial<AuthInfo>; surface?: unknown };
  platform: AIPlatformType | undefined;
}

/**
 * The refusal of a caller who may not use the event a request names, as its flow gives it before it reads the arguments;
 * undefined for a caller who may. An unsubscribe has no refusal but runs: it looks for a subscription of its caller,
 * whether or not there is such an event.
 */
export async function answerOfUnusableEvent(
  scope: ScopeEntry,
  events: EventRegistry,
  { method, name, arguments: args, ctx, platform }: NamedEventRequest,
): Promise<{ refusal?: Error } | undefined> {
  const authInfo = ctx.authInfo ?? {};
  const dialect = resolveEventDialect(events.config.compat, callerPlatformOf(scope, authInfo, platform));
  const { errorCodes } = EVENT_DIALECTS[dialect];
  try {
    let event: EventEntry;
    if (method === EVENTS_METHODS.poll || method === EVENTS_METHODS.stream) {
      event = offeredEventOf(events, name, method === EVENTS_METHODS.poll ? 'poll' : 'push', ctx, errorCodes);
      eventReaderOf(scope, authInfo, name, errorCodes);
    } else {
      event = namedEventOf(events, name, errorCodes);
      assertEventAvailable(event, ctx, errorCodes);
      assertWebhookOffered(events, event, 'webhook', errorCodes);
      webhookOwnerOf(scope, authInfo, name, errorCodes);
    }
    await assertEventAuthorities(scope, event, authInfo, args, errorCodes);
    return undefined;
  } catch (refusal) {
    return method === EVENTS_METHODS.unsubscribe ? {} : { refusal: refusal as Error };
  }
}
