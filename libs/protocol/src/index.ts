// The declarations use Node's types: a project whose tsconfig lists no `types` gets them through this (#1959)
/// <reference types="node" preserve="true" />
/**
 * @frontmcp/protocol
 * @internal
 *
 * Internal library — DO NOT import from apps or consumer code.
 * Consumers should import MCP types from @frontmcp/sdk.
 * For raw MCP Client in tests, use McpClient from @frontmcp/testing.
 */

// MCP protocol types (environment-agnostic)
export * from './types';

// MCP protocol revision 2026-07-28: FrontMCP's own types, which keep their names over the v2 SDK's
export * from './types-20260728';
export type {
  DiscoverResult,
  InputRequest,
  InputRequests,
  InputRequiredResult,
  InputResponses,
  SubscriptionFilter,
} from './types-20260728';

// MCP Events extension, SEP-3415 (not yet shipped by the MCP SDK)
export * from './types-auth-extensions';
export * from './types-events';

// MCP File Uploads and Downloads extension (experimental draft)
export * from './types-files';

// Auth types
export * from './auth-types';

// Shared protocol types (Transport, RequestHandlerExtra)
export * from './shared';

// Stdio transport
export * from './stdio';

// In-memory transport
export * from './in-memory';

// Server (browser/node conditional via #imports)
export { Server as McpServer, type ServerOptions as McpServerOptions, AjvJsonSchemaValidator } from '#mcp-server';
export {
  StreamableHTTPServerTransport,
  WebStandardStreamableHTTPServerTransport,
  type EventStore,
  type EventId,
  type StreamId,
} from '#mcp-streamable-http';
export { IncomingMessage, HttpServerResponse } from '#server-types';
