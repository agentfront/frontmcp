// common/types/options/transport/interfaces.ts
// Explicit TypeScript interfaces for better IDE autocomplete
//
// These interfaces provide comprehensive JSDoc documentation and better
// IDE autocomplete experience than z.infer types. The schemas in schema.ts
// use these interfaces via RawZodShape constraint to ensure type sync.
//
// IMPORTANT: Keep these interfaces in sync with the Zod schemas.
// The typecheck.ts file will fail to compile if they get out of sync.

import type { RedisOptionsInput } from '../redis';
// Import session types from session folder (these are the canonical definitions)
import type { PlatformDetectionConfig, PlatformMappingEntry, SessionMode } from '../session';
import type { SqliteOptionsInput } from '../sqlite';

// Re-export for convenience
export type { SessionMode, PlatformMappingEntry, PlatformDetectionConfig };

// ============================================
// SESSION MODE OPTION TYPES
// ============================================

/**
 * The value `transport.sessionMode` accepts: a literal, or a function of the issuer.
 *
 * @deprecated `transport.sessionMode` is ignored and will be removed in the next major; sessions
 * follow `transport.protocol` (`'stateless-api'` serves without them).
 */
export type SessionModeOption = SessionMode | ((issuer: string) => Promise<SessionMode> | SessionMode);

// ============================================
// PROTOCOL CONFIGURATION TYPES
// ============================================

/**
 * Protocol preset names for simplified configuration.
 *
 * Presets provide sensible defaults for common deployment scenarios:
 *
 * - `'legacy'` (default): Modern + legacy SSE support.
 *   Best for backwards compatibility with older clients.
 *
 * - `'modern'`: SSE + streamable HTTP with strict sessions.
 *   Best for production deployments with session management.
 *
 * - `'stateless-api'`: No sessions, pure request/response.
 *   Best for public APIs and serverless functions.
 *
 * - `'full'`: All protocols enabled, maximum compatibility.
 *   Best when supporting diverse client types.
 */
export type ProtocolPreset = 'modern' | 'legacy' | 'stateless-api' | 'full';

/**
 * Granular protocol configuration.
 *
 * Use this instead of presets when you need fine-grained control
 * over which transport protocols are enabled.
 *
 * @example Enable JSON responses for testing
 * ```typescript
 * protocol: {
 *   sse: true,
 *   streamable: true,
 *   json: true,  // Enable JSON-only responses
 *   strictSession: true,
 * }
 * ```
 */
export interface ProtocolConfig {
  /**
   * Enable SSE listener for server-initiated messages.
   * Handles GET requests with `Accept: text/event-stream` header.
   * @default true
   */
  sse?: boolean;

  /**
   * Enable streamable HTTP transport (POST with SSE response).
   * This is the recommended transport for production use.
   * @default true
   */
  streamable?: boolean;

  /**
   * Enable JSON-only responses (stateful HTTP).
   * Useful for development and debugging.
   * @default false
   */
  json?: boolean;

  /**
   * Enable stateless HTTP mode (requests without session ID).
   * When enabled, allows requests without prior initialize.
   * @default false
   */
  stateless?: boolean;

  /**
   * Enable legacy SSE transport (old HTTP+SSE protocol).
   * Enable for backwards compatibility with older clients.
   * @default false
   */
  legacy?: boolean;

  /**
   * Require session ID for streamable HTTP (non-stateless mode).
   * When false, streamable HTTP requests don't require prior initialize.
   * @default true
   */
  strictSession?: boolean;
}

// ============================================
// PERSISTENCE CONFIGURATION TYPES
// ============================================

/**
 * Transport persistence configuration.
 *
 * Enables session persistence to Redis/Vercel KV for transport recreation
 * after server restart. This is essential for serverless deployments.
 *
 * **Auto-enable contract** (issue #401):
 * 1. `persistence: false` always wins — disables transport persistence.
 * 2. Otherwise, a top-level `redis` on `@FrontMcp` is threaded into
 *    transport persistence when the config is parsed: an omitted
 *    `persistence` becomes `{ redis }`, and a `persistence` object without
 *    its own `redis` takes the top-level one.
 * 3. Otherwise, if `persistence` is omitted and a top-level `sqlite`
 *    block is configured on `@FrontMcp`, transport persistence
 *    auto-enables using SQLite.
 * 4. Schema-level refine rejects setting both `redis` and `sqlite` on
 *    the same `persistence` block.
 *
 * @example Use global redis (auto-configured)
 * ```typescript
 * // At @FrontMcp level:
 * redis: { host: 'localhost', port: 6379 },
 * // transport persistence auto-enabled using Redis
 * ```
 *
 * @example Use global sqlite (auto-configured)
 * ```typescript
 * // At @FrontMcp level:
 * sqlite: { path: '~/.app/sessions.sqlite' },
 * // transport persistence auto-enabled using SQLite
 * ```
 *
 * @example Override with custom config
 * ```typescript
 * transport: {
 *   persistence: {
 *     redis: { host: 'different-host' },
 *     defaultTtlMs: 7200000,  // 2 hours
 *   },
 * }
 * ```
 *
 * @example Explicitly disable
 * ```typescript
 * transport: {
 *   persistence: false,
 * }
 * ```
 */
