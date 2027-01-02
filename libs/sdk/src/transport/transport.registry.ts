// server/transport/transport.registry.ts
import type { SessionStore, StoredSession } from '@frontmcp/auth';
import { getMachineId, runSharedWork, sha256Hex, startSharedWork } from '@frontmcp/utils';

import { createSessionStore, type SessionStoreFactoryOptions } from '../auth/session/session-store.factory';
import { isDeploymentSessionId } from '../auth/session/utils/session-id.utils';
import type { ServerRequest, ServerResponse, TransportPersistenceConfigInput } from '../common';
import type { RedisOptions } from '../common/types/options/redis';
import { sessionIdPresentedBy } from '../common/utils/auth-info.utils';
import { countBuiltin } from '../common/utils/builtin-counters';
import { sessionKeysPrefix } from '../common/utils/server-keys.utils';
import {
  InvalidTransportSessionError,
  SessionClaimConflictError,
  SessionEndUnconfirmedError,
  SessionLimitReachedError,
} from '../errors/transport.errors';
import { canOpenSessions } from '../front-mcp/session-secret.check';
import type { ClaimedSessionInfo } from '../ha';
import type { ClientCapabilities } from '../notification/notification.service';
import type { Scope } from '../scope';
import { loadSseTransport } from './adapters/transport.sse.adapter';
import { loadStreamableHttpTransport } from './adapters/transport.streamable-http.adapter';
import { deriveChannelKey } from './channel-signature';
import HandleMcp20260728Flow from './flows/handle.mcp-20260728.flow';
import HandleSseFlow from './flows/handle.sse.flow';
import HandleStatelessHttpFlow from './flows/handle.stateless-http.flow';
import HandleStreamableHttpFlow from './flows/handle.streamable-http.flow';
import { isInProcessSessionId } from './in-process-session-id';
import { isRelayedRequest } from './relay/relay-http';
import {
  isSessionEndPubSub,
  SESSION_END_CONFIRM_TIMEOUT_MS,
  SESSION_END_RETRY_AFTER_SECONDS,
  SessionEndChannel,
  type SessionEndPubSub,
} from './session-end-channel';
import { DEFAULT_SESSION_IDLE_TIMEOUT_MS } from './session-idle-timeout';
import { LocalTransporter } from './transport.local';
import { RemoteTransporter } from './transport.remote';
import {
  STATELESS_SESSION_ID,
  type RemoteLocation,
  type TransportBus,
  type Transporter,
  type TransportKey,
  type TransportRegistryBucket,
  type TransportTokenBucket,
  type TransportType,
  type TransportTypeBucket,
} from './transport.types';
import { UnremovedSessions } from './unremoved-sessions';

/** Backoff bounds for reconnecting a session store that was unreachable at startup. */
const SESSION_STORE_RETRY_BASE_MS = 1000;
const SESSION_STORE_RETRY_MAX_MS = 30000;

/**
 * Default for `transport.persistence.sessionCheckTimeoutMs`: how long a request for a session held in
 * memory waits for the session store to confirm the session before it is served from memory anyway.
 */
const DEFAULT_SESSION_CHECK_TIMEOUT_MS = 500;

/** How often a node re-advertises a session it keeps serving (the bus entry lives one hour). */
const BUS_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

/** Longest session id the distributed routing looks up (ids are ~200 characters). */
const MAX_ROUTABLE_SESSION_ID_LENGTH = 4096;

/** How many sessions a node remembers as ended on every instance, so a repeated DELETE does not ask them again. */
const MAX_CONFIRMED_ENDS = 10_000;

/** Session protocols: each session lives on one node, can be relayed to it, and has a place in `maxSessions`. */
const RELAYABLE_TYPES: ReadonlySet<TransportType> = new Set<TransportType>(['streamable-http', 'sse']);

/** Wait for `work`, at most `ms`; its failure is not waited on either. */
async function withinMs(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  await Promise.race([work.catch(() => undefined), elapsed]).finally(() => clearTimeout(timer));
}

/** `transport.sessions.maxSessions` by default. */
export const DEFAULT_MAX_SESSIONS = 10_000;

/** A new session looks for sessions to release at most this often. */
const SESSION_SWEEP_INTERVAL_MS = 1_000;

/** The longest wait between two periodic looks for sessions to release. */
const MAX_SESSION_SWEEP_PERIOD_MS = 60_000;

/** A `transport.sessions` value: a positive number, or `undefined` for none. */
function positiveOrNone(value: number | false | undefined, fallback: number): number | undefined {
  const resolved = value === undefined ? fallback : value;
  return typeof resolved === 'number' && resolved > 0 ? resolved : undefined;
}

interface SessionLife {
  key: TransportKey;
  /** Who holds the session, see `sessionHolderOf`. */
  holder: string;
  /** The last request of the session, or the last look that found its streams closed after they were open. */
  lastActiveAt: number;
  /** Whether the last look over the session found a request or stream of it open. */
  streamsOpen?: boolean;
  /** When the session's id stops resuming it, in epoch milliseconds. */
  expiresAt?: number;
}

export class TransportService {
  readonly ready: Promise<void>;
  private readonly byType: TransportRegistryBucket = new Map();
  private readonly distributed: boolean;
  private readonly bus?: TransportBus;
  private readonly scope: Scope;

  /**
   * Session history cache for tracking if sessions were ever created.
   * Used to differentiate between "session never initialized" (HTTP 400) and
   * "session expired/terminated" (HTTP 404) per MCP Spec 2025-11-25.
   *
   * Key: JSON-encoded {type, tokenHash, sessionId}, Value: creation timestamp
   * Note: We use JSON instead of colon-delimiter because sessionId can contain colons.
   */
  private readonly sessionHistory: Map<string, number> = new Map();
  private readonly MAX_SESSION_HISTORY = 10000;

  /**
   * Session store for transport persistence (Redis or Upstash)
   * Used to persist session metadata across server restarts
   */
  private sessionStore?: SessionStore & {
    ping?: () => Promise<boolean>;
    disconnect?: () => Promise<void>;
    /** SQLite stores expose synchronous (or void-returning async) close — releases the underlying file handle. */
    close?: () => void | Promise<void>;
  };

  /**
   * Transport persistence configuration
   * - `false`: Explicitly disabled
   * - `object`: Enabled with config (redis, defaultTtlMs)
   * - `undefined`: Not configured
   */
  private persistenceConfig?: false | TransportPersistenceConfigInput;

  /**
   * Pending store configuration for async initialization. Either a Redis/Upstash
   * shape or a `{ sqlite: ... }` shape — discriminated in `createSessionStore`.
   */
  private pendingStoreConfig?: SessionStoreFactoryOptions;

  /** Set when the configured backend is SQLite. Used for telemetry-only branching. */
  private backendKind: 'redis' | 'upstash' | 'sqlite' | undefined;

  /**
   * Stable key prefix for transport session keys, persisted from config at construction time.
   * Unlike pendingStoreConfig (cleared after init), this remains available for HA takeover lookups.
   */
  private transportKeyPrefix = 'mcp:transport:';

  /**
   * Whether a session store backend was configured (regardless of current connection state).
   * Set once during constructor when persistence config has redis or sqlite.
   * Used by pingSessionStore() to distinguish "not configured" from "configured but unavailable".
   */
  private sessionStoreConfigured = false;

  /**
   * Mutex map for preventing concurrent transport creation for the same key.
   * Key: JSON-encoded {t: type, h: tokenHash, s: sessionId}, Value: Promise that resolves when creation completes
   */
  private readonly creationMutex: Map<string, Promise<Transporter>> = new Map();

  // Each transport class loads with the first session that uses it, so a stdio server loads neither.
  private async newLocalTransporter(
    key: TransportKey,
    res: ServerResponse,
    onDispose: () => void,
  ): Promise<LocalTransporter> {
    if (key.type === 'streamable-http' || key.type === 'stateless-http') {
      await loadStreamableHttpTransport();
    } else if (key.type === 'sse') {
      await loadSseTransport();
    }
    return new LocalTransporter(this.scope, key, res, onDispose);
  }

  /**
   * Get the default TTL for session persistence.
   * Returns undefined if persistence is disabled or not configured.
   */
  private getDefaultTtlMs(): number | undefined {
    if (this.resolvedTtlMs !== undefined) return this.resolvedTtlMs;
    return typeof this.persistenceConfig === 'object' ? this.persistenceConfig?.defaultTtlMs : undefined;
  }

  /**
   * TTL resolved from `persistence.defaultTtlMs`, then `persistence.redis.defaultTtlMs`, then 1 hour.
   * Set only when a persistence backend is configured.
   */
  private resolvedTtlMs: number | undefined;

  /** Store config kept after a successful create so a failed ping can be retried. */
  private storeRetryConfig?: SessionStoreFactoryOptions;
  private storeRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private storeRetryAttempt = 0;
  private destroyed = false;

  /** Last time a request refreshed the stored session's TTL, by session id. */
  private readonly lastTtlRefreshAt = new Map<string, number>();

  /** Last time a request re-advertised a served session on the transport bus, by session id. */
  private readonly lastBusRefreshAt = new Map<string, number>();

  /** Session ids with a transport on this node (any type / token), with their transport count. */
  private readonly localSessionIds = new Map<string, number>();

