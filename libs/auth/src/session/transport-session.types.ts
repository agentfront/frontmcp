// session/transport-session.types.ts

import { internalZ as z } from '@frontmcp/lazy-zod';
import {
  describeRedisUrlConflicts,
  isRedisClientInput,
  mergeRedisUrlFields,
  redisClientProblem,
  UNSUPPORTED_REDIS_CLIENT_MESSAGE,
  type RedisClientInput,
  type RedisConnectionConfig,
} from '@frontmcp/utils';

/**
 * Transport protocol types supported by MCP
 * These are the actual transport protocols for sessions (excludes 'delete-session' action)
 */
export type TransportProtocol = 'legacy-sse' | 'sse' | 'streamable-http' | 'stateful-http' | 'stateless-http';

/**
 * Session storage mode for distributed systems
 */
export type SessionStorageMode = 'stateless' | 'stateful';

/**
 * TransportSession represents a single client connection.
 * Multiple sessions can share the same authorization.
 * Each session is bound to a specific transport protocol.
 */
export interface TransportSession {
  /** Unique session ID (encrypted JWT or UUID) */
  id: string;

  /** Reference to the authorization this session uses */
  authorizationId: string;

  /** Transport protocol for this session */
  protocol: TransportProtocol;

  /** Session creation timestamp (epoch ms) */
  createdAt: number;

  /** Session expiration (epoch ms, independent of auth expiration) */
  expiresAt?: number;

  /** Node ID for distributed systems */
  nodeId: string;

  /** Client fingerprint for rate limiting/tracking */
  clientFingerprint?: string;

  /** Transport-specific state */
  transportState?: TransportState;
}

/**
 * Transport-specific state that varies by protocol
 */
export type TransportState =
  | SseTransportState
  | StreamableHttpTransportState
  | StatefulHttpTransportState
  | StatelessHttpTransportState
  | LegacySseTransportState;

/**
 * SSE (Server-Sent Events) transport state
 */
export interface SseTransportState {
  type: 'sse';
  /** Last event ID for reconnection (per SSE spec) */
  lastEventId?: string;
  /** Connection keep-alive timestamp */
  lastPing?: number;
  /** Connection state */
  connectionState?: 'connecting' | 'open' | 'closed';
}

/**
 * Streamable HTTP transport state
 */
export interface StreamableHttpTransportState {
  type: 'streamable-http';
  /** Request sequence number */
  requestSeq: number;
  /** Active stream ID if streaming */
  activeStreamId?: string;
  /** Pending request IDs */
  pendingRequests?: string[];
}

/**
 * Stateful HTTP transport state
 */
export interface StatefulHttpTransportState {
  type: 'stateful-http';
  /** Request sequence number */
  requestSeq: number;
  /** Pending responses awaiting delivery */
  pendingResponses?: string[];
  /** Last activity timestamp */
  lastActivity?: number;
}

/**
 * Stateless HTTP transport state
 */
export interface StatelessHttpTransportState {
  type: 'stateless-http';
  /** Request count for rate limiting */
  requestCount: number;
  /** Window start for rate limiting */
  windowStart?: number;
}

/**
 * Legacy SSE transport state (for backwards compatibility)
 */
export interface LegacySseTransportState {
  type: 'legacy-sse';
  /** Message endpoint path */
  messagePath: string;
  /** Last event ID */
  lastEventId?: string;
  /** Connection state */
  connectionState?: 'connecting' | 'open' | 'closed';
}

/**
 * Session JWT payload - encodes both auth ref and transport context
 * This is the structure encrypted in the mcp-session-id header
 */
export interface SessionJwtPayload {
  /** Session ID (UUID) */
  sid: string;
  /** Authorization ID (token signature fingerprint) */
  aid: string;
  /** Transport protocol */
  proto: TransportProtocol;
  /** Node ID (for distributed systems) */
  nid: string;
  /** Issued at (epoch seconds) */
  iat: number;
  /** Expiration (epoch seconds) */
  exp?: number;
}

/**
 * Extended session JWT payload for stateless mode
 * Includes encrypted state and tokens
 */
