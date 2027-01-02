import { InitializeRequestSchema, type InitializeRequest } from '@frontmcp/protocol';

import type { TransportOptionsInterface } from '../common/types/options/transport/interfaces';
import {
  ClientDataTooLargeError,
  SessionDataTooLargeError,
  UnsupportedClientVersionError,
  type PublicMcpError,
} from '../errors';
import type { ClientCapabilities } from '../notification/notification.service';

/** The default of `transport.sessions.maxClientDataBytes`. */
export const DEFAULT_MAX_CLIENT_DATA_BYTES = 65_536;

/**
 * The most characters of JSON a session in a Durable Object keeps of what its client declares. An object with key-value
 * storage takes values of up to 131072 bytes, and stores a character in up to two.
 */
export const MAX_CLIENT_DATA_LENGTH = 64_000;

type InitializeParams = InitializeRequest['params'];

/** The capabilities a session's record keeps of those its client declares. Its MCP server object keeps them all. */
export function keptCapabilitiesOf({ capabilities }: InitializeParams): ClientCapabilities | undefined {
  if (!capabilities) return undefined;
  return {
    roots: capabilities.roots as ClientCapabilities['roots'],
    sampling: capabilities.sampling as ClientCapabilities['sampling'],
    // Include experimental capabilities for MCP Apps extension detection
    experimental: capabilities.experimental as ClientCapabilities['experimental'],
    // ...and the SEP-2133 extensions, where newer clients declare MCP Apps
    extensions: (capabilities as { extensions?: ClientCapabilities['extensions'] }).extensions,
    // Include elicitation capability for interactive user input support
    elicitation: capabilities.elicitation as ClientCapabilities['elicitation'],
  };
}

/**
 * Why no session is opened for an `initialize`, or `undefined`: its version is no date (an older or later one is
 * negotiated), or its `clientInfo` and capabilities, which the session's objects keep, take more than
 * `transport.sessions.maxClientDataBytes`. A session with a limit of its own (`hasOwnLimit`), as one in a Durable
 * Object's storage, is held to {@link MAX_CLIENT_DATA_LENGTH} and not to that option.
 */
export function initializeRefusalOf(
  params: InitializeParams,
  transport: Pick<TransportOptionsInterface, 'sessions'> | undefined,
  { hasOwnLimit = false, id = '' }: { hasOwnLimit?: boolean; id?: string } = {},
): PublicMcpError | undefined {
  if (isNaN(new Date(params.protocolVersion).getTime())) {
    return UnsupportedClientVersionError.fromVersion(params.protocolVersion.slice(0, 100));
  }
  // All that the schema let through, as every member of it is kept
  const kept = JSON.stringify([params.clientInfo, params.capabilities]) + id;
  if (hasOwnLimit) {
    return kept.length > MAX_CLIENT_DATA_LENGTH ? new SessionDataTooLargeError(MAX_CLIENT_DATA_LENGTH) : undefined;
  }
  const maxBytes = transport?.sessions?.maxClientDataBytes ?? DEFAULT_MAX_CLIENT_DATA_BYTES;
  return new TextEncoder().encode(kept).byteLength > maxBytes ? new ClientDataTooLargeError(maxBytes) : undefined;
}

/** {@link initializeRefusalOf} for the body of a request; one of another shape is refused where it is parsed. */
export function initializeBodyRefusalOf(
  body: unknown,
  transport: Pick<TransportOptionsInterface, 'sessions'> | undefined,
  options?: { hasOwnLimit?: boolean },
): PublicMcpError | undefined {
  const parsed = InitializeRequestSchema.safeParse(body);
  if (!parsed.success) return undefined;
  // The transport keeps the id too, until it has answered
  const { id } = body as { id?: unknown };
  return initializeRefusalOf(parsed.data.params, transport, { ...options, id: typeof id === 'string' ? id : '' });
}
