import { InternalMcpError, MCP_ERROR_CODES, PublicMcpError } from './mcp.error';

/**
 * Thrown when a method is not implemented (abstract/placeholder).
 */
export class MethodNotImplementedError extends InternalMcpError {
  constructor(className?: string, methodName?: string) {
    const msg =
      className && methodName
        ? `${className}.${methodName}() is not implemented`
        : methodName
          ? `${methodName}() is not implemented`
          : 'Method not implemented';
    super(msg, 'METHOD_NOT_IMPLEMENTED');
  }
}

/**
 * Thrown when an unsupported transport type is specified.
 */
export class UnsupportedTransportTypeError extends InternalMcpError {
  constructor(transportType: string) {
    super(`Unsupported transport type: "${transportType}"`, 'UNSUPPORTED_TRANSPORT_TYPE');
  }
}

/**
 * Thrown when a transport bus is required but not provided.
 */
export class TransportBusRequiredError extends InternalMcpError {
  constructor() {
    super('Transport bus is required', 'TRANSPORT_BUS_REQUIRED');
  }
}

/**
 * Thrown when a transport session is invalid or missing.
 */
export class InvalidTransportSessionError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'INVALID_TRANSPORT_SESSION');
  }
}

/**
 * Thrown when a transport is not connected.
 */
export class TransportNotConnectedError extends InternalMcpError {
  constructor(context?: string) {
    super(context ? `Transport not connected: ${context}` : 'Transport not connected', 'TRANSPORT_NOT_CONNECTED');
  }
}

/**
 * Thrown when a transport is already started.
 */
export class TransportAlreadyStartedError extends InternalMcpError {
  constructor(message?: string) {
    super(message || 'Transport already started', 'TRANSPORT_ALREADY_STARTED');
  }
}

/**
 * Thrown when a request has an unsupported Content-Type header.
 * This is a public error (400) since it represents a client-side issue.
 */
export class UnsupportedContentTypeError extends PublicMcpError {
  readonly contentType: string;

  constructor(contentType: string) {
    super(`Unsupported content-type: ${contentType}`, 'UNSUPPORTED_CONTENT_TYPE', 400);
    this.contentType = contentType;
  }
}

/**
 * A request the MCP endpoint refuses before any handler runs, answered as a JSON-RPC `-32600` (Invalid Request)
 * envelope with `data.code`, at the HTTP status of the refusal.
 */
export class InvalidMcpRequestError extends PublicMcpError {
  readonly mcpErrorCode: number = MCP_ERROR_CODES.INVALID_REQUEST;
  override readonly outcome = 'protocol';

  constructor(message = 'Invalid Request', code = 'INVALID_REQUEST', statusCode = 400) {
    super(message, code, statusCode);
  }
}

/** A JSON-RPC message whose `id` is longer than the server keeps: HTTP 400, `-32600`, `REQUEST_ID_TOO_LONG`. */
export class RequestIdTooLongError extends InvalidMcpRequestError {
  constructor(maxLength: number) {
    super(`Invalid Request: the id of a request has at most ${maxLength} characters`, 'REQUEST_ID_TOO_LONG');
  }
}

/**
 * A request names a session this server does not hold: never opened, ended by a DELETE, expired, or opened by
 * another caller. HTTP 404, so an MCP client starts a new session, as the spec says (`-32600`, `SESSION_NOT_FOUND`).
 */
export class SessionNotFoundError extends InvalidMcpRequestError {
  constructor() {
    super('Session not found', 'SESSION_NOT_FOUND', 404);
  }
}

/**
 * A JSON-RPC request other than `initialize` carries no session id where the server needs one: HTTP 400 (the status
 * `transport.sessions.missingSessionStatus` sets), `-32600`, `SESSION_NOT_INITIALIZED`.
 */
export class SessionNotInitializedError extends InvalidMcpRequestError {
  constructor() {
    super('Session not initialized — send `initialize` first', 'SESSION_NOT_INITIALIZED', 400);
  }