export interface StatelessSessionJwtPayload extends SessionJwtPayload {
  /** Encrypted transport state (AES-256-GCM) */
  state?: string;
  /** Encrypted provider tokens (AES-256-GCM, for orchestrated mode) */
  tokens?: string;
}

/**
 * Stored session record (for stateful mode in Redis/memory)
 */
export interface StoredSession {
  /** The transport session data */
  session: TransportSession;
  /** Authorization ID reference */
  authorizationId: string;
  /** Encrypted provider tokens (for orchestrated mode) */
  tokens?: Record<string, EncryptedBlob>;
  /** Creation timestamp */
  createdAt: number;
  /** Last accessed timestamp */
  lastAccessedAt: number;
  /** Whether the MCP protocol initialization handshake was completed */
  initialized?: boolean;
  /**
   * Absolute maximum lifetime timestamp (epoch ms).
   * Session is invalid after this time regardless of access patterns.
   * This prevents indefinite session extension via sliding expiration.
   */
  maxLifetimeAt?: number;
  /** Client capabilities from the MCP initialize request, persisted for session recreation */
  clientCapabilities?: Record<string, unknown>;
  /** When another node took the session over from a stopped one (epoch ms) */
  reassignedAt?: number;
  /** The stopped node the session was taken over from */
  reassignedFrom?: string;
  /**
   * The skills that limit the session's tool calls, in the SDK's own format; empty when no skill is active.
   * A record without it was written by a version that did not store it.
   */
  skillSession?: string;
}

/**
 * Encrypted blob structure (AES-256-GCM)
 */
export interface EncryptedBlob {
  /** Algorithm identifier */
  alg: 'A256GCM';
  /** Key ID (for rotation) */
  kid?: string;
  /** Initialization vector (base64url) */
  iv: string;
  /** Authentication tag (base64url) */
  tag: string;
  /** Ciphertext (base64url) */
  data: string;
  /** Expiration hint (epoch seconds) */
  exp?: number;
  /** Additional metadata */
  meta?: Record<string, unknown>;
}

/**
 * Session store interface for stateful sessions
 */
export interface SessionStore {
  /**
   * Get a stored session by ID
   */
  get(sessionId: string): Promise<StoredSession | null>;

  /**
   * Store a session with optional TTL
   */
  set(sessionId: string, session: StoredSession, ttlMs?: number): Promise<void>;

  /**
   * Delete a session
   */
  delete(sessionId: string): Promise<void>;

  /**
   * Check if a session exists
   */
  exists(sessionId: string): Promise<boolean>;

  /**
   * Replace a stored session with what `change` makes of it, in one step: when another write came first, `change` is
   * asked again, with the session as it is stored then. Resolves to false when the session is not stored.
   */
  update(sessionId: string, change: (session: StoredSession) => StoredSession, ttlMs?: number): Promise<boolean>;

  /**
   * Allocate a new session ID
   */
  allocId(): string;
}

/**
 * Session storage configuration
 */
export type SessionStorageConfig =
  | { mode: 'stateless' }
  | { mode: 'stateful'; store: 'memory' }
  | { mode: 'stateful'; store: 'redis'; config: RedisConfig };

/**
 * Redis configuration of a session store, token storage or secure store: the connection, in any
 * form FrontMCP takes (`host`/`port`, a `url`, a Redis Cluster with `cluster`, or a `client` you
 * made, alone), and the store's key prefix and TTL.
 *
 * Since 1.14 `host` is optional (a `url`, `cluster: { nodes }` or `client` names the server instead);
 * `isRedisConnection()` tells whether a config names one.
 */
export interface RedisConfig extends RedisConnectionConfig {
  keyPrefix?: string;
  /** Default TTL in milliseconds for session extension on access (sliding expiration) */
  defaultTtlMs?: number;
}

/**
 * Security configuration options for session stores.
 * These options enable additional security hardening features.
 */
export interface SessionSecurityConfig {
  /**
   * Default maximum session lifetime in milliseconds.
   * Sessions will be invalidated after this time regardless of access.
   * Set to prevent indefinite session extension via sliding expiration.
   * @example 86400000 // 24 hours
   */
  maxLifetimeMs?: number;

