// common/types/options/transport/schema.ts
//
// Transport configuration schema with protocol presets and simplified structure.
// Uses explicit interfaces from interfaces.ts for IDE autocomplete.

import { internalZ as z } from '@frontmcp/lazy-zod';
import { isServerless } from '@frontmcp/utils';

import { parseShapes } from '../../../metadata/parse-shapes';
import { type RawZodShape } from '../../common.types';
import { redisOptionsSchema } from '../redis';
// Import session types for internal use (already exported from session folder)
import { platformDetectionConfigSchema, type PlatformDetectionConfig } from '../session';
import { sqliteOptionsSchema } from '../sqlite';
// Import types from interfaces file
// Note: SessionMode, PlatformMappingEntry, PlatformDetectionConfig
// are already exported from session.options.ts - we only import them here for internal use
import type {
  DistributedEnabled,
  EventStoreConfig,
  PersistenceConfig,
  ProtocolConfig,
  ProtocolPreset,
  TransportOptionsInterface,
  TransportSessionsOptions,
  TransportSseOptions,
} from './interfaces';

// Re-export transport-specific types (not duplicated from session.options.ts)
export type {
  TransportOptionsInterface,
  PersistenceConfig,
  ProtocolConfig,
  ProtocolPreset,
  DistributedEnabled,
  EventStoreConfig,
};

// ============================================
// PROTOCOL PRESETS
// ============================================

/**
 * Protocol preset definitions.
 *
 * Maps preset names to their expanded protocol configurations.
 */
export const PROTOCOL_PRESETS: Record<ProtocolPreset, Required<ProtocolConfig>> = {
  /**
   * Legacy (default): Modern + legacy SSE support.
   * Best for backwards compatibility with older clients.
   */
  legacy: {
    sse: true,
    streamable: true,
    json: false,
    stateless: false,
    legacy: true,
    strictSession: true,
  },

  /**
   * Modern: SSE + streamable HTTP with strict sessions.
   * Best for production deployments with session management.
   */
  modern: {
    sse: true,
    streamable: true,
    json: false,
    stateless: false,
    legacy: false,
    strictSession: true,
  },

  /**
   * Stateless API: No sessions, pure request/response.
   * Best for public APIs and serverless functions.
   */
  'stateless-api': {
    sse: false,
    streamable: false,
    json: false,
    stateless: true,
    legacy: false,
    strictSession: false,
  },

  /**
   * Full: All protocols enabled, maximum compatibility.
   * Best when supporting diverse client types.
   */
  full: {
    sse: true,
    streamable: true,
    json: true,
    stateless: true,
    legacy: true,
    strictSession: false,
  },
};

/**
 * Expand a protocol preset or config to a full ProtocolConfig with all fields.
 *
 * @param protocol - Protocol preset name or custom config
 * @returns Fully expanded protocol configuration
 *
 * @example Preset expansion
 * ```typescript
 * expandProtocolConfig('modern')
 * // { sse: true, streamable: true, json: false, stateless: false, legacy: false, strictSession: true }
 * ```
 *
 * @example Custom config with defaults
 * ```typescript
 * expandProtocolConfig({ json: true })
 * // { sse: true, streamable: true, json: true, stateless: false, legacy: false, strictSession: true }
 * ```
 */
export function expandProtocolConfig(protocol: ProtocolPreset | ProtocolConfig | undefined): Required<ProtocolConfig> {
  // Default to 'legacy' if not specified
  if (!protocol) {
    return { ...PROTOCOL_PRESETS.legacy };
  }

  // If string, use preset
  if (typeof protocol === 'string') {
    return { ...PROTOCOL_PRESETS[protocol] };
  }

  // Custom config - merge with legacy defaults
  return {
    sse: protocol.sse ?? PROTOCOL_PRESETS.legacy.sse,
    streamable: protocol.streamable ?? PROTOCOL_PRESETS.legacy.streamable,
    json: protocol.json ?? PROTOCOL_PRESETS.legacy.json,
    stateless: protocol.stateless ?? PROTOCOL_PRESETS.legacy.stateless,
    legacy: protocol.legacy ?? PROTOCOL_PRESETS.legacy.legacy,
    strictSession: protocol.strictSession ?? PROTOCOL_PRESETS.legacy.strictSession,
  };
}