  override publicData(): { transport: 'streamable-http'; expected: 'initialize' } {
    return { transport: 'streamable-http', expected: 'initialize' };
  }
}

/** A client would have its session on a Worker keep more than it may: HTTP 400, `-32600`, `SESSION_DATA_TOO_LARGE`. */
export class SessionDataTooLargeError extends InvalidMcpRequestError {
  constructor(maxLength: number) {
    super(
      `A session keeps at most ${maxLength} characters (as JSON) of client info, capabilities and subscribed URIs. ` +
        'Declare less in `initialize`, or unsubscribe from a resource first.',
      'SESSION_DATA_TOO_LARGE',
    );
  }
}

/** An `initialize` that declares more than a session keeps: JSON-RPC `-32602`, `CLIENT_DATA_TOO_LARGE`. */
export class ClientDataTooLargeError extends PublicMcpError {
  readonly mcpErrorCode = MCP_ERROR_CODES.INVALID_PARAMS;
  override readonly outcome = 'protocol';

  constructor(readonly maxBytes: number) {
    super(
      `Invalid params: a session keeps at most ${maxBytes} bytes (as JSON) of client info and capabilities ` +
        '(transport.sessions.maxClientDataBytes). Declare less in `initialize`.',
      'CLIENT_DATA_TOO_LARGE',
      400,
    );
  }
}

/** The storage of a session on a Worker failed: HTTP 503, `SESSION_STORAGE_UNAVAILABLE`. The client can try again. */
export class SessionStorageUnavailableError extends PublicMcpError {
  constructor(message = 'The session could not be stored. Try again.') {
    super(message, 'SESSION_STORAGE_UNAVAILABLE', 503);
  }
}

/** A POST to the MCP endpoint whose `Content-Type` is not `application/json`: HTTP 415, `-32600`. */
export class UnsupportedMediaTypeError extends InvalidMcpRequestError {
  constructor() {
    super('Unsupported Media Type: Content-Type must be application/json', 'UNSUPPORTED_MEDIA_TYPE', 415);
  }
}

/** An HTTP method the MCP endpoint does not serve (GET or DELETE under protocol 2026-07-28): HTTP 405, `-32600`. */
export class HttpMethodNotAllowedError extends InvalidMcpRequestError {
  constructor(message = 'Method not allowed') {
    super(message, 'METHOD_NOT_ALLOWED', 405);
  }
}

/**
 * `throttle.ipFilter` refused the caller's address on the MCP endpoint: HTTP 403, JSON-RPC `-32003` (forbidden),
 * `IP_REJECTED`. The message does not say which rule matched.
 */
export class IpRejectedError extends PublicMcpError {
  readonly mcpErrorCode = MCP_ERROR_CODES.FORBIDDEN;
  override readonly outcome = 'protocol';

  constructor() {
    super('Forbidden: client IP rejected by ipFilter', 'IP_REJECTED', 403);
  }
}

/**
 * Thrown when an `initialize` or a legacy SSE stream would open a session past `transport.sessions.maxSessions` and no
 * session can end for it: those of its caller, and of every caller who holds more, have a request or stream open.
 */
export class SessionLimitReachedError extends PublicMcpError {
  readonly maxSessions: number;

  constructor(maxSessions: number) {
    super('The server holds as many sessions as it allows. Retry later.', 'SESSION_LIMIT_REACHED', 503);
    this.maxSessions = maxSessions;
  }
}

/**
 * The client does not read a server-sent stream it opened, or too little of it: the stream ends, or a request whose
 * answer would wait on it is refused (`transport.sse`).
 */
export class StreamNotReadError extends PublicMcpError {
  constructor() {
    super(
      'Too much waits on the stream for its client to take it. Read the stream, then retry.',
      'STREAM_NOT_READ',
      503,
    );
  }
}

/**
 * Thrown when the transport service is required but not available on the scope.
 */