  /**
   * Enable HMAC signing for stored sessions.
   * When enabled, sessions are signed to detect tampering.
   * Requires `signingSecret` or the MCP_SESSION_SECRET environment variable: without either, the store throws
   * `SessionSecretRequiredError` when it is built, in every environment.
   * @default false
   */
  enableSigning?: boolean;

  /**
   * Secret key for HMAC signing.
   * If not provided, falls back to MCP_SESSION_SECRET environment variable.
   */
  signingSecret?: string;

  /**
   * Enable rate limiting for session lookups.
   * Protects against session enumeration attacks.
   * @default false
   */
  enableRateLimiting?: boolean;

  /**
   * Rate limiting configuration.
   * Only used if enableRateLimiting is true.
   */
  rateLimiting?: {
    /** Time window in milliseconds. @default 60000 */
    windowMs?: number;
    /** Maximum requests per window. @default 100 */
    maxRequests?: number;
  };
}

/**
 * When a stored session stops being valid regardless of access: the earlier of its own `maxLifetimeAt` and
 * `createdAt + maxLifetimeMs`, or undefined when neither is set.
 */
export function sessionMaxLifetimeAt(session: StoredSession, maxLifetimeMs?: number): number | undefined {
  const configured = maxLifetimeMs && maxLifetimeMs > 0 ? session.createdAt + maxLifetimeMs : undefined;
  const deadlines = [session.maxLifetimeAt, configured].filter((deadline): deadline is number => !!deadline);
  return deadlines.length > 0 ? Math.min(...deadlines) : undefined;
}

// ============================================
// Zod Schemas
// ============================================

export const transportProtocolSchema = z.enum([
  'legacy-sse',
  'sse',
  'streamable-http',
  'stateful-http',
  'stateless-http',
]);

export const sseTransportStateSchema = z.object({
  type: z.literal('sse'),
  lastEventId: z.string().optional(),
  lastPing: z.number().optional(),
  connectionState: z.enum(['connecting', 'open', 'closed']).optional(),
});

export const streamableHttpTransportStateSchema = z.object({
  type: z.literal('streamable-http'),
  requestSeq: z.number(),
  activeStreamId: z.string().optional(),
  pendingRequests: z.array(z.string()).optional(),
});

export const statefulHttpTransportStateSchema = z.object({
  type: z.literal('stateful-http'),
  requestSeq: z.number(),
  pendingResponses: z.array(z.string()).optional(),
  lastActivity: z.number().optional(),
});

export const statelessHttpTransportStateSchema = z.object({
  type: z.literal('stateless-http'),
  requestCount: z.number(),
  windowStart: z.number().optional(),
});

export const legacySseTransportStateSchema = z.object({
  type: z.literal('legacy-sse'),
  messagePath: z.string(),
  lastEventId: z.string().optional(),
  connectionState: z.enum(['connecting', 'open', 'closed']).optional(),
});

export const transportStateSchema = z.discriminatedUnion('type', [
  sseTransportStateSchema,
  streamableHttpTransportStateSchema,
  statefulHttpTransportStateSchema,
  statelessHttpTransportStateSchema,
  legacySseTransportStateSchema,
]);

export const transportSessionSchema = z.object({
  id: z.string(),
  authorizationId: z.string(),
  protocol: transportProtocolSchema,
  createdAt: z.number(),
  expiresAt: z.number().optional(),
  nodeId: z.string(),
  clientFingerprint: z.string().optional(),
  transportState: transportStateSchema.optional(),
});

export const sessionJwtPayloadSchema = z.object({
  sid: z.string(),
  aid: z.string(),
  proto: transportProtocolSchema,
  nid: z.string(),
  iat: z.number(),
  exp: z.number().optional(),
});