  /** The HA liveness generation in which this node last confirmed it owns a local session, by session id. */
  private readonly ownershipGeneration = new Map<string, number>();

  /** Sessions whose local transports are being dropped because another node owns them now. */
  private readonly relinquishing = new Set<string>();

  /** Local sessions whose stored record this node wrote or read: a missing record means the session ended. */
  private readonly storedLocalSessions = new Set<string>();

  /** Local sessions whose record is gone, or does not tell which skills are active: their next request ends them here. */
  private readonly lostSessions = new Set<string>();

  /** The first writes of new sessions' records that have not settled yet, by session id. */
  private readonly recordsBeingStored = new Map<string, Promise<void>>();

  /** How long the per-request check of a session held in memory waits for the session store. */
  private readonly sessionCheckTimeoutMs: number;

  /** Session-store reads of the per-request check that have not settled yet, by read and session. */
  private readonly pendingSessionChecks = new Map<string, Promise<unknown>>();

  /** For each session, the handover reads that timed out and have not settled yet. */
  private readonly silentHandoverReads = new Map<string, number>();

  /**
   * Outside distributed mode, with a Redis session store: the channel on which a DELETE asks the other
   * instances sharing the store to close the session, and waits for them (#1446).
   */
  private sessionEndChannel?: SessionEndChannel;
  /** Whether the store carries the channel (Redis): without a subscription, a DELETE's end is then unconfirmed. */
  private sessionEndChannelExpected = false;
  /** The subscription to the channel while it is being made. */
  private sessionEndChannelStart?: Promise<void>;
  private sessionEndRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private sessionEndRetryAttempt = 0;

  /** The sessions held here, by session key, with their last request and end of life. */
  private readonly sessionLives = new Map<string, SessionLife>();
  private readonly sessionIdleTimeoutMs: number | undefined;
  private readonly maxSessions: number | undefined;
  private sessionSweepTimer: ReturnType<typeof setInterval> | undefined;
  private lastSessionSweepAt = 0;
  /** The holders of new sessions that passed the capacity check and are being created, not yet in `sessionLives`. */
  private readonly reservedSessionPlaces = new Set<Pick<SessionLife, 'holder'>>();

  /** Sessions this node is recreating from the store, with how many recreations are in flight. */
  private readonly recreatingSessions = new Map<string, number>();
  /** Sessions a DELETE ended while this node was recreating them: the recreation does not restore them. */
  private readonly endedWhileRecreating = new Set<string>();

  /** Sessions every instance confirmed closed after a DELETE through this one, oldest first. */
  private readonly confirmedEnds = new Set<string>();
  /** The sessions that ended here and whose stored record the store has not removed. */
  private readonly unremovedSessions: UnremovedSessions;
  /** The request to the other instances in flight for a session, shared by DELETEs that repeat it meanwhile. */
  private readonly pendingEnds = new Map<string, Promise<void>>();

  /**
   * Redis key prefix under which session records are stored.
   * The session store appends `session:` to the transport key prefix.
   */
  getSessionKeyPrefix(): string {
    return `${this.transportKeyPrefix}session:`;
  }

  constructor(scope: Scope, persistenceConfig?: false | TransportPersistenceConfigInput, bus?: TransportBus) {
    this.scope = scope;
    this.unremovedSessions = new UnremovedSessions(scope.logger);
    this.persistenceConfig = persistenceConfig;
    this.distributed = !!bus;
    this.bus = bus;
    this.sessionCheckTimeoutMs =
      (persistenceConfig !== false ? persistenceConfig?.sessionCheckTimeoutMs : undefined) ??
      DEFAULT_SESSION_CHECK_TIMEOUT_MS;
    const sessionsConfig = scope.metadata?.transport?.sessions;
    this.sessionIdleTimeoutMs = positiveOrNone(sessionsConfig?.idleTimeoutMs, DEFAULT_SESSION_IDLE_TIMEOUT_MS);
    this.maxSessions = positiveOrNone(sessionsConfig?.maxSessions, DEFAULT_MAX_SESSIONS);

    // Initialize session store if persistence is enabled. Simplified format:
    //   false       = explicitly disabled
    //   { redis }   = Redis/Upstash backend
    //   { sqlite }  = SQLite backend (issue #401)
    //   undefined   = not configured
    if (persistenceConfig !== false && persistenceConfig?.sqlite) {
      this.sessionStoreConfigured = true;
      this.backendKind = 'sqlite';
      const sqliteConfig = persistenceConfig.sqlite;
      // SQLite has no keyPrefix option, so its keys always start with this server's own prefix
      this.transportKeyPrefix = sessionKeysPrefix(undefined, scope.metadata?.info?.name ?? '');
      this.resolvedTtlMs = persistenceConfig.defaultTtlMs ?? 3600000;
      this.pendingStoreConfig = {
        sqlite: sqliteConfig,
        keyPrefix: this.transportKeyPrefix,
        defaultTtlMs: this.resolvedTtlMs,
      };

      this.scope.logger.info('[TransportService] sqlite session store will be initialized for transport persistence');
    } else if (persistenceConfig !== false && persistenceConfig?.redis) {
      this.sessionStoreConfigured = true;

      // Use factory to create appropriate session store based on provider
      const redisConfig = persistenceConfig.redis;
      const providerType = 'provider' in redisConfig ? redisConfig.provider : 'redis';
      this.backendKind = providerType === 'upstash' ? 'upstash' : 'redis';

      this.transportKeyPrefix = sessionKeysPrefix(redisConfig.keyPrefix, scope.metadata?.info?.name ?? '');
      this.resolvedTtlMs =
        persistenceConfig.defaultTtlMs ?? (redisConfig as { defaultTtlMs?: number }).defaultTtlMs ?? 3600000;
      this.pendingStoreConfig = {
        ...redisConfig,
        keyPrefix: this.transportKeyPrefix,
        defaultTtlMs: this.resolvedTtlMs,
      } as RedisOptions;

      this.scope.logger.info(
        `[TransportService] ${providerType} session store will be initialized for transport persistence`,
      );
    }

    this.storeRetryConfig = this.pendingStoreConfig;
    this.ready = this.initialize();
  }

  private async initialize() {
    if (this.pendingStoreConfig) {
      const connected = await this.connectSessionStore();
      // SQLite is a local file: a failure there does not heal by waiting.
      if (!connected && this.backendKind !== 'sqlite') this.scheduleSessionStoreRetry();
      // Not awaited: a subscription that hangs must not hold the server's start
      if (connected) this.startSessionEndChannel();
    }

    await this.scope.registryFlows(
      HandleStreamableHttpFlow,
      HandleSseFlow,
      HandleStatelessHttpFlow,
      HandleMcp20260728Flow,
    );
  }

  /**
   * Create the session store and validate the connection.
   * Returns true when the store is usable; on failure the store is left undefined.
   */
  private async connectSessionStore(): Promise<boolean> {
    const storeConfig = this.pendingStoreConfig ?? this.storeRetryConfig;
    if (!storeConfig) return false;

    try {
      const store = await createSessionStore(storeConfig, this.scope.logger.child('SessionStore'));
      // Cast to our extended type. Redis / Upstash stores expose
      // `ping` + `disconnect`; the SQLite store exposes `close`. The
      // `destroy()` path below selects the right teardown method by
      // probing for both.
      this.sessionStore = store as SessionStore & {
        ping?: () => Promise<boolean>;
        disconnect?: () => Promise<void>;
        close?: () => void | Promise<void>;
      };
      this.pendingStoreConfig = undefined;
    } catch (error) {
      const err = error as Error & { cause?: Error };
      this.scope.logger.error('[TransportService] Failed to create session store - session persistence disabled', {
        error: err.message,
        cause: err.cause?.message,
      });
      return false;
    }

    const isConnected = this.sessionStore?.ping ? await this.sessionStore.ping() : true;
    if (!isConnected) {
      const providerType = this.backendKind ?? 'redis';
      this.scope.logger.error(`[TransportService] Failed to connect to ${providerType} - session persistence disabled`);
      // Use the same teardown path as `destroy()` so SQLite stores
      // close their file handles instead of leaking them.
      await this.teardownSessionStore().catch(() => void 0);
      return false;
    }

    this.scope.logger.info('[TransportService] Session store connection validated successfully');
    return true;
  }

  /**
   * Retry the session store with exponential backoff (1s doubling to 30s) so a Redis that
   * was down at startup is picked up when it comes back, and `/readyz` turns healthy.
   */
  private scheduleSessionStoreRetry(): void {
    if (this.destroyed || this.storeRetryTimer) return;
    const delay = Math.min(SESSION_STORE_RETRY_MAX_MS, SESSION_STORE_RETRY_BASE_MS * 2 ** this.storeRetryAttempt);
    this.storeRetryAttempt++;
    this.storeRetryTimer = setTimeout(() => {
      this.storeRetryTimer = undefined;
      void this.retrySessionStore();
    }, delay);
    this.storeRetryTimer.unref?.();
  }

  private async retrySessionStore(): Promise<void> {
    if (this.destroyed || this.sessionStore) return;
    const connected = await this.connectSessionStore().catch(() => false);
    if (this.destroyed) {
      await this.teardownSessionStore().catch(() => void 0);
      return;
    }
    if (connected) {
      this.storeRetryAttempt = 0;
      this.scope.logger.info('[TransportService] Session store recovered after startup failure');
      this.startSessionEndChannel();
      return;
    }
    this.scheduleSessionStoreRetry();
  }