/** Whether a Node server on this protocol keeps no sessions: each request is served on its own (`'stateless-api'`). */
export function isSessionlessProtocol(protocol: ProtocolPreset | ProtocolConfig | undefined): boolean {
  const { stateless, sse, streamable, json, legacy } = expandProtocolConfig(protocol);
  return stateless && !sse && !streamable && !json && !legacy;
}

// ============================================
// INTERNAL LEGACY FLAG CONVERSION
// ============================================

/**
 * Protocol flags in the format decide-request-intent.utils.ts reads.
 */
export interface LegacyProtocolFlags {
  enableLegacySSE: boolean;
  enableSseListener: boolean;
  enableStreamableHttp: boolean;
  enableStatelessHttp: boolean;
  enableStatefulHttp: boolean;
  requireSessionForStreamable: boolean;
}

/**
 * Convert protocol config to legacy boolean flags.
 * Used internally to maintain compatibility with decision logic.
 * @internal
 */
export function toLegacyProtocolFlags(protocol: ProtocolPreset | ProtocolConfig | undefined): LegacyProtocolFlags {
  const expanded = expandProtocolConfig(protocol);
  return {
    enableLegacySSE: expanded.legacy,
    enableSseListener: expanded.sse,
    enableStreamableHttp: expanded.streamable,
    enableStatelessHttp: expanded.stateless,
    enableStatefulHttp: expanded.json,
    requireSessionForStreamable: expanded.strictSession,
  };
}

// ============================================
// PLATFORM DETECTION SCHEMAS
// ============================================

// Note: platformMappingEntrySchema and platformDetectionConfigSchema
// are already exported from session folder - import for internal use

/** The longest delay a timer keeps: Node and browsers run a longer one after 1 ms. */
const MAX_HEARTBEAT_MS = 2_147_483_647;

// ============================================
// PROTOCOL CONFIG SCHEMA
// ============================================

const protocolConfigSchema = z.object({
  sse: z.boolean().optional(),
  streamable: z.boolean().optional(),
  json: z.boolean().optional(),
  stateless: z.boolean().optional(),
  legacy: z.boolean().optional(),
  strictSession: z.boolean().optional(),
});

const protocolPresetSchema = z.enum(['modern', 'legacy', 'stateless-api', 'full']);

const protocolSchema = z.union([protocolPresetSchema, protocolConfigSchema]);

// ============================================
// PERSISTENCE CONFIG SCHEMA (SIMPLIFIED)
// ============================================

/**
 * Simplified persistence config — no explicit 'enabled' flag (issue #401).
 * - `false`: Explicitly disable persistence (wins over auto-enable).
 * - `object`: Enable with this config. `redis` and `sqlite` are mutually
 *   exclusive within a single persistence block (see the refine below).
 * - `undefined`: Auto-enable using the top-level `sqlite` block on
 *   `@FrontMcp` when one is configured. Top-level `redis` is NOT
 *   auto-threaded — opt in by setting `persistence.redis` explicitly.
 */
export const persistenceConfigSchema = z
  .object({
    redis: redisOptionsSchema.optional(),
    sqlite: sqliteOptionsSchema.optional(),
    defaultTtlMs: z.number().int().positive().optional(),
    sessionCheckTimeoutMs: z.number().int().positive().optional(),
  })
  .refine((cfg) => !(cfg.redis && cfg.sqlite), {
    message: 'Invalid persistence config: choose either redis or sqlite, not both',
    path: ['sqlite'],
  });

// ============================================
// EVENT STORE CONFIG SCHEMA
// ============================================

/**
 * EventStore configuration schema for SSE resumability support.
 *
 * When enabled, clients can reconnect and resume missed SSE messages.
 * By default, EventStore is disabled because Claude.ai's client
 * doesn't handle priming events correctly.
 */