export const encryptedBlobSchema = z.object({
  alg: z.literal('A256GCM'),
  kid: z.string().optional(),
  iv: z.string(),
  tag: z.string(),
  data: z.string(),
  exp: z.number().optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

export const storedSessionSchema = z.object({
  session: transportSessionSchema,
  authorizationId: z.string(),
  tokens: z.record(z.string(), encryptedBlobSchema).optional(),
  createdAt: z.number(),
  lastAccessedAt: z.number(),
  initialized: z.boolean().optional(),
  maxLifetimeAt: z.number().optional(),
  clientCapabilities: z.record(z.string(), z.unknown()).optional(),
  reassignedAt: z.number().optional(),
  reassignedFrom: z.string().optional(),
  skillSession: z.string().optional(),
});

const redisClusterNodeSchema = z.union([
  z.string().trim().min(1),
  z.object({ host: z.string().trim().min(1), port: z.number().int().positive().max(65535).optional() }),
]);

/** `true`: the host (or url) is a Redis Cluster endpoint; or `{ nodes, options }`. */
const redisClusterSchema = z.union([
  z.boolean(),
  z.object({
    nodes: z.array(redisClusterNodeSchema).optional(),
    options: z.record(z.string(), z.unknown()).optional(),
  }),
]);

/** The connection fields a `client` replaces. */
const CONNECTION_FIELDS = ['host', 'port', 'password', 'db', 'tls', 'url', 'cluster'] as const;

/**
 * A Redis config in any form: a `host` (as before, with port 6379, db 0 and no TLS by default), a
 * `redis://` / `rediss://` `url` (the fields beside it fill in what it leaves out), cluster seed
 * nodes (`cluster: { nodes }`), or a `client` you made, alone. With `cluster`, the database is 0.
 */
export const redisConfigSchema = z
  .object({
    provider: z.literal('redis').optional(),
    url: z.string().trim().min(1).optional(),
    host: z.string().min(1).optional(),
    port: z.number().int().positive().optional(),
    password: z.string().optional(),
    db: z.number().int().nonnegative().optional(),
    tls: z.boolean().optional(),
    cluster: redisClusterSchema.optional(),
    client: z
      .custom<RedisClientInput>((value) => value === undefined || isRedisClientInput(value), {
        error: (issue) => redisClientProblem(issue.input) ?? UNSUPPORTED_REDIS_CLIENT_MESSAGE,
      })
      .optional(),
    keyPrefix: z.string().optional().default('mcp:session:'),
    defaultTtlMs: z.number().int().positive().optional().default(3600000), // 1 hour default
  })
  .superRefine((val, ctx) => {
    if (val.client !== undefined) {
      const beside = CONNECTION_FIELDS.filter((field) => val[field] !== undefined);
      if (beside.length > 0) {
        ctx.addIssue({
          code: 'custom',
          message: `redis.client carries its own connection; drop ${beside.join(', ')} beside it`,
          path: ['client'],
        });
      }
      return;
    }
    const hasNodes = typeof val.cluster === 'object' && (val.cluster.nodes?.length ?? 0) > 0;
    if (val.host === undefined && val.url === undefined && !hasNodes) {
      ctx.addIssue({ code: 'custom', message: 'redis needs host, url, cluster.nodes or client', path: ['host'] });
      return;
    }
    if (val.url !== undefined) {
      const merge = mergeRedisUrlFields(val.url, val);
      if (!merge) {
        ctx.addIssue({ code: 'custom', message: 'redis.url must be a redis:// or rediss:// URL', path: ['url'] });
        return;
      }
      if (merge.conflicts.length > 0) {
        ctx.addIssue({ code: 'custom', message: describeRedisUrlConflicts(merge.conflicts), path: ['url'] });
        return;
      }
    }
    const cluster = val.cluster === true || typeof val.cluster === 'object';
    if (cluster && val.db !== undefined && val.db !== 0) {
      ctx.addIssue({
        code: 'custom',
        message: `redis.db is ${val.db}, but a Redis Cluster has database 0 only`,
        path: ['db'],
      });
    }
  })
  .transform((val) =>
    // A host config gets the defaults it always had; a url's own port/db/TLS must not be overridden
    val.host !== undefined && val.url === undefined && val.client === undefined
      ? { ...val, host: val.host, port: val.port ?? 6379, db: val.db ?? 0, tls: val.tls ?? false }
      : val,
  );