  /**
   * Listen for DELETEs through other instances on a Redis store; a failed subscription is retried with backoff. A server
   * that can open no session has none to end.
   */
  private startSessionEndChannel(): void {
    const store = this.sessionStore;
    if (this.distributed || this.destroyed || this.sessionEndChannel || this.sessionEndChannelStart) return;
    if (!isSessionEndPubSub(store) || !canOpenSessions(this.scope.metadata?.transport?.protocol)) return;
    this.sessionEndChannelExpected = true;
    this.sessionEndChannelStart = this.openSessionEndChannel(store).finally(() => {
      this.sessionEndChannelStart = undefined;
    });
  }

  private async openSessionEndChannel(store: SessionEndPubSub): Promise<void> {
    let channel: SessionEndChannel | undefined;
    try {
      channel = new SessionEndChannel({
        pubsub: store,
        endLocal: (sessionId) => this.destroyLocalSession(sessionId),
        logger: this.scope.logger,
        signingKey: deriveChannelKey('session-end'),
      });
      await channel.start();
    } catch (error) {
      const delay = Math.min(
        SESSION_STORE_RETRY_MAX_MS,
        SESSION_STORE_RETRY_BASE_MS * 2 ** this.sessionEndRetryAttempt,
      );
      this.sessionEndRetryAttempt++;
      this.scope.logger.warn(
        `[TransportService] Could not listen for sessions deleted through other instances — retrying in ${delay}ms`,
        { error: error instanceof Error ? error.message : String(error) },
      );
      if (this.destroyed) return;
      this.sessionEndRetryTimer = setTimeout(() => {
        this.sessionEndRetryTimer = undefined;
        this.startSessionEndChannel();
      }, delay);
      this.sessionEndRetryTimer.unref?.();
      return;
    }
    if (this.destroyed) {
      await channel.close().catch(() => void 0);
      return;
    }
    this.sessionEndRetryAttempt = 0;
    this.sessionEndChannel = channel;
  }

  async destroy() {
    this.destroyed = true;
    if (this.sessionSweepTimer) {
      clearInterval(this.sessionSweepTimer);
      this.sessionSweepTimer = undefined;
    }
    this.sessionLives.clear();
    if (this.storeRetryTimer) {
      clearTimeout(this.storeRetryTimer);
      this.storeRetryTimer = undefined;
    }
    if (this.sessionEndRetryTimer) {
      clearTimeout(this.sessionEndRetryTimer);
      this.sessionEndRetryTimer = undefined;
    }
    const channel = this.sessionEndChannel;
    this.sessionEndChannel = undefined;
    await channel?.close().catch(() => void 0);
    this.lastTtlRefreshAt.clear();
    this.lastBusRefreshAt.clear();
    this.ownershipGeneration.clear();
    this.storedLocalSessions.clear();
    this.lostSessions.clear();
    this.confirmedEnds.clear();
    await this.unremovedSessions.close(this.sessionStore, this.sessionCheckTimeoutMs);
    await this.teardownSessionStore();
  }

  /**
   * Drain the configured session store and clear the reference. Probes
   * for `disconnect` (Redis / Upstash) first, then `close` (SQLite,
   * which owns a `better-sqlite3` Database handle and MUST be closed
   * to release the file descriptor). Both the normal `destroy()` and
   * the startup ping-failure path route through here so SQLite stores
   * never leak FDs.
   */
  private async teardownSessionStore(): Promise<void> {
    if (!this.sessionStore) return;
    const teardown = this.sessionStore.disconnect ?? this.sessionStore.close;
    if (!teardown) {
      this.sessionStore = undefined;
      return;
    }
    try {
      await Promise.resolve(teardown.call(this.sessionStore));
      this.scope.logger.info('[TransportService] Session store disconnected', {
        backendKind: this.backendKind ?? 'unknown',
      });
    } catch (error) {
      this.scope.logger.warn('[TransportService] Error disconnecting session store', {
        error: (error as Error).message,
        backendKind: this.backendKind ?? 'unknown',
      });
    } finally {
      // Drop the reference whether teardown succeeded or failed — both
      // `destroy()` and the ping-failure path want the store gone so
      // subsequent operations don't act on a half-dead handle.
      this.sessionStore = undefined;
    }
  }

  /**
   * Ping the session store to check connectivity.
   *
   * Returns:
   * - `true` if no persistence backend was configured (in-memory only)
   * - `false` if a backend was configured but is unavailable (creation failed or disconnected)
   * - the result of `store.ping()` if the backend is present and reachable
   */
  async pingSessionStore(): Promise<boolean> {
    if (!this.sessionStoreConfigured) return true;
    if (!this.sessionStore) return false; // configured but unavailable
    if (typeof this.sessionStore.ping === 'function') {
      return this.sessionStore.ping();
    }
    return true;
  }

  /** True when a backend (Redis / Upstash / SQLite) was wired at construction.
   *  Note: this reflects construction-time intent, not live connection state.
   *  A `false` here means no backend was configured at all; a `true` does NOT
   *  guarantee the store is currently reachable — use `pingSessionStore()` for
   *  that signal. */
  isSessionStoreConfigured(): boolean {
    return this.sessionStoreConfigured;
  }

  /** The backend kind selected at construction (`undefined` if none). Used by
   *  the orphan-sqlite WARN guard in scope.instance.ts and by error telemetry. */
  getBackendKind(): 'redis' | 'upstash' | 'sqlite' | undefined {
    return this.backendKind;
  }

  /** The configured backend as an operator reads it in a log line. */
  private sessionStoreLabel(): string {
    switch (this.backendKind) {
      case 'sqlite':
        return 'SQLite';
      case 'upstash':
        return 'Upstash';
      case 'redis':
        return 'Redis';
      default:
        return 'the session store';
    }
  }