export const eventStoreConfigSchema = z.object({
  enabled: z.boolean().default(false),
  // 'sqlite' is supported by createEventStore and the TS interface but was
  // missing from this enum, so a valid `provider: 'sqlite'` config failed
  // validation.
  provider: z.enum(['memory', 'redis', 'sqlite']).optional().default('memory'),
  maxEvents: z.number().int().positive().optional().default(10000),
  ttlMs: z.number().int().positive().optional().default(300000),
  redis: redisOptionsSchema.optional(),
  sqlite: sqliteOptionsSchema.optional(),
});

// ============================================
// TRANSPORT OPTIONS SCHEMA
// ============================================

/**
 * Transport options schema - the canonical Zod schema for transport configuration.
 *
 * Uses the TransportOptionsInterface for type sync validation.
 */
const transportOptionsShape = {
  // ============================================
  // Session Lifecycle
  // ============================================

  sessionMode: z
    .never({
      error:
        "transport.sessionMode is removed (BC2-053): sessions follow transport.protocol; 'stateless-api' serves without them",
    })
    .optional(),

  platformDetection: platformDetectionConfigSchema.optional(),

  // ============================================
  // Protocol Configuration (NEW)
  // ============================================

  protocol: protocolSchema.optional().default('legacy'),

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
   * Defaults to `'2026-07-28'` on V8-isolate runtimes (Cloudflare Workers and
   * friends), where statelessness is the natural fit and sessions cost a
   * Durable Object; and to `'legacy'` everywhere else, so existing Node
   * deployments are untouched.
   *
   * Over stdio (`'legacy'` by default) it applies until the connection sends `initialize`.
   *
   * In production, a server served over HTTP with `'legacy'` refuses to start without `MCP_SESSION_SECRET`, which
   * encrypts session ids. With `'2026-07-28'` it starts, and `/readyz` reports the missing secret as degraded. A server
   * that keeps no sessions needs no secret: `protocol: 'stateless-api'`, and `createFetchHandler()`.
   */
  defaultProtocolVersion: z.enum(['2026-07-28', 'legacy']).optional(),

  // ============================================
  // Persistence Configuration (SIMPLIFIED)
  // ============================================

  persistence: z.union([z.literal(false), persistenceConfigSchema]).optional(),

  // ============================================
  // Distributed Mode (FLATTENED)
  // ============================================

  distributedMode: z
    .union([z.boolean(), z.literal('auto')])
    .optional()
    .default(false),

  providerCaching: z.boolean().optional(),

  // ============================================
  // EventStore Configuration
  // ============================================

  eventStore: eventStoreConfigSchema.optional(),

  sse: z
    .object({
      heartbeatMs: z
        .union([
          z
            .number()
            .int()
            .nonnegative('transport.sse.heartbeatMs must be 0 or more')
            .max(
              MAX_HEARTBEAT_MS,
              `transport.sse.heartbeatMs must be at most ${MAX_HEARTBEAT_MS} ms (about 24.8 days)`,
            ),
          z.literal(false),
        ])
        .optional(),
      maxUnsentBytes: z
        .union([z.number().int().positive('transport.sse.maxUnsentBytes must be greater than 0'), z.literal(false)])
        .optional(),
      maxUnsentBytesTotal: z
        .union([
          z.number().int().positive('transport.sse.maxUnsentBytesTotal must be greater than 0'),
          z.literal(false),
        ])
        .optional(),
      minBytesPerSecond: z
        .union([z.number().nonnegative('transport.sse.minBytesPerSecond must be 0 or more'), z.literal(false)])
        .optional(),
      stallTimeoutMs: z
        .union([
          z
            .number()
            .int()
            .nonnegative('transport.sse.stallTimeoutMs must be 0 or more')
            .max(
              MAX_HEARTBEAT_MS,
              `transport.sse.stallTimeoutMs must be at most ${MAX_HEARTBEAT_MS} ms (about 24.8 days)`,
            ),
          z.literal(false),
        ])
        .optional(),
    } satisfies RawZodShape<TransportSseOptions>)
    .optional(),

  sessions: z
    .object({
      idleTimeoutMs: z
        .union([
          z
            .number()
            .int()
            .nonnegative('transport.sessions.idleTimeoutMs must be 0 or more')
            .max(
              MAX_HEARTBEAT_MS,
              `transport.sessions.idleTimeoutMs must be at most ${MAX_HEARTBEAT_MS} ms (about 24.8 days)`,
            ),
          z.literal(false),
        ])
        .optional(),
      maxSessions: z
        .union([z.number().int().nonnegative('transport.sessions.maxSessions must be 0 or more'), z.literal(false)])
        .optional(),
      maxClientDataBytes: z
        .number()
        .int()
        .positive('transport.sessions.maxClientDataBytes must be 1 or more')
        .optional(),
      missingSessionStatus: z.union([z.literal(200), z.literal(400)]).optional(),
    } satisfies RawZodShape<TransportSessionsOptions>)
    .optional(),
} satisfies RawZodShape<TransportOptionsInterface>;