export interface PersistenceConfig {
  /**
   * Redis/Vercel KV configuration for session storage.
   *
   * If omitted, uses the top-level `redis` configuration from `@FrontMcp`.
   * Mutually exclusive with `sqlite`.
   */
  redis?: RedisOptionsInput;

  /**
   * SQLite configuration for session storage.
   *
   * If omitted, uses the top-level `sqlite` configuration from `@FrontMcp`.
   * Mutually exclusive with `redis`.
   */
  sqlite?: SqliteOptionsInput;

  /**
   * Default TTL for stored session metadata (milliseconds).
   * @default 3600000 (1 hour)
   */
  defaultTtlMs?: number;

  /**
   * How long a request waits for the session store when it checks a session this
   * instance holds in memory (milliseconds).
   *
   * Before serving a session from memory, an instance confirms the stored record still
   * exists (outside distributed mode), or that this node still owns it (in distributed
   * mode, after a heartbeat gap). A store that accepts the connection but does not answer
   * (a paused Redis, a network partition) would otherwise hold the request open. When the
   * store does not answer in time, the session is served from memory and checked again on
   * its next request, as when the store returns an error.
   *
   * @default 500
   */
  sessionCheckTimeoutMs?: number;
}

// ============================================
// DISTRIBUTED MODE TYPES
// ============================================

/**
 * Distributed mode enabled setting.
 *
 * - `true`: Always enable distributed optimizations
 * - `false`: Disable (default for traditional deployments)
 * - `'auto'`: Auto-detect serverless environment
 *
 * Auto-detection checks for environment variables:
 * - `VERCEL`
 * - `NETLIFY`
 * - `CF_PAGES` (Cloudflare Pages)
 * - `AWS_LAMBDA_FUNCTION_NAME`
 * - `AZURE_FUNCTIONS_ENVIRONMENT`
 * - `K_SERVICE` (Google Cloud Run)
 * - `RAILWAY_ENVIRONMENT`
 * - `RENDER`
 * - `FLY_APP_NAME`
 */
export type DistributedEnabled = boolean | 'auto';

// ============================================
// STREAM KEEP-ALIVE TYPES
// ============================================

/**
 * The MCP streams' keep-alive: the Streamable HTTP response and `GET` streams, the legacy SSE stream, and the
 * 2026-07-28 request and `subscriptions/listen` streams.
 *
 * @example A proxy that closes idle connections after 30 seconds
 * ```typescript
 * transport: { sse: { heartbeatMs: 20_000 } }
 * ```
 */
export interface TransportSseOptions {
  /**
   * How often an open MCP stream with nothing else to send writes an SSE keep-alive comment, in milliseconds, so a
   * proxy's idle timeout (Cloudflare closes after 100 seconds) does not cut a long tool call. SSE readers ignore
   * comments. `0` or `false` sends none. At most 2147483647 (about 24.8 days), the longest delay a timer keeps.
   * @default 15000
   */
  heartbeatMs?: number | false;
}

// ============================================
// SESSION LIMITS
// ============================================

/**
 * How long the Streamable HTTP sessions of a server live in its memory, and how many it holds.
 *
 * A session the client neither uses nor listens on for `idleTimeoutMs` is released; its next request gets 404, which
 * tells an MCP client to initialize a new one. A session with a request or a `GET` stream open is never idle.
 *
 * @example A server for a few long-lived clients
 * ```typescript
 * transport: { sessions: { idleTimeoutMs: 4 * 60 * 60 * 1000, maxSessions: 100 } }
 * ```
 */