export class TransportServiceNotAvailableError extends InternalMcpError {
  constructor() {
    super('Transport service not available', 'TRANSPORT_SERVICE_NOT_AVAILABLE');
  }
}

/**
 * Thrown when an HA session takeover fails because the session is already claimed by another pod.
 */
export class SessionClaimConflictError extends InternalMcpError {
  constructor(sessionId: string) {
    super(`Session ${sessionId.slice(0, 20)} claimed by another pod`, 'SESSION_CLAIM_CONFLICT');
  }
}

/**
 * Thrown when a request for an MCP session owned by another live instance of a distributed
 * deployment cannot be relayed to that instance (it does not listen on its relay channel, does
 * not acknowledge the request, or stops while serving it).
 *
 * Public (503) and retryable: the client retries after `retryAfterSeconds`. If the owner has
 * stopped, its heartbeat expires within that time and the next request takes the session over.
 */
export class SessionOwnerUnreachableError extends PublicMcpError {
  /** Seconds after which a retry can succeed (the owner's heartbeat TTL). */
  readonly retryAfterSeconds: number;
  /** Instance that owns the session. Logged, never sent to the client. */
  readonly ownerNodeId: string;
  /** Why the relay failed. Logged, never sent to the client. */
  readonly reason: string;

  constructor(ownerNodeId: string, retryAfterSeconds: number, reason: string) {
    const retryAfter = Math.max(1, Math.ceil(retryAfterSeconds));
    super(
      'This MCP session is served by another instance of the server, which did not answer the relayed ' +
        `request. Retry after ${retryAfter}s; if that instance has stopped, the session is taken over by ` +
        'another instance once its heartbeat expires.',
      'SESSION_OWNER_UNREACHABLE',
      503,
    );
    this.retryAfterSeconds = retryAfter;
    this.ownerNodeId = ownerNodeId;
    this.reason = reason;
  }

  /** When to retry, in milliseconds (the `Retry-After` header says it in seconds). */
  override publicData(): { retryAfterMs: number } {
    return { retryAfterMs: this.retryAfterSeconds * 1000 };
  }
}

/** Why a session's end is unconfirmed; see {@link SessionEndUnconfirmedError.kind}. */
export type SessionEndUnconfirmedKind = 'not-listening' | 'timed-out' | 'uncounted';

/**
 * Answer to a client's DELETE when an instance of the server that holds the session did not confirm in
 * time that it closed the session's transport, which stops the session's calls in flight (#1446).
 *
 * The session is ended everywhere else (its stored record is deleted), but the DELETE does not answer
 * `204` while that instance may still be running the session's calls. Public (503) and retryable: a
 * DELETE sent again asks the instance again, and answers `204` once it has closed the session.
 */
export class SessionEndUnconfirmedError extends PublicMcpError {
  /** Seconds after which a retried DELETE can succeed. */
  readonly retryAfterSeconds: number;
  /** The instance that did not confirm (a node id, or how many instances). Logged, never sent to the client. */
  readonly holder: string;
  /** Why it is unconfirmed. Logged, never sent to the client. */
  readonly reason: string;
  /** `not-listening`: none was asked; `timed-out`: one did not answer; `uncounted`: who to ask is unknown. */
  readonly kind: SessionEndUnconfirmedKind;

  constructor(holder: string, retryAfterSeconds: number, reason: string, kind: SessionEndUnconfirmedKind) {
    const retryAfter = Math.max(1, Math.ceil(retryAfterSeconds));
    super(
      'This MCP session is ending, but an instance of the server that holds it did not confirm that it ' +
        `stopped the session's requests in flight. Retry the DELETE after ${retryAfter}s.`,
      'SESSION_END_UNCONFIRMED',
      503,
    );
    this.retryAfterSeconds = retryAfter;
    this.holder = holder;
    this.reason = reason;
    this.kind = kind;
  }