  /**
   * Slide the stored session's TTL while this instance is serving it. Redis and Upstash
   * session stores extend the TTL on read, so a plain `get` is enough. Throttled per session
   * to a quarter of the TTL, fire-and-forget.
   */
  private refreshStoredSessionTtl(sessionId: string): void {
    const store = this.sessionStore;
    const ttlMs = this.getDefaultTtlMs();
    if (!store || !ttlMs || (this.backendKind !== 'redis' && this.backendKind !== 'upstash')) return;

    const now = Date.now();
    const last = this.lastTtlRefreshAt.get(sessionId);
    if (last !== undefined && now - last < Math.max(1000, Math.floor(ttlMs / 4))) return;
    this.lastTtlRefreshAt.set(sessionId, now);

    store.get(sessionId).catch((err) => {
      this.scope.logger.warn('[TransportService] Failed to refresh session TTL', {
        sessionId: sessionId.slice(0, 20),
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  async getTransporter(type: TransportType, token: string, sessionId: string): Promise<Transporter | undefined> {
    const key = this.keyOf(type, token, sessionId);

    // 1. Check local in-memory cache first
    const local = this.lookupLocal(key);
    if (local && (await this.holdsLocalSession(sessionId))) {
      this.refreshStoredSessionTtl(sessionId);
      this.refreshBusAdvertisement(key);
      this.touchSession(key);
      return local;
    }

    // 2. Distributed: a session another LIVE node owns is served there, through the relay.
    //    A session whose owner stopped is not: the caller recreates it from the session store,
    //    which takes it over (recreateTransporter).
    if (this.distributed && this.bus) {
      const location = await this.bus.lookup(key);
      if (location) {
        if (await this.isNodeAlive(location.nodeId)) {
          return new RemoteTransporter(key, this.bus, location);
        }
        this.scope.logger.info('[HA] Session owner is gone — the session will be taken over', {
          sessionId: sessionId.slice(0, 20),
          previousNodeId: location.nodeId,
        });
      }
    }

    // Note: Redis-stored sessions require recreation via recreateTransporter()
    // Flows should use getStoredSession() to check if session exists in Redis,
    // then call recreateTransporter() with the response object.

    return undefined;
  }

  /**
   * Distributed routing: the node a request must be relayed to, because another live node
   * owns the session it presents. `undefined` means "serve it here": the session is local,
   * unknown, owned by this node, or owned by a node that stopped (this node takes it over).
   *
   * Runs before authentication — it only decides where the request is served; the owner
   * authenticates it. Only session ids this deployment minted cost a Redis lookup.
   */
  async findRemoteSessionOwner(request: ServerRequest): Promise<RemoteLocation | undefined> {
    if (!this.distributed || !this.bus?.canRelay() || isRelayedRequest(request)) return undefined;

    const sessionId = sessionIdPresentedBy(request);
    if (!sessionId || sessionId.length > MAX_ROUTABLE_SESSION_ID_LENGTH) return undefined;
    if (!isDeploymentSessionId(sessionId)) return undefined;

    try {
      if (this.localSessionIds.has(sessionId) && (await this.holdsLocalSession(sessionId))) return undefined;
      const owner = await this.lookupSessionOwner(sessionId);
      if (!owner || owner.nodeId === getMachineId()) return undefined;
      return (await this.isNodeAlive(owner.nodeId)) ? owner : undefined;
    } catch (error) {
      this.scope.logger.warn('[HA] Could not resolve the session owner — serving the request here', {
        sessionId: sessionId.slice(0, 20),
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /**
   * The node that owns a session: the transport bus entry, else the persisted session record.
   * `undefined` when neither knows the session.
   */
  async lookupSessionOwner(sessionId: string): Promise<RemoteLocation | undefined> {
    if (!this.bus) return undefined;
    const advertised = await this.bus.lookupOwner(sessionId);
    if (advertised) return advertised;

    const stored = this.sessionStore ? await this.sessionStore.get(sessionId) : null;
    const nodeId = stored?.session?.nodeId;
    if (!nodeId) return undefined;
    return { nodeId, channel: this.bus.channelOf(nodeId) };
  }

  /**
   * Relay a request to the node that owns its session and write that node's response.
   * @throws SessionOwnerUnreachableError when the owner could not serve it (nothing written yet).
   */
  async relayToSessionOwner(location: RemoteLocation, request: ServerRequest, response: ServerResponse): Promise<void> {
    if (!this.bus) throw new InvalidTransportSessionError('Session relay requires the distributed transport bus.');
    const sessionId = sessionIdPresentedBy(request) ?? '';
    await this.bus.proxyRequest(location, sessionId, request, response);
  }

  /**
   * The orphan scanner claimed a session of a stopped node for this node: point the
   * transport bus at this node, so every node relays the session's requests here. The
   * transport itself is recreated from the session store by the first request.
   */
  async adoptClaimedSession(sessionId: string, previousNodeId: string, info: ClaimedSessionInfo): Promise<void> {
    if (!this.bus) return;
    const type = info.protocol;
    if (!info.authorizationId || (type !== 'streamable-http' && type !== 'sse')) return;
    await this.bus.advertise({ type, token: '', tokenHash: info.authorizationId, sessionId });
    this.scope.logger.info('[HA] Adopted an orphaned session — this node now serves it', {
      sessionId: sessionId.slice(0, 20),
      previousNodeId,
    });
  }

  /**
   * Destroy this node's transports for a session (asked by another node through the relay, or the channel).
   * Without a reason the session was ended by its client: what it kept here is released and its id is ended here too.
   * @returns Whether a transport was found, or a recreation in flight was stopped from restoring it.
   */
  async destroyLocalSession(sessionId: string, reason?: string): Promise<boolean> {
    if (reason === undefined) this.scope.notifications.terminateSession(sessionId);
    let found = reason === undefined && this.endRecreation(sessionId);
    for (const [type, typeBucket] of [...this.byType.entries()]) {
      if (!RELAYABLE_TYPES.has(type)) continue;
      for (const tokenBucket of [...typeBucket.values()]) {
        const transporter = tokenBucket.get(sessionId);
        if (!transporter) continue;
        found = true;
        await transporter.destroy(reason);
      }
    }
    return found;
  }

  /**
   * Whether this node still owns a session it holds a transport for. After a gap in this node's
   * heartbeat another node may have taken the session over: the persisted record decides, once per
   * liveness generation, and a session that moved is dropped here (its record is left to the new owner).
   * When the record cannot be read the session is served here, and checked again on its next request.
   */
  private async holdsLocalSession(sessionId: string): Promise<boolean> {
    if (this.lostSessions.has(sessionId)) {
      await this.endLostSession(sessionId);
      return false;
    }
    if (!this.distributed) return this.isStillStored(sessionId);
    const haManager = this.scope.haManager;
    const store = this.sessionStore;
    if (!haManager || !store) return true;
    const generation = haManager.livenessGeneration();
    if (generation !== undefined && this.ownershipGeneration.get(sessionId) === generation) return true;

    let ownerNodeId: string | undefined;
    try {
      ownerNodeId = (await this.withSessionCheckTimeout(`get:${sessionId}`, () => store.get(sessionId)))?.session
        ?.nodeId;
    } catch (error) {
      this.scope.logger.warn('[HA] Could not confirm this node still owns the session — serving it here', {
        sessionId: sessionId.slice(0, 20),
        error: error instanceof Error ? error.message : String(error),
      });
      return true;
    }
    if (!ownerNodeId || ownerNodeId === getMachineId()) {
      if (generation !== undefined) this.ownershipGeneration.set(sessionId, generation);
      return true;
    }

    this.scope.logger.warn(
      '[HA] Another node took this session over while this node was unreachable — dropping it here',
      {
        sessionId: sessionId.slice(0, 20),
        ownerNodeId,
      },
    );
    this.relinquishing.add(sessionId);
    try {
      await this.destroyLocalSession(sessionId, 'the session moved to another node');
    } finally {
      this.relinquishing.delete(sessionId);
    }
    return false;
  }

  /**
   * Outside distributed mode several instances may hold one session in memory (#713). A session whose
   * stored record this instance wrote or read is gone was deleted through another instance, or expired:
   * it is dropped here too. When the store cannot be read, or does not answer within
   * `persistence.sessionCheckTimeoutMs`, the session is served here.
   */
  private async isStillStored(sessionId: string): Promise<boolean> {
    const store = this.sessionStore;
    if (!store || !this.storedLocalSessions.has(sessionId)) return true;
    try {
      if (await this.withSessionCheckTimeout(`exists:${sessionId}`, () => store.exists(sessionId))) return true;
    } catch (error) {
      this.scope.logger.warn('[TransportService] Could not confirm the session is still stored — serving it here', {
        sessionId: sessionId.slice(0, 20),
        error: error instanceof Error ? error.message : String(error),
      });
      return true;
    }
    await this.endLostSession(sessionId);
    return false;
  }

  private async endLostSession(sessionId: string): Promise<void> {
    this.scope.logger.info('[TransportService] The stored session is gone — dropping its transport here', {
      sessionId: sessionId.slice(0, 20),
    });
    this.scope.notifications.terminateSession(sessionId);
    await this.destroyLocalSession(sessionId, 'the session was deleted');
  }

  /** A check, outside distributed mode, of whether a session held here was deleted through another instance. */
  sessionEndCheck(sessionId: string): (() => Promise<boolean>) | undefined {
    const store = this.sessionStore;
    if (this.distributed || !store || !this.storedLocalSessions.has(sessionId)) return undefined;
    // Its own read: a pending one may have started before the DELETE. While one timed out unanswered, serve the session.
    return () => {
      if (this.silentHandoverReads.has(sessionId)) return Promise.resolve(false);
      const read = store.exists(sessionId);
      return this.raceSessionCheckTimeout(read).then(
        (stored) => !stored,
        () => {
          this.silentHandoverReads.set(sessionId, (this.silentHandoverReads.get(sessionId) ?? 0) + 1);
          const settled = () => {
            const outstanding = (this.silentHandoverReads.get(sessionId) ?? 1) - 1;
            if (outstanding > 0) this.silentHandoverReads.set(sessionId, outstanding);
            else this.silentHandoverReads.delete(sessionId);
          };
          read.then(settled, settled);
          return false;
        },
      );
    };
  }

  /**
   * Bound a session-store read made while serving a session held in memory. A store that accepts the
   * connection but never answers (a paused Redis, a partition that does not reset TCP) would otherwise
   * hold the request open: the read rejects after `persistence.sessionCheckTimeoutMs` instead, so the
   * caller takes its "store unreadable" path and serves the session from memory.
   *
   * The timer does not cancel the read. While one is unanswered, later requests for the same session
   * wait on it rather than send another, so a silent store never accumulates a backlog of commands.
   */
  private withSessionCheckTimeout<T>(key: string, issueRead: () => Promise<T>): Promise<T> {
    let read = this.pendingSessionChecks.get(key) as Promise<T> | undefined;
    if (!read) {
      read = issueRead().finally(() => this.pendingSessionChecks.delete(key));
      this.pendingSessionChecks.set(key, read);
    }
    return this.raceSessionCheckTimeout(read);
  }

  private raceSessionCheckTimeout<T>(read: Promise<T>): Promise<T> {
    const timeoutMs = this.sessionCheckTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`The session store did not answer within ${timeoutMs} ms`)), timeoutMs);
      // A pending check must never keep the process alive.
      timer.unref?.();
    });
    return Promise.race([read, timedOut]).finally(() => clearTimeout(timer));
  }

  /** Whether a node's heartbeat is present (`true` when liveness cannot be determined). */
  private async isNodeAlive(nodeId: string): Promise<boolean> {
    const haManager = this.scope.haManager;
    if (!haManager) return true;
    try {
      return await haManager.isNodeAlive(nodeId);
    } catch {
      // Heartbeats unreadable: treat the owner as alive rather than take its session over.
      return true;
    }
  }

  /** Re-advertise a session this node serves, so its bus entry does not expire under it. */
  private refreshBusAdvertisement(key: TransportKey): void {
    if (!this.distributed || !this.bus || !RELAYABLE_TYPES.has(key.type)) return;
    const now = Date.now();
    const last = this.lastBusRefreshAt.get(key.sessionId);
    if (last !== undefined && now - last < BUS_REFRESH_INTERVAL_MS) return;
    this.lastBusRefreshAt.set(key.sessionId, now);
    this.bus.advertise(key).catch((err) => {
      this.scope.logger.warn('[HA] Failed to refresh the session advertisement', {
        sessionId: key.sessionId.slice(0, 20),
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /**
   * Get stored session from Redis (without creating a transport).
   * Used by flows to check if session exists and can be recreated.
   *
   * @param type - Transport type
   * @param token - Authorization token
   * @param sessionId - Session ID
   * @param options - Optional validation options
   * @param options.clientFingerprint - Client fingerprint for additional validation
   * @param options.warnOnFingerprintMismatch - If true, log warning on mismatch but still return session
   * @returns Stored session data if exists and token matches, undefined otherwise
   */
  async getStoredSession(
    type: TransportType,
    token: string,
    sessionId: string,
    options?: {
      clientFingerprint?: string;
      warnOnFingerprintMismatch?: boolean;
    },
  ): Promise<StoredSession | undefined> {
    if (!this.sessionStore || (type !== 'streamable-http' && type !== 'sse')) return undefined;
    if (this.unremovedSessions.has(sessionId)) return undefined;

    const tokenHash = this.sha256(token);
    const stored = await this.sessionStore.get(sessionId);
    if (!stored) return undefined;

    // Verify the token hash matches
    if (stored.authorizationId !== tokenHash) {
      this.scope.logger.warn('[TransportService] Session token mismatch during lookup', {
        sessionId: sessionId.slice(0, 20),
        storedTokenHash: stored.authorizationId.slice(0, 8),
        requestTokenHash: tokenHash.slice(0, 8),
      });
      return undefined;
    }

    // Optional: Validate client fingerprint if stored and provided
    if (options?.clientFingerprint && stored.session.clientFingerprint) {
      if (stored.session.clientFingerprint !== options.clientFingerprint) {
        this.scope.logger.warn('[TransportService] Client fingerprint mismatch', {
          sessionId: sessionId.slice(0, 20),
          storedFingerprint: stored.session.clientFingerprint.slice(0, 8),
          requestFingerprint: options.clientFingerprint.slice(0, 8),
        });
        // By default, reject mismatched fingerprints unless warnOnFingerprintMismatch is true
        if (!options.warnOnFingerprintMismatch) {
          return undefined;
        }
      }
    }

    // The skills that limit the session's tool calls must be known, and a server without skills holds it to none
    if (this.scope.skillSession ? stored.skillSession === undefined : stored.skillSession) {
      this.scope.logger.warn('[TransportService] The skills active in a stored session are not known here', {
        sessionId: sessionId.slice(0, 20),
      });
      return undefined;
    }

    return stored;
  }

  /**
   * Read or change the stored record of a session. Undefined for a session that only this process keeps: without a
   * session store, opened in process, or when its record could not be written.
   *
   * @throws when the store does not answer, and `InvalidTransportSessionError` when the record is gone. `operation`
   * throws that too for a record it cannot go on with. The client then has to start a new session: the next request of
   * this one is answered 404.
   */
  withStoredSession<T>(
    sessionId: string,
    operation: (store: SessionStore, ttlMs?: number) => Promise<T | null>,
  ): Promise<T | undefined> {
    const run = async () => {
      await this.recordsBeingStored.get(sessionId);
      const store = this.sessionStore;
      const stored = this.storedLocalSessions.has(sessionId);
      const keptHereOnly = !stored && (this.localSessionIds.has(sessionId) || isInProcessSessionId(sessionId));
      if (!store || keptHereOnly) return undefined;
      try {
        const result = await operation(store, this.getDefaultTtlMs());
        if (result !== null) return result;
        if (!stored && !this.scope.notifications.isSessionTerminated(sessionId)) return undefined;
        throw new InvalidTransportSessionError('Invalid session: it is no longer stored.');
      } catch (error) {
        const lost = error instanceof InvalidTransportSessionError && this.localSessionIds.has(sessionId);
        if (lost) this.lostSessions.add(sessionId);
        throw error;
      }
    };
    return this.raceSessionCheckTimeout(run());
  }

  /**
   * Recreate a transport from stored session data.
   * Must be called with a valid response object to create the actual transport.
   *
   * @param type - Transport type
   * @param token - Authorization token
   * @param sessionId - Session ID
   * @param storedSession - Previously stored session data
   * @param res - Server response object for the new transport
   * @returns The recreated transport
   */
  async recreateTransporter(
    type: TransportType,
    token: string,
    sessionId: string,
    storedSession: StoredSession,
    res: ServerResponse,
    holder = '',
  ): Promise<Transporter> {
    const key = this.keyOf(type, token, sessionId);

    // Check if already recreated in memory
    const existing = this.lookupLocal(key);
    if (existing) return existing;

    // Use mutex to prevent concurrent recreation of the same transport
    const mutexKey = this.mutexKeyOf(key);
    const pendingCreation = this.creationMutex.get(mutexKey);
    if (pendingCreation) {
      // Another request is already recreating this transport - wait for it
      return pendingCreation;
    }

    // Recreate the transport with mutex protection
    this.recreatingSessions.set(sessionId, (this.recreatingSessions.get(sessionId) ?? 0) + 1);
    const recreationPromise = this.doRecreateTransporter(key, sessionId, storedSession, res, holder);
    this.creationMutex.set(mutexKey, recreationPromise);

    try {
      return await recreationPromise;
    } catch (error) {
      // Log recreation errors for debugging
      this.scope.logger.error('[TransportService] Failed to recreate transport from stored session', {
        sessionId: sessionId.slice(0, 20),
        error: error instanceof Error ? { name: error.name, message: error.message } : String(error),
      });
      throw error;
    } finally {
      this.creationMutex.delete(mutexKey);
      const recreating = (this.recreatingSessions.get(sessionId) ?? 1) - 1;
      if (recreating > 0) this.recreatingSessions.set(sessionId, recreating);
      else {
        this.recreatingSessions.delete(sessionId);
        this.endedWhileRecreating.delete(sessionId);
      }
    }
  }

  /** Whether a recreated session may be restored: not ended here, and its record still stored. */
  private async mayRestore(sessionId: string): Promise<boolean> {
    if (this.scope.notifications.isSessionTerminated(sessionId)) return false;
    return (await this.readStoredState(sessionId)) !== 'absent';
  }

  /**
   * Whether the session store holds the record of an open session now, by a read of its own; `unknown` without an answer.
   * One that ended here and whose record the store has not removed is `absent`.
   */
  private async readStoredState(sessionId: string): Promise<'stored' | 'absent' | 'unknown'> {
    const store = this.sessionStore;
    if (!store) return 'unknown';
    if (this.unremovedSessions.has(sessionId)) return 'absent';
    try {
      return (await this.raceSessionCheckTimeout(store.exists(sessionId))) ? 'stored' : 'absent';
    } catch {
      return 'unknown';
    }
  }

  /**
   * A transporter that relays to `ownerNodeId` when that node is alive and the transport bus
   * is available; `undefined` when the owner stopped (its session can be taken over).
   */
  private async remoteOwnerTransporter(key: TransportKey, ownerNodeId: string): Promise<Transporter | undefined> {
    if (!this.distributed || !this.bus) return undefined;
    if (!(await this.isNodeAlive(ownerNodeId))) return undefined;
    return new RemoteTransporter(key, this.bus, { nodeId: ownerNodeId, channel: this.bus.channelOf(ownerNodeId) });
  }

  /**
   * Internal method to actually recreate the transport (called with mutex protection)
   */
  private async doRecreateTransporter(
    key: TransportKey,
    sessionId: string,
    storedSession: StoredSession,
    res: ServerResponse,
    holder: string,
  ): Promise<Transporter> {
    // Double-check in case another request completed while we were waiting
    const existing = this.lookupLocal(key);
    if (existing) return existing;

    this.scope.logger.info('[TransportService] Recreating transport from stored session', {
      sessionId: sessionId.slice(0, 20),
      protocol: storedSession.session.protocol,
      createdAt: storedSession.createdAt,
    });

    // HA: a session another node owns is served by that node while it lives (relayed),
    // and taken over atomically once it has stopped.
    const currentNodeId = getMachineId();
    const ownerNodeId = storedSession.session.nodeId;
    if (this.scope.haManager && ownerNodeId && ownerNodeId !== currentNodeId) {
      const remote = await this.remoteOwnerTransporter(key, ownerNodeId);
      if (remote) return remote;

      const sessionKey = `${this.getSessionKeyPrefix()}${sessionId}`;
      const result = await this.scope.haManager.attemptTakeover(sessionKey, ownerNodeId);
      if (result.claimed) {
        this.scope.logger.info('[HA] Took over session from a stopped node', {
          sessionId: sessionId.slice(0, 20),
          previousNodeId: ownerNodeId,
        });
      } else {
        // Claimed first by another node (relay to it while it lives) or by this node's
        // orphan scanner (serve it here).
        const current = this.sessionStore ? await this.sessionStore.get(sessionId) : null;
        const newOwner = current?.session?.nodeId;
        if (newOwner !== currentNodeId) {
          const relayed = newOwner ? await this.remoteOwnerTransporter(key, newOwner) : undefined;
          if (relayed) return relayed;
          this.scope.logger.debug('[HA] Session already claimed by another pod', { sessionId: sessionId.slice(0, 20) });
          throw new SessionClaimConflictError(sessionId);
        }
      }
    }

    // Mark session as recreated in history
    const historyKey = this.makeHistoryKey(key.type, key.tokenHash, sessionId);
    this.sessionHistory.set(historyKey, storedSession.createdAt);

    const sessionStore = this.sessionStore;
    const defaultTtlMs = this.getDefaultTtlMs();

    // Create new transport, within the same session limit as a new session
    const releasePlace = RELAYABLE_TYPES.has(key.type) ? await this.reserveSessionPlace(holder) : undefined;
    let transporter: LocalTransporter;
    try {
      transporter = await this.newLocalTransporter(key, res, () =>
        this.onSessionTransportDisposed(key, sessionId, sessionStore),
      );

      await transporter.ready();

      // A DELETE ended the session meanwhile or during the store read: checked after it, with no await before insertLocal
      const restorable = await this.mayRestore(sessionId);
      if (
        !restorable ||
        this.endedWhileRecreating.has(sessionId) ||
        this.scope.notifications.isSessionTerminated(sessionId)
      ) {
        await transporter.destroy();
        throw new InvalidTransportSessionError('Invalid session: it was ended while this node was recreating it.');
      }

      // Mark the transport as initialized since we're recreating from an initialized session
      // This sets the MCP SDK's _initialized flag so subsequent requests are not rejected
      // For backwards compatibility, treat missing 'initialized' field as true (old sessions were initialized)
      if (storedSession.initialized !== false) {
        transporter.markAsInitialized();
      }

      this.insertLocal(key, transporter, holder);
    } finally {
      releasePlace?.();
    }
    if (sessionStore) this.storedLocalSessions.add(sessionId);

    // Restore client capabilities from stored session so that
    // elicitation, root listing, and notification delivery work after recreation.
    // Capabilities were persisted during the original initialize handshake.
    if (storedSession.clientCapabilities) {
      this.scope.notifications.setClientCapabilities(sessionId, storedSession.clientCapabilities as ClientCapabilities);
      this.scope.logger.verbose('[TransportService] Restored client capabilities from stored session', {
        sessionId: sessionId.slice(0, 20),
      });
    }

    // Name this node as the owner. The record is changed as it is now: writing back the one read above would undo
    // a takeover's audit fields or a skill activated since, and bring back a session deleted meanwhile.
    if (sessionStore) {
      const renewed = (stored: StoredSession): StoredSession => ({
        ...stored,
        session: { ...stored.session, nodeId: currentNodeId },
        lastAccessedAt: Date.now(),
      });
      sessionStore.update(sessionId, renewed, defaultTtlMs).catch((err) => {
        this.scope.logger.warn(`[TransportService] Failed to update session in ${this.sessionStoreLabel()}`, {
          sessionId: sessionId.slice(0, 20),
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }

    if (this.distributed && this.bus) {
      await this.bus.advertise(key);
    }

    return transporter;
  }

  async createTransporter(
    type: TransportType,
    token: string,
    sessionId: string,
    res: ServerResponse,
    holder = '',
  ): Promise<Transporter> {
    const key = this.keyOf(type, token, sessionId);

    // Check if already exists
    const existing = this.lookupLocal(key);
    if (existing) return existing;

    // Use mutex to prevent concurrent creation of the same transport
    const mutexKey = this.mutexKeyOf(key);
    const pendingCreation = this.creationMutex.get(mutexKey);
    if (pendingCreation) {
      // Another request is already creating this transport - wait for it
      return pendingCreation;
    }

    // Create the transport with mutex protection
    const creationPromise = this.doCreateTransporter(key, sessionId, res, type, holder);
    this.creationMutex.set(mutexKey, creationPromise);

    try {
      return await creationPromise;
    } finally {
      this.creationMutex.delete(mutexKey);
    }
  }

  /**
   * Internal method to actually create the transport (called with mutex protection)
   */
  private async doCreateTransporter(
    key: TransportKey,
    sessionId: string,
    res: ServerResponse,
    type: TransportType,
    holder: string,
  ): Promise<Transporter> {
    // Double-check in case another request completed while we were waiting
    const existing = this.lookupLocal(key);
    if (existing) return existing;

    const sessionStore = this.sessionStore;
    const defaultTtlMs = this.getDefaultTtlMs();

    const releasePlace = RELAYABLE_TYPES.has(type) ? await this.reserveSessionPlace(holder) : undefined;
    let transporter: LocalTransporter | undefined;
    try {
      transporter = await this.newLocalTransporter(key, res, () =>
        this.onSessionTransportDisposed(key, sessionId, sessionStore, transporter?.hasBegun ?? false),
      );
      await transporter.ready();
      this.insertLocal(key, transporter, holder);
    } finally {
      releasePlace?.();
    }

    // Persist session to Redis (streamable-http and sse)
    if (sessionStore && (type === 'streamable-http' || type === 'sse')) {
      const storedSession: StoredSession = {
        session: {
          id: sessionId,
          authorizationId: key.tokenHash,
          protocol: type === 'sse' ? 'sse' : 'streamable-http',
          createdAt: Date.now(),
          nodeId: getMachineId(),
        },
        authorizationId: key.tokenHash,
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
        initialized: true, // Mark as initialized for session recreation
        skillSession: '', // No skill is active
      };
      const storing = sessionStore
        .set(sessionId, storedSession, defaultTtlMs)
        .then(
          () => {
            if (this.localSessionIds.has(sessionId)) this.storedLocalSessions.add(sessionId);
          },
          (err) => {
            this.scope.logger.warn(`[TransportService] Failed to persist session to ${this.sessionStoreLabel()}`, {
              sessionId: sessionId.slice(0, 20),
              error: err instanceof Error ? err.message : String(err),
            });
          },
        )
        .finally(() => this.recordsBeingStored.delete(sessionId));
      this.recordsBeingStored.set(sessionId, storing);
    }

    if (this.distributed && this.bus) {
      await this.bus.advertise(key);
    }

    return transporter;
  }

  /** A session transport went away: forget it, and its bus entry and stored record unless another node owns them now. */
  private onSessionTransportDisposed(
    key: TransportKey,
    sessionId: string,
    sessionStore?: SessionStore,
    hasBegun = true,
  ): void {
    key.sessionId = sessionId;
    this.evictLocal(key);
    if (this.distributed && this.bus) {
      this.bus.revoke(key).catch(() => void 0);
    }
    if (sessionStore && !this.relinquishing.has(sessionId)) {
      // A store that refuses is logged there, and asked again
      this.unremovedSessions.remove(sessionStore, sessionId).catch(() => void 0);
    }
    // However its transport went, the session ended, unless another node has it or another transport here serves it
    if (this.destroyed || this.relinquishing.has(sessionId) || this.localSessionIds.has(sessionId)) return;
    this.scope.notifications.terminateSession(sessionId, { inTurn: true, hasBegun });
  }

  async destroyTransporter(type: TransportType, token: string, sessionId: string, reason?: string): Promise<void> {
    const key = this.keyOf(type, token, sessionId);
    if (reason === undefined) this.endRecreation(sessionId);

    const local = this.lookupLocal(key);
    if (local) {
      await local.destroy(reason);
      return;
    }

    if (this.distributed && this.bus) {
      const location = await this.bus.lookup(key);
      if (location) {
        try {
          await this.bus.destroyRemote(key, reason);
        } catch (error) {
          // Nothing listens on the owner's channel and its heartbeat is gone: it stopped, and no call of the session runs
          const ownerStopped =
            error instanceof SessionEndUnconfirmedError &&
            error.kind === 'not-listening' &&
            !(await this.isNodeAlive(error.holder));
          if (!ownerStopped) throw error;
        }
        return;
      }
    }

    throw new InvalidTransportSessionError('Invalid session: cannot destroy non-existent transporter.');
  }

  /**
   * Have the instances sharing a Redis store close a deleted session; SessionEndUnconfirmedError when unconfirmed.
   * Repeated DELETEs share the request in flight, and skip it for a session all confirmed closed and not stored again.
   */
  async endSessionOnOtherInstances(sessionId: string): Promise<void> {
    if (this.distributed || !this.sessionEndChannelExpected) return;
    if (this.pendingEnds.has(sessionId)) return this.pendingEnds.get(sessionId);
    if (this.confirmedEnds.has(sessionId) && (await this.readStoredState(sessionId)) === 'absent') return;
    if (this.pendingEnds.has(sessionId)) return this.pendingEnds.get(sessionId);
    this.confirmedEnds.delete(sessionId);
    const ending = this.askOtherInstancesToEnd(sessionId).finally(() => this.pendingEnds.delete(sessionId));
    this.pendingEnds.set(sessionId, ending);
    await ending;
    this.rememberConfirmedEnd(sessionId);
  }

  private rememberConfirmedEnd(sessionId: string): void {
    if (this.confirmedEnds.size >= MAX_CONFIRMED_ENDS) {
      const oldest = this.confirmedEnds.values().next().value;
      if (oldest !== undefined) this.confirmedEnds.delete(oldest);
    }
    this.confirmedEnds.add(sessionId);
  }

  private async askOtherInstancesToEnd(sessionId: string): Promise<void> {
    const starting = this.sessionEndChannelStart;
    if (starting && !this.sessionEndChannel) await withinMs(starting, SESSION_END_CONFIRM_TIMEOUT_MS);
    const channel = this.sessionEndChannel;
    if (!channel?.listening) {
      throw new SessionEndUnconfirmedError(
        'the instances sharing the session store',
        SESSION_END_RETRY_AFTER_SECONDS,
        'this instance does not listen on the session store channel yet, so it cannot hear the others confirm',
        'not-listening',
      );
    }
    await channel.endElsewhere(sessionId);
  }

  /** Mark a recreation of the session in flight as ended, so it does not restore it; whether one was. */
  private endRecreation(sessionId: string): boolean {
    if (!this.recreatingSessions.has(sessionId)) return false;
    this.endedWhileRecreating.add(sessionId);
    return true;
  }

  /**
   * Delete a session's stored record, as when its client ends it with DELETE (#713). Without
   * this a record whose transport is not live here (after a restart or a takeover) would bring
   * the deleted session back. A store failure is logged and rethrown, so the DELETE fails
   * instead of confirming a termination that did not persist, and the removal is tried again; so does a Redis or Upstash store not reached yet.
   */
  async deleteStoredSession(sessionId: string): Promise<void> {
    if (!this.sessionStore) {
      // A SQLite file that could not be opened stays so until a restart, and the server runs without it
      if (!this.sessionStoreConfigured || this.backendKind === 'sqlite') return;
      throw new SessionEndUnconfirmedError(
        this.sessionStoreLabel(),
        SESSION_END_RETRY_AFTER_SECONDS,
        'this instance has not reached the session store yet, so the session may live on elsewhere',
        'not-listening',
      );
    }
    try {
      await this.unremovedSessions.remove(this.sessionStore, sessionId);
    } catch (err) {
      this.scope.logger.warn(`[TransportService] Failed to delete session from ${this.sessionStoreLabel()}`, {
        sessionId: sessionId.slice(0, 20),
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /**
   * Update the stored session in Redis with client capabilities from the initialize handshake.
   * This ensures capabilities survive session recreation (e.g., after server restart or transport eviction).
   *
   * Best-effort: failures are logged but do not throw.
   * No-op when sessionStore is not configured.
   */
  async updateStoredSessionCapabilities(sessionId: string, clientCapabilities: Record<string, unknown>): Promise<void> {
    if (!this.sessionStore) return;

    try {
      const withCapabilities = (stored: StoredSession): StoredSession => ({
        ...stored,
        clientCapabilities,
        lastAccessedAt: Date.now(),
      });
      await this.recordsBeingStored.get(sessionId);
      if (!(await this.sessionStore.update(sessionId, withCapabilities, this.getDefaultTtlMs()))) {
        this.scope.logger.verbose('[TransportService] Cannot update capabilities: session not found in store', {
          sessionId: sessionId.slice(0, 20),
        });
        return;
      }

      this.scope.logger.verbose('[TransportService] Persisted client capabilities to session store', {
        sessionId: sessionId.slice(0, 20),
      });
    } catch (err) {
      this.scope.logger.warn('[TransportService] Failed to persist client capabilities', {
        sessionId: sessionId.slice(0, 20),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** A transport and MCP server for one stateless request, kept nowhere; the caller destroys it once answered. */
  async createStatelessTransport(res: ServerResponse): Promise<Transporter> {
    const key = this.keyOf('stateless-http', '', STATELESS_SESSION_ID);
    const transporter = await this.newLocalTransporter(key, res, () => undefined);
    await transporter.ready();
    return transporter;
  }

  /**
   * Check if a session was ever created (even if it's been terminated/evicted).
   * Used to differentiate between "session never initialized" (HTTP 400) and
   * "session expired/terminated" (HTTP 404) per MCP Spec 2025-11-25.
   *
   * Note: This is synchronous and only checks local history. For async Redis check,
   * use wasSessionCreatedAsync.
   *
   * @param type - Transport type (e.g., 'streamable-http', 'sse')
   * @param token - The authorization token
   * @param sessionId - The session ID to check
   * @returns true if session was ever created locally, false otherwise
   */
  wasSessionCreated(type: TransportType, token: string, sessionId: string): boolean {
    const tokenHash = this.sha256(token);
    const historyKey = this.makeHistoryKey(type, tokenHash, sessionId);
    return this.sessionHistory.has(historyKey);
  }

  /**
   * Async version that also checks Redis for session existence.
   * Used when we need to check if session was ever created across server restarts.
   */
  async wasSessionCreatedAsync(type: TransportType, token: string, sessionId: string): Promise<boolean> {
    // Check local history first (fast path)
    if (this.wasSessionCreated(type, token, sessionId)) {
      return true;
    }

    // Check Redis if available - use getStoredSession() to verify token hash
    // (sessionStore.exists() would leak session existence to unauthorized callers)
    if (this.sessionStore && (type === 'streamable-http' || type === 'sse')) {
      const stored = await this.getStoredSession(type, token, sessionId);
      return stored !== undefined;
    }

    return false;
  }

  /* --------------------------------- internals -------------------------------- */

  private sha256(value: string): string {
    return sha256Hex(value);
  }

  /**
   * Create a history key from components.
   * Uses JSON encoding to handle sessionIds that contain special characters.
   */
  private makeHistoryKey(type: string, tokenHash: string, sessionId: string): string {
    return JSON.stringify({ t: type, h: tokenHash, s: sessionId });
  }

  /**
   * Parse a history key back into components.
   * Returns undefined if the key is malformed.
   */
  private parseHistoryKey(key: string): { type: string; tokenHash: string; sessionId: string } | undefined {
    try {
      const parsed = JSON.parse(key);
      if (typeof parsed.t === 'string' && typeof parsed.h === 'string' && typeof parsed.s === 'string') {
        return { type: parsed.t, tokenHash: parsed.h, sessionId: parsed.s };
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private keyOf(type: TransportType, token: string, sessionId: string, sessionIdSse?: string): TransportKey {
    return {
      type,
      token,
      tokenHash: this.sha256(token),
      sessionId,
      sessionIdSse,
    };
  }

  /** Whether this node holds a transport for the session in memory. */
  hasLocalTransporter(type: TransportType, token: string, sessionId: string): boolean {
    return this.lookupLocal(this.keyOf(type, token, sessionId)) !== undefined;
  }

  /** Whether this node holds a transport for the session, or another request is waiting for the one it makes. */
  hasOrMakesTransporter(type: TransportType, token: string, sessionId: string): boolean {
    const isBeingMade = this.creationMutex.has(this.mutexKeyOf(this.keyOf(type, token, sessionId)));
    return isBeingMade || this.hasLocalTransporter(type, token, sessionId);
  }

  /** The key of a transport in `creationMutex`: JSON, as in the history, since a session id can have a colon. */
  private mutexKeyOf({ type, tokenHash, sessionId }: TransportKey): string {
    return JSON.stringify({ t: type, h: tokenHash, s: sessionId });
  }

  /**
   * Whether the session of an id is open: this instance holds its transport, or the session store its record. The id of
   * a session that ended, expired or was released names none, however long ago that was. A store that does not answer
   * counts as one without the record.
   */
  async isSessionOpen(token: string, sessionId: string): Promise<boolean> {
    if (this.scope.notifications.isSessionTerminated(sessionId)) return false;
    const isHeldHere = [...RELAYABLE_TYPES].some((type) => this.hasLocalTransporter(type, token, sessionId));
    return isHeldHere ? this.holdsLocalSession(sessionId) : (await this.readStoredState(sessionId)) === 'stored';
  }

  /** The number of sessions this server holds in memory, legacy SSE ones included. */
  get sessionCount(): number {
    return this.sessionLives.size;
  }

  /**
   * Release a session's transport when its id stops resuming it at `expiresAt` (epoch milliseconds), as an
   * anonymous session does past its `sessionTtl`.
   */
  setSessionExpiry(type: TransportType, token: string, sessionId: string, expiresAt: number): void {
    const life = this.sessionLives.get(this.sessionLifeKey(this.keyOf(type, token, sessionId)));
    if (!life) return;
    life.expiresAt = expiresAt;
    this.ensureSessionSweep();
  }

  /**
   * Release every session whose id expired, or that had no request and no open stream for
   * `transport.sessions.idleTimeoutMs` since its last request or the close of its streams. Returns how many it released.
   */
  async releaseStaleSessions(now = Date.now()): Promise<number> {
    this.lastSessionSweepAt = now;
    const stale: TransportKey[] = [];
    for (const [lifeKey, life] of this.sessionLives) {
      const transporter = this.lookupLocal(life.key);
      if (!transporter) {
        this.sessionLives.delete(lifeKey);
        continue;
      }
      const streamsOpen = transporter.hasOpenStreams !== false;
      if (life.streamsOpen && !streamsOpen) life.lastActiveAt = now;
      life.streamsOpen = streamsOpen;
      const expired = life.expiresAt !== undefined && life.expiresAt <= now;
      const idle =
        this.sessionIdleTimeoutMs !== undefined && !streamsOpen && now - life.lastActiveAt >= this.sessionIdleTimeoutMs;
      if (expired || idle) stale.push(life.key);
    }
    await Promise.all(stale.map((key) => this.releaseSession(key)));
    return stale.length;
  }

  /**
   * Release a session's transport and forget it, as a DELETE of the session does, but outside the request that needs the
   * place: it is not the session's own.
   */
  private async releaseSession(key: TransportKey): Promise<void> {
    const transporter = this.lookupLocal(key);
    this.sessionLives.delete(this.sessionLifeKey(key));
    try {
      await startSharedWork(async () => transporter?.destroy());
    } catch (error) {
      this.scope.logger.warn('[TransportService] Failed to release a session', {
        sessionId: key.sessionId.slice(0, 20),
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.evictLocal(key);
    }
  }

  /**
   * The session a full server releases for a new one of `holder`: the one unused the longest of whoever holds the most.
   * When all of those are in use, they give up one if they still hold the most after the exchange, and otherwise
   * `holder` gives up one of its own that is unused.
   */
  private sessionToReleaseFor(holder: string): SessionLife | undefined {
    const lives = [...this.sessionLives.values()];
    const held = new Map<string, number>();
    for (const place of [...lives, ...this.reservedSessionPlaces])
      held.set(place.holder, (held.get(place.holder) ?? 0) + 1);
    const own = held.get(holder) ?? 0;
    let most = own;
    for (const count of held.values()) most = Math.max(most, count);

    const isUnused = (life: SessionLife) => this.lookupLocal(life.key)?.hasOpenStreams === false;
    const oldest = (candidates: SessionLife[]) =>
      candidates.reduce<SessionLife | undefined>(
        (first, life) => (first && first.lastActiveAt <= life.lastActiveAt ? first : life),
        undefined,
      );
    const ofLargest = most > own ? lives.filter((life) => held.get(life.holder) === most) : [];
    return (
      oldest(ofLargest.filter(isUnused)) ??
      (most > own + 1 ? oldest(ofLargest) : undefined) ??
      oldest(lives.filter((life) => life.holder === holder && isUnused(life)))
    );
  }

  /** Make room for a new or restored session and hold its place until the returned function gives it back. */
  private async reserveSessionPlace(holder: string): Promise<() => void> {
    // No await before the place is held, so concurrent creations stay within maxSessions
    const now = Date.now();
    const occupied = () => this.sessionLives.size + this.reservedSessionPlaces.size;
    const releases: Promise<unknown>[] = [];
    const full = this.maxSessions !== undefined && occupied() >= this.maxSessions;
    if (full || now - this.lastSessionSweepAt >= SESSION_SWEEP_INTERVAL_MS)
      releases.push(this.releaseStaleSessions(now));
    if (this.maxSessions !== undefined && occupied() >= this.maxSessions) {
      const released = this.sessionToReleaseFor(holder);
      if (!released) {
        await Promise.all(releases);
        throw new SessionLimitReachedError(this.maxSessions);
      }
      this.scope.logger.info('[TransportService] Releasing a session to open a new one', {
        sessionId: released.key.sessionId.slice(0, 20),
        maxSessions: this.maxSessions,
      });
      releases.push(this.releaseSession(released.key));
    }

    const place = { holder };
    this.reservedSessionPlaces.add(place);
    const releasePlace = () => void this.reservedSessionPlaces.delete(place);
    try {
      await Promise.all(releases);
    } catch (error) {
      releasePlace();
      throw error;
    }
    return releasePlace;
  }

  private trackSession(key: TransportKey, holder: string): void {
    const { type, tokenHash, sessionId } = key;
    this.sessionLives.set(this.sessionLifeKey(key), {
      key: { type, tokenHash, sessionId, token: '' },
      holder,
      lastActiveAt: Date.now(),
    });
    if (this.sessionIdleTimeoutMs !== undefined) this.ensureSessionSweep();
  }

  /** Look over the sessions periodically: for idle ones, and for an expiry set while idle release is off. */
  private ensureSessionSweep(): void {
    if (this.sessionSweepTimer || this.destroyed) return;
    const period =
      this.sessionIdleTimeoutMs === undefined
        ? MAX_SESSION_SWEEP_PERIOD_MS
        : Math.min(MAX_SESSION_SWEEP_PERIOD_MS, Math.max(SESSION_SWEEP_INTERVAL_MS, this.sessionIdleTimeoutMs / 2));
    const sweep = () => void this.releaseStaleSessions().catch(() => undefined);
    this.sessionSweepTimer = runSharedWork(() => setInterval(sweep, period));
    this.sessionSweepTimer.unref?.();
  }

  private touchSession(key: TransportKey): void {
    const life = this.sessionLives.get(this.sessionLifeKey(key));
    if (life) life.lastActiveAt = Date.now();
  }

  private sessionLifeKey(key: TransportKey): string {
    return JSON.stringify({ t: key.type, h: key.tokenHash, s: key.sessionId });
  }

  private ensureTypeBucket(type: TransportType): TransportTypeBucket {
    let bucket = this.byType.get(type);
    if (!bucket) {
      bucket = new Map<string, TransportTokenBucket>();
      this.byType.set(type, bucket);
    }
    return bucket;
  }

  private ensureTokenBucket(typeBucket: TransportTypeBucket, tokenHash: string): TransportTokenBucket {
    let bucket = typeBucket.get(tokenHash);
    if (!bucket) {
      bucket = new Map<string, Transporter>();
      typeBucket.set(tokenHash, bucket);
    }
    return bucket;
  }

  private lookupLocal(key: TransportKey): Transporter | undefined {
    const typeBucket = this.byType.get(key.type);
    if (!typeBucket) return undefined;
    const tokenBucket = typeBucket.get(key.tokenHash);
    if (!tokenBucket) return undefined;
    return tokenBucket.get(key.sessionId);
  }

  private insertLocal(key: TransportKey, t: Transporter, holder: string): void {
    const typeBucket = this.ensureTypeBucket(key.type);
    const tokenBucket = this.ensureTokenBucket(typeBucket, key.tokenHash);
    if (!tokenBucket.has(key.sessionId)) {
      this.localSessionIds.set(key.sessionId, (this.localSessionIds.get(key.sessionId) ?? 0) + 1);
      // A stateless transport handle serves many requests and opens no MCP session
      if (key.sessionId !== STATELESS_SESSION_ID) {
        countBuiltin(this.scope.metadata?.metrics, 'sessionsOpened', { transport: key.type });
      }
    }
    tokenBucket.set(key.sessionId, t);
    this.unremovedSessions.forget(key.sessionId);
    if (RELAYABLE_TYPES.has(key.type)) this.trackSession(key, holder);
    const generation = this.distributed ? this.scope.haManager?.livenessGeneration() : undefined;
    if (generation !== undefined) this.ownershipGeneration.set(key.sessionId, generation);

    // Record session creation in history for HTTP 404 detection
    const historyKey = this.makeHistoryKey(key.type, key.tokenHash, key.sessionId);
    this.sessionHistory.set(historyKey, Date.now());

    // Evict oldest entries if cache exceeds max size
    // Only evict entries that don't have active transports (to avoid inconsistent state)
    if (this.sessionHistory.size > this.MAX_SESSION_HISTORY) {
      const entries = [...this.sessionHistory.entries()].sort((a, b) => a[1] - b[1]);
      // Try to remove oldest 10% of entries (skip those with active transports)
      const targetEvictions = Math.ceil(this.MAX_SESSION_HISTORY * 0.1);
      let evicted = 0;

      for (const [histKey] of entries) {
        if (evicted >= targetEvictions) break;

        // Parse history key to check if transport still exists
        const parsed = this.parseHistoryKey(histKey);
        if (!parsed) {
          // Invalid key format - safe to evict
          this.sessionHistory.delete(histKey);
          evicted++;
          continue;
        }

        const { type, tokenHash, sessionId } = parsed;
        const typeBucket = this.byType.get(type as TransportType);
        const tokenBucket = typeBucket?.get(tokenHash);
        const hasActiveTransport = tokenBucket?.has(sessionId) ?? false;

        // Only evict if there's no active transport for this session
        if (!hasActiveTransport) {
          this.sessionHistory.delete(histKey);
          evicted++;
        }
      }

      // Log warning if we couldn't evict enough entries (all have active transports)
      if (evicted < targetEvictions) {
        this.scope.logger.warn('[TransportService] Session history eviction: unable to free target memory', {
          targetEvictions,
          actualEvictions: evicted,
          currentSize: this.sessionHistory.size,
          maxSize: this.MAX_SESSION_HISTORY,
        });
      }
    }
  }

  private evictLocal(key: TransportKey): void {
    this.sessionLives.delete(this.sessionLifeKey(key));
    this.lastTtlRefreshAt.delete(key.sessionId);
    this.lastBusRefreshAt.delete(key.sessionId);
    const typeBucket = this.byType.get(key.type);
    if (!typeBucket) return;
    const tokenBucket = typeBucket.get(key.tokenHash);
    if (!tokenBucket) return;
    if (tokenBucket.delete(key.sessionId)) {
      const remaining = (this.localSessionIds.get(key.sessionId) ?? 1) - 1;
      if (remaining > 0) this.localSessionIds.set(key.sessionId, remaining);
      else {
        this.localSessionIds.delete(key.sessionId);
        this.ownershipGeneration.delete(key.sessionId);
        this.storedLocalSessions.delete(key.sessionId);
        this.lostSessions.delete(key.sessionId);
      }
    }
    if (tokenBucket.size === 0) typeBucket.delete(key.tokenHash);
    if (typeBucket.size === 0) this.byType.delete(key.type);
  }
}
