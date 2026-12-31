import type { AIPlatformType } from '@frontmcp/auth';
import { EVENTS_METHODS, type AuthInfo, type EventDeliveryMode } from '@frontmcp/protocol';

import { type ScopeEntry } from '../common';
import { answerWithoutSubscription, callerPlatformOf, EVENT_DIALECTS, resolveEventDialect } from './event-dialect';
import { assertEventAuthorities, eventReaderOf, offeredEventOf, webhookOwnerOf } from './event-gates';
import type EventRegistry from './event.registry';

const MODE_OF: Readonly<Record<string, EventDeliveryMode>> = {
  [EVENTS_METHODS.poll]: 'poll',
  [EVENTS_METHODS.stream]: 'push',
  [EVENTS_METHODS.subscribe]: 'webhook',
  [EVENTS_METHODS.unsubscribe]: 'webhook',
};

/** An events request, before a flow has read it. */
export interface NamedEventRequest {
  method: string;
  name: string;
  arguments: Record<string, unknown>;
  ctx: { authInfo?: Partial<AuthInfo>; surface?: unknown };
  platform: AIPlatformType | undefined;
}

/**
 * What a caller is answered who may not use the event a request names: the refusal its flow gives before it reads the
 * arguments, or an empty result without one. Undefined for a caller who may.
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
    const event = offeredEventOf(events, name, MODE_OF[method], ctx, errorCodes);
    if (MODE_OF[method] === 'webhook') webhookOwnerOf(scope, authInfo, name, errorCodes);
    else eventReaderOf(scope, authInfo, name, errorCodes);
    await assertEventAuthorities(scope, event, authInfo, args, errorCodes);
    return undefined;
  } catch (refusal) {
    if (method !== EVENTS_METHODS.unsubscribe) return { refusal: refusal as Error };
  }
  try {
    // An unsubscribe looks for a subscription of its caller, whether or not there is such an event
    webhookOwnerOf(scope, authInfo, name, errorCodes);
    answerWithoutSubscription(dialect, name);
    return {};
  } catch (refusal) {
    return { refusal: refusal as Error };
  }
}