export interface TransportSessionsOptions {
  /**
   * Milliseconds after its last request, or the close of its last stream, a session without an open stream is
   * released. `0` or `false` turns idle release off; `maxSessions` and a public-mode `sessionTtl` still release a
   * session. At most 2147483647 (about 24.8 days).
   * @default 1800000 (30 minutes)
   */
  idleTimeoutMs?: number | false;
  /**
   * The most sessions one server holds. A new session past it releases one of the caller that holds the most, an
   * unused one first, or else an unused one of its own; without one it is answered 503. Callers who are not signed in
   * count as one. `0` or `false` sets no limit.
   * @default 10000
   */
  maxSessions?: number | false;
  /**
   * The HTTP status of the answer to a JSON-RPC request, other than `initialize`, that carries no session id on a
   * server that needs one. The body is the same JSON-RPC `-32600` error either way. `400` is what the MCP spec says
   * a server SHOULD answer; `200` keeps the answer of earlier releases, and logs a warning the first time it is used.
   * 2.0 makes `400` the default.
   * @default 200
   */
  missingSessionStatus?: 200 | 400;
}

// ============================================
// EVENT STORE CONFIGURATION TYPES
// ============================================

/**
 * EventStore configuration for SSE resumability support.
 *
 * When enabled, clients can reconnect and resume missed SSE messages
 * using the Last-Event-ID header per the MCP protocol.
 *
 * Note: By default, EventStore is disabled because Claude.ai's client
 * doesn't handle the priming events correctly. Only enable if your
 * clients support SSE resumability.
 *
 * @example Memory (single-node)
 * ```typescript
 * eventStore: {
 *   enabled: true,
 *   provider: 'memory',
 *   maxEvents: 10000,
 *   ttlMs: 300000,
 * }
 * ```
 *
 * @example Redis (distributed)
 * ```typescript
 * eventStore: {
 *   enabled: true,
 *   provider: 'redis',
 *   redis: { host: 'localhost', port: 6379 },
 * }
 * ```
 */
export interface EventStoreConfig {
  /**
   * Whether EventStore is enabled.
   * When true, clients can reconnect and resume missed SSE messages.
   * @default false
   */
  enabled: boolean;

  /**
   * Storage provider type.
   * - 'memory': In-memory storage (single-node only)
   * - 'redis': Redis-backed storage (distributed)
   * - 'sqlite': SQLite-backed storage (single-node, survives a restart)
   * @default 'memory'
   */
  provider?: 'memory' | 'redis' | 'sqlite';

  /**
   * Maximum number of events to store before eviction.
   * @default 10000
   */
  maxEvents?: number;

  /**
   * TTL in milliseconds for stored events.
   * @default 300000 (5 minutes)
   */
  ttlMs?: number;

  /**
   * Redis configuration (required if provider is 'redis').
   * Its `keyPrefix` (default `mcp:`) comes before `events:` in the keys.
   */
  redis?: RedisOptionsInput;

  /**
   * SQLite configuration (required if provider is 'sqlite').
   */
  sqlite?: SqliteOptionsInput;
}

// ============================================
// MAIN TRANSPORT OPTIONS INTERFACE
// ============================================

/**
 * Transport and session lifecycle configuration for FrontMCP.
 *
 * This interface provides the canonical configuration surface for all
 * transport-related settings, consolidating protocol config, session
 * lifecycle, persistence, and distributed mode.
 *
 * @example Basic configuration (uses defaults)
 * ```typescript
 * transport: {}  // Uses 'modern' preset
 * ```
 *
 * @example Legacy setup (backwards compatible)
 * ```typescript
 * transport: {
 *   protocol: 'legacy',
 * }
 * ```
 *
 * @example Production with persistence
 * ```typescript
 * redis: { host: 'redis.example.com' },
 * transport: {
 *   protocol: 'modern',
 *   // persistence auto-enabled
 * }
 * ```
 *
 * @example Serverless deployment
 * ```typescript
 * redis: { provider: 'vercel-kv' },
 * transport: {
 *   protocol: 'stateless-api',
 *   distributedMode: 'auto',
 * }
 * ```
 *
 * @example Custom protocol configuration
 * ```typescript
 * transport: {
 *   protocol: {
 *     sse: true,
 *     streamable: true,
 *     json: true,
 *     stateless: false,
 *     legacy: false,
 *     strictSession: true,
 *   },
 * }
 * ```
 */
export interface TransportOptionsInterface {
  // ============================================
  // Session Lifecycle
  // ============================================

  /**
   * @deprecated Ignored since v1.0, and removed in the next major. Use `transport.protocol`:
   * whether the server keeps sessions follows it — `'stateless-api'` serves without sessions,
   * `'legacy'`, `'modern'` and `'full'` keep them. A value other than `'stateful'` logs a startup
   * warning naming the replacement. Remove the option.
   *
   * @example Migration
   * ```typescript
   * // Before (ignored)
   * transport: { sessionMode: 'stateless' }
   * // After
   * transport: { protocol: 'stateless-api' }
   * ```
   *
   * @default 'stateful'
   */
  sessionMode?: SessionModeOption;

