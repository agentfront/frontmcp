import { type McpServer, type RequestId, type Transport } from '@frontmcp/protocol';
import { createRequestStore } from '@frontmcp/utils';

/** By the transport in its auth info, the connection a request came on. A tool can read that auth info. */
const connections = new WeakMap<object, McpServer>();

/** Note the connection the requests with this transport in their auth info come on, and give the transport back. */
export function onConnection<Transport extends object>(transport: Transport, connection: McpServer): Transport {
  connections.set(transport, connection);
  return transport;
}

/**
 * The connection a request came on, by its auth info: a host may give several connections one session id. Undefined for
 * a transport that notes none, whose requests go by the connection that has the session.
 */
export function requestConnectionOf(authInfo: object | undefined): McpServer | undefined {
  const transport = (authInfo as { transport?: unknown } | undefined)?.transport;
  return typeof transport === 'object' && transport !== null ? connections.get(transport) : undefined;
}

/** The request over HTTP that the calling code answers, and the server it came to. */
const answeredRequests = createRequestStore<{ readonly server: McpServer; readonly requestId: RequestId }>();

/** The handler of a server over HTTP: what the code it runs asks the client goes out on the stream of its answer. */
export function askingOnItsStream<Message, Context>(
  server: McpServer,
  handle: (message: Message, context: Context) => unknown,
): (message: Message, context: Context) => unknown {
  return (message, context) => {
    const { requestId } = context as { requestId?: RequestId };
    if (requestId === undefined) return handle(message, context);
    return answeredRequests.run({ server, requestId }, () => handle(message, context));
  };
}

/**
 * The JSON-RPC id of the request the calling code answers, when it came to `server` and its stream reaches the client:
 * what the code asks that client goes out there.
 */
export function runningRequestOn(server: McpServer): RequestId | undefined {
  const request = answeredRequests.getStore();
  // (Not by `requestConnectionOf()`: a second transport of a session asks over the first one, which has its own streams)
  return request?.server === server && hasStreamOf(server.transport, request.requestId) ? request.requestId : undefined;
}

/** Where the MCP SDK's HTTP transport keeps its streams. The one for Node.js wraps the web-standard one. */
interface HttpStreams {
  _webStandardTransport?: HttpStreams;
  _streamMapping?: Map<string, unknown>;
  _requestToStreamMapping?: Map<RequestId, string>;
  _eventStore?: unknown;
}

/**
 * Whether what belongs to a request reaches the client on a stream of its own: it is open, or an event store keeps what
 * is sent for the client, which resumes it. A transport with one stream for everything has none.
 */
function hasStreamOf(transport: object | undefined, requestId: RequestId | undefined): boolean {
  const outer = transport as HttpStreams | undefined;
  const streams = outer?._webStandardTransport ?? outer;
  const streamId = requestId === undefined ? undefined : streams?._requestToStreamMapping?.get(requestId);
  return streamId !== undefined && (!!streams?._eventStore || !!streams?._streamMapping?.has(streamId));
}

/**
 * Have a transport tell the client that a question ended where a stream is open: the request that it belonged to may be
 * answered by then.
 */
export function endingQuestionsOnOpenStream<T extends Pick<Transport, 'send'>>(transport: T): T {
  const { send } = transport;
  transport.send = (message, options) => {
    const isEnd = 'method' in message && message.method === 'notifications/cancelled';
    const isAnswered = isEnd && !hasStreamOf(transport, options?.relatedRequestId);
    return send.call(transport, message, isAnswered ? undefined : options);
  };
  return transport;
}