  /** When to retry the DELETE, in milliseconds (the `Retry-After` header says it in seconds). */
  override publicData(): { retryAfterMs: number } {
    return { retryAfterMs: this.retryAfterSeconds * 1000 };
  }
}

function octalMode(mode: number): string {
  return `0${(mode & 0o7777).toString(8)}`;
}

/**
 * Thrown at startup when another user could replace a Unix socket: its directory, or one above it,
 * belongs to another user (not root), or the group or others can write to it and it has no sticky bit.
 */
export class UnsafeSocketDirectoryError extends InternalMcpError {
  constructor(directory: string, mode: number, ownerUid?: number) {
    const reason =
      ownerUid === undefined
        ? 'the group or others can write to it and it has no sticky bit'
        : `it belongs to another user (uid ${ownerUid})`;
    super(
      `Refusing to create a Unix socket under ${directory} (mode ${octalMode(mode)}): ${reason}. ` +
        'Use a directory only you can write to, such as ~/.frontmcp/sockets.',
      'UNSAFE_SOCKET_DIRECTORY',
    );
  }
}

/** Thrown at startup when a server is already listening on the Unix socket path. */
export class SocketInUseError extends InternalMcpError {
  constructor(socketPath: string) {
    super(`Unix socket ${socketPath} is already in use by a running server.`, 'SOCKET_IN_USE');
  }
}

/** Thrown at startup when the Unix socket path holds something the server must not remove. */
export class SocketPathConflictError extends InternalMcpError {
  constructor(socketPath: string, reason: string) {
    super(`Refusing to replace ${socketPath}: ${reason}.`, 'SOCKET_PATH_CONFLICT');
  }
}

/** Thrown at startup when a Unix socket cannot be made owner-only (0600). */
export class SocketPermissionError extends InternalMcpError {
  constructor(socketPath: string, detail: string) {
    super(`Could not make Unix socket ${socketPath} owner-only (0600): ${detail}.`, 'SOCKET_PERMISSION');
  }
}

/** Thrown at startup when the `http.userContent` listener cannot be served as configured. */
export class UserContentConfigurationError extends InternalMcpError {
  constructor(detail: string) {
    super(`http.userContent: ${detail}`, 'USER_CONTENT_CONFIGURATION');
  }
}

/** An Express feature used where the built-in HTTP host serves the server without Express. */
export class HttpHostFeatureError extends InternalMcpError {
  constructor(feature: string, remedy: string) {
    super(`${feature} is not available on the built-in HTTP host: ${remedy}`, 'HTTP_HOST_FEATURE_UNAVAILABLE');
  }
}

/** Local or remote mode on a listener that accepts any Host from the network, with no configured server address. */
export class ServerAddressRequiredError extends InternalMcpError {
  constructor() {
    super(
      'auth issues tokens on a listener that accepts any Host from the network, and no server address is ' +
        'configured, so its address would be taken from each request. Set ' +
        'FRONTMCP_PUBLIC_URL to the URL clients use (or auth.local.issuer, auth.expectedAudience, or ' +
        'security.dnsRebindingProtection.allowedHosts / FRONTMCP_ALLOWED_HOSTS), or listen on loopback (BC2-170)',
      'SERVER_ADDRESS_REQUIRED',
    );
  }
}

/** Transparent mode whose allowed hosts name several hosts, with no configured token audience. */
export class TransparentAudienceRequiredError extends InternalMcpError {
  constructor(hosts: readonly string[]) {
    super(
      `transparent auth takes the audience a token must name from the request's host, and the allowed hosts name ` +
        `${hosts.length} hosts (${hosts.join(', ')}), so a token issued for any of them would be accepted. Set ` +
        'auth.expectedAudience to the audience your identity provider puts in tokens for this server, or ' +
        'FRONTMCP_PUBLIC_URL to the URL clients use (or auth.audienceFromRequestHost: true while migrating) (BC2-212)',
      'TRANSPARENT_AUDIENCE_REQUIRED',
    );
  }
}