export const transportOptionsSchema = z.object(transportOptionsShape);

parseShapes.transport = transportOptionsShape;

// ============================================
// TYPE EXPORTS
// ============================================

/**
 * Transport options type (with defaults applied).
 * This is the output type after Zod parsing.
 */
export type TransportOptions = z.infer<typeof transportOptionsSchema>;

/**
 * Transport options input type (for user configuration).
 * Uses the explicit interface for better IDE autocomplete.
 */
export type TransportOptionsInput = TransportOptionsInterface;

/**
 * Persistence configuration type (with defaults applied)
 */
export type TransportPersistenceConfig = z.infer<typeof persistenceConfigSchema>;

/**
 * Persistence configuration input type
 */
export type TransportPersistenceConfigInput = z.input<typeof persistenceConfigSchema>;

/**
 * Platform detection configuration type
 */
export type PlatformDetectionConfigType = z.infer<typeof platformDetectionConfigSchema>;

// ============================================
// DISTRIBUTED MODE HELPERS
// ============================================

/**
 * Distributed mode configuration input type (for user configuration)
 */
export type DistributedConfigInput = {
  enabled?: DistributedEnabled;
  providerCaching?: boolean;
};

/**
 * Check if distributed mode is enabled based on configuration.
 * Handles 'auto' detection for serverless environments.
 */
export function isDistributedMode(distributedMode?: DistributedEnabled): boolean {
  if (distributedMode === true) return true;
  if (distributedMode === false || distributedMode === undefined) return false;

  // Auto-detect serverless environment
  if (distributedMode === 'auto') {
    return isServerless();
  }

  return false;
}

/**
 * Get effective provider caching setting based on distributed config.
 */
export function shouldCacheProviders(distributedMode?: DistributedEnabled, providerCaching?: boolean): boolean {
  // If explicitly set, use that value
  if (providerCaching !== undefined) {
    return providerCaching;
  }

  // Default: disable caching when distributed mode is enabled
  return !isDistributedMode(distributedMode);
}

// ============================================
// TRANSPORT CONFIG EXPANSION FOR INTERNAL USE
// ============================================

/**
 * Expanded transport configuration for internal use.
 * Contains legacy boolean flags for backward compatibility with internal code.
 * @internal
 */
export interface ExpandedTransportConfig extends LegacyProtocolFlags {
  platformDetection?: PlatformDetectionConfig;
  persistence?: false | TransportPersistenceConfig;
  distributedMode: DistributedEnabled;
  providerCaching?: boolean;
}

/**
 * Expand transport options to include legacy boolean flags.
 * Used internally to maintain compatibility with decision logic.
 * @internal
 */
export function expandTransportConfig(config: TransportOptions): ExpandedTransportConfig {
  const legacyFlags = toLegacyProtocolFlags(config.protocol);

  return {
    platformDetection: config.platformDetection,
    persistence: config.persistence,
    distributedMode: config.distributedMode,
    providerCaching: config.providerCaching,
    ...legacyFlags,
  };
}