  /**
   * Configuration for detecting the AI platform from MCP client info.
   */
  platformDetection?: PlatformDetectionConfig;

  // ============================================
  // Protocol Configuration
  // ============================================

  /**
   * Protocol configuration - use a preset or customize individual settings.
   *
   * **Presets:**
   * - `'legacy'` (default): Modern + legacy SSE support
   * - `'modern'`: SSE + streamable HTTP, strict sessions
   * - `'stateless-api'`: No sessions, pure request/response
   * - `'full'`: All protocols enabled
   *
   * @default 'legacy'
   */
  protocol?: ProtocolPreset | ProtocolConfig;

  /**
   * Which MCP revision to serve a request that does not identify its own.
   *
   * A client that names a revision always gets that revision — this only
   * decides the fallback for a bare JSON-RPC call carrying no `initialize`, no
   * `Mcp-Session-Id`, and no `MCP-Protocol-Version`.
   *
   * - `'2026-07-28'` — serve it statelessly. No session is minted, so the
   *   deployment needs no session storage (on Cloudflare, no Durable Object).
   * - `'legacy'` — the session/`initialize` pipeline, as before.
   *
   * Over stdio it applies until the connection sends `initialize`, which makes it a session.
   *
   * In production, a server served over HTTP with `'legacy'` refuses to start without `MCP_SESSION_SECRET`, which
   * encrypts session ids. With `'2026-07-28'` it starts, and `/readyz` reports the missing secret as degraded. A server
   * that keeps no sessions needs no secret: `protocol: 'stateless-api'`, and `createFetchHandler()`.
   *
   * @default '2026-07-28' on V8-isolate runtimes (Cloudflare Workers), `'legacy'` elsewhere (stdio included)
   */
  defaultProtocolVersion?: '2026-07-28' | 'legacy';

  // ============================================
  // Persistence Configuration
  // ============================================

  /**
   * Transport persistence configuration.
   *
   * When enabled, sessions are persisted to Redis/Vercel KV and transports
   * can be recreated after server restart.
   *
   * **Auto-enable behavior**: Automatically enabled when top-level `redis`
   * is configured, unless explicitly disabled.
   *
   * - `false`: Explicitly disable persistence
   * - `object`: Enable with custom config (redis override, TTL)
   * - `undefined`: Auto-enable when global redis exists (or, without it, a top-level `sqlite`)
   */
  persistence?: false | PersistenceConfig;

  // ============================================
  // Distributed Mode
  // ============================================

  /**
   * Enable distributed mode for serverless/multi-instance deployments.
   *
   * When enabled, the SDK optimizes for environments where requests may
   * land on different server instances.
   *
   * - `true`: Always enable distributed optimizations
   * - `false`: Disable (default)
   * - `'auto'`: Auto-detect serverless environment
   *
   * @default false
   */
  distributedMode?: DistributedEnabled;

  /**
   * Enable provider session caching.
   *
   * When false, CONTEXT-scoped providers are rebuilt on each request.
   * Automatically disabled when `distributedMode` is enabled.
   *
   * @default true (false when distributedMode is enabled)
   */
  providerCaching?: boolean;

  // ============================================
  // EventStore Configuration
  // ============================================

  /**
   * EventStore configuration for SSE resumability support.
   *
   * When enabled, clients can reconnect and resume missed SSE messages
   * using the Last-Event-ID header per the MCP protocol.
   *
   * Note: By default, EventStore is disabled because Claude.ai's client
   * doesn't handle the priming events correctly. Only enable if your
   * clients support SSE resumability.
   *
   * @default undefined (disabled)
   */
  eventStore?: EventStoreConfig;

  // ============================================
  // Stream Keep-alive
  // ============================================

  /**
   * Idle timeout and limit of the Streamable HTTP sessions this server holds.
   *
   * @default { idleTimeoutMs: 1800000, maxSessions: 10000 }
   */
  sessions?: TransportSessionsOptions;

  /**
   * Keep-alive comments on the open MCP streams, so a long tool call outlives a proxy's idle timeout.
   *
   * @default { heartbeatMs: 15000 }
   */
  sse?: TransportSseOptions;
}

// ============================================
// TYPE EXPORTS FOR CONVENIENCE
// ============================================

/**
 * Transport options input type - uses this explicit interface for IDE autocomplete.
 * This is the type users should use when configuring transport options.
 */
export type TransportOptionsInput = TransportOptionsInterface;
