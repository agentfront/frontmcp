import type { EventSubscriber, ScopeEntry } from '../common';
import type { ChannelAudience } from '../common/metadata/channel.metadata';
import { isInAudience } from '../common/utils/audience.utils';
import { eventSubscriberOf } from '../event/event-subscriber';
import type { SessionCaller } from '../notification/notification.service';

/** Whether a message for `audience` reaches a caller; a caller that is not signed in is reached only by `'everyone'`. */
export function reachesCaller(audience: ChannelAudience | undefined, subscriber: EventSubscriber | undefined): boolean {
  if (audience === undefined || audience === 'everyone') return true;
  return subscriber !== undefined && isInAudience(audience, subscriber);
}

/** The signed-in caller a session or stream was last seen with, as an audience reads it; undefined for an anonymous one. */
export function channelReaderOf(
  scope: Pick<ScopeEntry, 'authoritiesContextBuilder'>,
  caller: SessionCaller | undefined,
): EventSubscriber | undefined {
  const reader = eventSubscriberOf(caller ?? {}, scope.authoritiesContextBuilder)?.subscriber;
  const tenant = caller?.extra?.tenant;
  return reader && reader.tenantId === undefined && tenant !== undefined ? { ...reader, tenantId: tenant } : reader;
}
