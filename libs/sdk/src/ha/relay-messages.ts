/**
 * Messages carried on a node's HA relay channel (`{redisKeyPrefix}notify:{nodeId}`).
 *
 * Every node subscribes to its own channel. Other nodes publish to it to deliver
 * a notification to a session it owns, ask it to destroy one (and hear back on
 * their own channel once it did), or relay an HTTP request for one of its
 * sessions and receive the response back on their own channel.
 */

/** A notification for a session owned by the receiving node. */
export interface NotificationRelayMessage {
  /** Absent on messages published before relay kinds existed. */
  kind?: 'notification';
  /** Target session ID */
  sessionId: string;
  /** MCP notification to deliver */
  notification: {
    method: string;
    params?: Record<string, unknown>;
  };
  /** Source pod that originated the notification */
  sourceNodeId: string;
  /** Timestamp of relay */
  timestamp: number;
}

/** Ask the receiving node to destroy its transport for a session. */
export interface DestroySessionRelayMessage {
  kind: 'destroy-session';
  sessionId: string;
  reason?: string;
  sourceNodeId: string;
  timestamp: number;
  /**
   * Set when the sender waits for the answer (#1446): the receiving node then publishes a
   * `session-destroyed` message with this id to the sender's channel once it has closed the transport.
   * Absent on messages from nodes before 1.14.
   */
  requestId?: string;
}

/**
 * The answer to a `destroy-session` that carried a `requestId`: the node closed its transports for the
 * session, which stopped the session's calls in flight (`held`), or held none.
 */
export interface SessionDestroyedRelayMessage {
  kind: 'session-destroyed';
  requestId: string;
  sessionId: string;
  /** Whether the node held a transport for the session (and closed it). */
  held: boolean;
  /** The node that closed the session. */
  sourceNodeId: string;
}

/** The parts of an HTTP request a relayed request carries to the session owner. */
export interface RelayedHttpRequest {
  method: string;
  /** Path and query, as received (`/mcp?x=1`). */
  url: string;
  /** Path without the query (`/mcp`). */
  path: string;
  headers: Record<string, string | string[]>;
  query: Record<string, unknown>;
  /** The parsed body (JSON), when the request had one. */
  body?: unknown;
  /** `http` or `https`, as the receiving node saw it. */
  protocol?: string;
  /** Whether the client connection to the receiving node was TLS. */
  encrypted?: boolean;
  /** Socket peer address of the client on the receiving node. */
  peerAddress?: string;
  /** Whether the client is a process on the receiving node's Unix socket, which has no address. */
  unixSocket?: boolean;
}

/** An HTTP request for a session the receiving node owns. */
export interface RequestRelayMessage {
  kind: 'relay-request';
  /** Correlates the response frames with this request. */
  requestId: string;
  /** Node that received the request; the response frames are published to it. */
  sourceNodeId: string;
  sessionId: string;
  request: RelayedHttpRequest;
  timestamp: number;
  /** How often the owner sends a `keepalive` frame while it serves the request (ms). */
  keepaliveMs?: number;
}

/** One step of a relayed response, in the order the owner produced it. */
export type RelayResponseEvent =
  /** The owner received the request and is serving it. */
  | { event: 'ack' }
  /** The owner is still serving the request (sent while the response is quiet). */
  | { event: 'keepalive' }
  /** Status line and headers. */
  | { event: 'head'; status: number; headers: Record<string, string | string[]> }
  /** A body chunk (`base64` for bytes, `utf8` for text). */
  | { event: 'data'; data: string; encoding: 'utf8' | 'base64' }
  /** The response is complete. */
  | { event: 'end' }
  /** The owner could not finish the response. */
  | { event: 'error'; message: string };

/** A response frame for a relayed request, published back to the node that relayed it. */
export type ResponseRelayMessage = {
  kind: 'relay-response';
  requestId: string;
  /** The owner that served the request. */
  sourceNodeId: string;
} & RelayResponseEvent;

/** The relaying node's client went away: stop serving the request. */
export interface CancelRelayMessage {
  kind: 'relay-cancel';
  requestId: string;
  sourceNodeId: string;
}

/** Any message on a node's relay channel. */
export type HaRelayMessage =
  | NotificationRelayMessage
  | DestroySessionRelayMessage
  | SessionDestroyedRelayMessage
  | RequestRelayMessage
  | ResponseRelayMessage
  | CancelRelayMessage;

/** Kinds of the request-relay messages. */
export type RequestRelayKind = 'relay-request' | 'relay-response' | 'relay-cancel';

/** Whether a relay channel message belongs to a relayed HTTP request. */
export function isRequestRelayMessage(
  message: HaRelayMessage,
): message is RequestRelayMessage | ResponseRelayMessage | CancelRelayMessage {
  return message.kind === 'relay-request' || message.kind === 'relay-response' || message.kind === 'relay-cancel';
}
