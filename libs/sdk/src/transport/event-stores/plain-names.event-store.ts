import {
  WebStandardStreamableHTTPServerTransport,
  type EventId,
  type JSONRPCMessage,
  type StreamId,
} from '@frontmcp/protocol';

import type { EventStoreWithLookup } from './session-scoped.event-store';

/** The name of the stream of a session's GET request in every store. */
const GET_STREAM: StreamId = '_GET_stream';

/** The name that the MCP SDK's transport stores that stream under, asked of a transport that serves nobody. */
async function sdkNameOfGetStream(sessionId: string): Promise<StreamId> {
  let name = GET_STREAM;
  const eventStore = { storeEvent: async (streamId: StreamId) => (name = streamId), replayEventsAfter: async () => '' };
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => sessionId, eventStore });
  transport.sessionId = sessionId;
  await transport.send({ jsonrpc: '2.0', method: 'notifications/message' });
  return name;
}

/**
 * A session's event store for the MCP SDK's transport, which puts a part made of the session id before the name of each
 * stream, and gives the stream of the GET request a name of its own. A stored event keeps the plain name instead,
 * because {@link createSessionScopedEventStore} keeps the sessions apart: so a client can resume a stream on every
 * FrontMCP release that shares the store. After an event the session does not have, as after a restart that emptied the
 * store, the client gets what a GET request without an event gets: the session's stream from now on, and nothing again.
 *
 * @param store - the store of this session.
 * @param sessionId - the session id that the transport has.
 */
export function createPlainNamesEventStore(store: EventStoreWithLookup, sessionId: string): EventStoreWithLookup {
  let asked: Promise<StreamId> | undefined;
  const names = async () => {
    const getStream = await (asked ??= sdkNameOfGetStream(sessionId));
    return { getStream, prefix: getStream.slice(0, getStream.lastIndexOf('-') + 1) };
  };
  const toPlain = async (streamId: StreamId): Promise<StreamId> => {
    const { getStream, prefix } = await names();
    if (streamId === getStream) return GET_STREAM;
    return streamId.startsWith(prefix) ? streamId.slice(prefix.length) : streamId;
  };
  const toSdk = async (plain: StreamId): Promise<StreamId> => {
    const { getStream, prefix } = await names();
    return plain === GET_STREAM ? getStream : `${prefix}${plain}`;
  };

  return {
    async storeEvent(streamId: StreamId, message: JSONRPCMessage): Promise<EventId> {
      return store.storeEvent(await toPlain(streamId), message);
    },
    async getStreamIdForEventId(eventId: EventId): Promise<StreamId | undefined> {
      const plain = await store.getStreamIdForEventId?.(eventId);
      return toSdk(plain ?? GET_STREAM);
    },
    async replayEventsAfter(lastEventId, options): Promise<StreamId> {
      const isKnown = (await store.getStreamIdForEventId?.(lastEventId)) !== undefined;
      return toSdk(isKnown ? await store.replayEventsAfter(lastEventId, options) : GET_STREAM);
    },
  };
}
