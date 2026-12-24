// auth/session/redis-session.store.ts
import {
  countRedisSubscribers,
  isRedisClusterClient,
  randomUUID,
  redisAdapterOptionsOf,
  RedisStorageAdapter,
  type FrontMcpRedisClient,
  type RedisClientInput,
} from '@frontmcp/utils';

import type { AuthLogger } from '../common/auth-logger.interface';
import { SessionIdEmptyError } from '../errors/auth-internal.errors';
import { resolveSessionSigningSecret, signSession, verifySession } from './session-crypto';
import { SessionRateLimiter } from './session-rate-limiter';
import { updateStoredText, type TextToStore } from './stored-session.update';
import {
  RedisConfig,
  sessionMaxLifetimeAt,
  SessionSecurityConfig,
  SessionStore,
  StoredSession,
  storedSessionSchema,
} from './transport-session.types';

/**
 * Extended Redis configuration with security options.
 */
export interface RedisSessionStoreConfig extends RedisConfig {
  /** Security hardening options */
  security?: SessionSecurityConfig;
}

/**
 * Redis-backed session store implementation
 *
 * Provides persistent session storage for distributed deployments.
 * Sessions are stored as JSON with optional TTL.
 * Uses @frontmcp/utils RedisStorageAdapter internally.
 *
 * Security features (configurable via security option):
 * - HMAC signing: Detects session data tampering
 * - Rate limiting: Prevents session enumeration attacks
 * - Max lifetime: Prevents indefinite session extension
 */
export class RedisSessionStore implements SessionStore {
  private readonly storage: RedisStorageAdapter;
  private readonly keyPrefix: string;
  private readonly defaultTtlMs: number;
  private readonly logger?: AuthLogger;
  private externalInstance = false;
  /** Set once a channel was subscribed: the subscriber connection is then this store's to close. */
  private subscribed = false;

  // Security features
  private readonly security: SessionSecurityConfig;
  private readonly rateLimiter?: SessionRateLimiter;
  /** The secret stored sessions are signed with, when `security.enableSigning` is on. */
  private readonly signingSecret?: string;

  constructor(
    config:
      | RedisSessionStoreConfig
      | {
          /** A client you made: ioredis Redis/Cluster, node-redis client/cluster, or a FrontMcpRedisClient. Never closed here. */
          redis: RedisClientInput;
          keyPrefix?: string;
          defaultTtlMs?: number;
          security?: SessionSecurityConfig;
        },
    logger?: AuthLogger,
  ) {
    // Default TTL of 1 hour for session extension on access
    this.defaultTtlMs = ('defaultTtlMs' in config ? config.defaultTtlMs : undefined) ?? 3600000;
    this.logger = logger;
    this.keyPrefix = ('keyPrefix' in config ? config.keyPrefix : undefined) ?? 'mcp:session:';

    // Initialize security configuration
    this.security = ('security' in config ? config.security : undefined) ?? {};
    // Signing with no secret fails here, when the store is built at startup, in every environment
    if (this.security.enableSigning) this.signingSecret = resolveSessionSigningSecret(this.security.signingSecret);

    // Initialize rate limiter if enabled
    if (this.security.enableRateLimiting) {
      this.rateLimiter = new SessionRateLimiter({
        windowMs: this.security.rateLimiting?.windowMs,
        maxRequests: this.security.rateLimiting?.maxRequests,
      });
    }

    if ('redis' in config && config.redis) {
      // Use provided Redis instance - wrap in adapter
      this.storage = new RedisStorageAdapter({
        client: config.redis,
        keyPrefix: this.keyPrefix,
      });
      this.externalInstance = true;
    } else {
      // A connection from config: host (as before), url, cluster, or a client you made
      const redisConfig = config as RedisConfig;
      const connection =
        redisConfig.host !== undefined && redisConfig.url === undefined && redisConfig.client === undefined
          ? { ...redisConfig, port: redisConfig.port ?? 6379, db: redisConfig.db ?? 0 }
          : redisConfig;
      this.storage = new RedisStorageAdapter({
        ...redisAdapterOptionsOf(connection),
        keyPrefix: this.keyPrefix,
      });
    }
  }

  /**
   * Get the full key for a session ID (without prefix, adapter handles it)
   * @throws Error if sessionId is empty
   */
  private validateSessionId(sessionId: string): void {
    if (!sessionId || sessionId.trim() === '') {
      throw new SessionIdEmptyError('RedisSessionStore');
    }
  }

  /**
   * Ensure the storage adapter is connected
   */
  private async ensureConnected(): Promise<void> {
    // connect() is idempotent - it returns early if already connected
    await this.storage.connect();
  }

  /**
   * Get a stored session by ID
   *
   * Note: Uses atomic GETEX to extend TTL while reading, preventing race conditions
   * where concurrent readers might resurrect expired sessions.
   *
   * @param sessionId - The session ID to look up
   * @param options - Optional parameters for rate limiting
   * @param options.clientIdentifier - Client identifier (e.g., IP address) for rate limiting.
   *   When provided, rate limiting is applied per-client to prevent session enumeration.
   *   If not provided, falls back to sessionId which provides DoS protection per-session.
   */
  async get(sessionId: string, options?: { clientIdentifier?: string }): Promise<StoredSession | null> {
    this.validateSessionId(sessionId);

    // Check rate limit if enabled
    // Use clientIdentifier for enumeration protection, fallback to sessionId for DoS protection
    if (this.rateLimiter) {
      const rateLimitKey = options?.clientIdentifier || sessionId;
      const rateLimitResult = this.rateLimiter.check(rateLimitKey);
      if (!rateLimitResult.allowed) {
        this.logger?.warn('[RedisSessionStore] Rate limit exceeded for session lookup', {
          sessionId: sessionId.slice(0, 20),
          clientIdentifier: options?.clientIdentifier ? options.clientIdentifier.slice(0, 20) : undefined,
          retryAfterMs: rateLimitResult.retryAfterMs,
        });
        return null;
      }
    }

    await this.ensureConnected();

    // Try to use GETEX for atomic get+extend TTL via underlying client
    let raw: string | null;
    const redis = this.storage.getClient();
    const ttlSeconds = Math.ceil(this.defaultTtlMs / 1000);

    if (redis?.getex) {
      try {
        // GETEX with EX is atomic - no race condition possible
        // Note: Key prefix is handled by adapter, but GETEX needs full key
        raw = await redis.getex(this.keyPrefix + sessionId, 'EX', ttlSeconds);
      } catch {
        // Fallback for older Redis versions that don't support GETEX
        raw = await this.storage.get(sessionId);
        if (raw) {
          // Extend TTL separately (non-atomic fallback)
          await this.storage.expire(sessionId, ttlSeconds);
        }
      }
    } else {
      // No direct client access, use adapter methods
      raw = await this.storage.get(sessionId);
      if (raw) {
        await this.storage.expire(sessionId, ttlSeconds);
      }
    }

    if (!raw) return null;

    const session = await this.read(sessionId, raw);
    if (!session) return null;

    // Bound Redis TTL by session.expiresAt to avoid keeping expired sessions in Redis
    // GETEX may have extended TTL beyond expiresAt, so we shorten it if needed
    if (session.session.expiresAt) {
      const ttlMs = Math.min(this.defaultTtlMs, session.session.expiresAt - Date.now());
      if (ttlMs > 0 && ttlMs < this.defaultTtlMs) {
        const boundedTtlSeconds = Math.ceil(ttlMs / 1000);
        // Fire-and-forget with logging - we're only optimizing cache eviction timing
        this.storage.expire(sessionId, boundedTtlSeconds).catch((err) => {
          this.logger?.warn('[RedisSessionStore] TTL extension failed', {
            sessionId: sessionId.slice(0, 20),
            error: (err as Error).message,
          });
        });
      }
    }

    // Update last accessed timestamp (in the returned object)
    // Note: We don't fire-and-forget a set() here because:
    // 1. GETEX already extended the Redis TTL
    // 2. Fire-and-forget can cause race conditions with deletion
    const updatedSession: StoredSession = {
      ...session,
      lastAccessedAt: Date.now(),
    };

    return updatedSession;
  }

  /** The session a stored text holds; null, with the record deleted, when it is not valid or its time is over. */
  private async read(sessionId: string, raw: string): Promise<StoredSession | null> {
    try {
      // With signing enabled, only a record whose signature verifies is read: an unsigned one is refused
      let parsed: StoredSession | null;
      if (this.security.enableSigning) {
        parsed = verifySession(raw, { secret: this.signingSecret });
        if (!parsed) {
          this.logger?.warn('[RedisSessionStore] Session signature verification failed', {
            sessionId: sessionId.slice(0, 20),
          });
          this.delete(sessionId).catch(() => void 0);
          return null;
        }
      } else {
        parsed = JSON.parse(raw);
      }

      const result = storedSessionSchema.safeParse(parsed);

      if (!result.success) {
        this.logger?.warn('[RedisSessionStore] Invalid session format', {
          sessionId: sessionId.slice(0, 20),
          errors: result.error.issues.slice(0, 3).map((i) => ({ path: i.path, message: i.message })),
        });
        // Delete invalid session data
        this.delete(sessionId).catch(() => void 0);
        return null;
      }

      const session = result.data;

      // Check absolute maximum lifetime (prevents indefinite session extension)
      const maxLifetimeAt = sessionMaxLifetimeAt(session, this.security.maxLifetimeMs);
      if (maxLifetimeAt && maxLifetimeAt < Date.now()) {
        this.logger?.info('[RedisSessionStore] Session exceeded max lifetime', {
          sessionId: sessionId.slice(0, 20),
          maxLifetimeAt,
        });
        await this.delete(sessionId);
        return null;
      }

      // Check application-level expiration (separate from Redis TTL)
      if (session.session.expiresAt && session.session.expiresAt < Date.now()) {
        // Session is logically expired - delete it
        // Note: We await the delete to ensure it completes before returning
        // This prevents race conditions where another read might get the expired session
        await this.delete(sessionId);
        return null;
      }

      return session;
    } catch (error) {
      this.logger?.warn('[RedisSessionStore] Failed to parse session', {
        sessionId: sessionId.slice(0, 20),
        error: (error as Error).message,
      });
      // Delete corrupted session payloads to prevent repeated failures
      this.delete(sessionId).catch(() => void 0);
      return null;
    }
  }

  /**
   * Store a session with optional TTL
   */
  async set(sessionId: string, session: StoredSession, ttlMs?: number): Promise<void> {
    this.validateSessionId(sessionId);
    await this.ensureConnected();

    const { text, ttlSeconds } = this.toStore(session, ttlMs);
    await this.storage.set(sessionId, text, ...(ttlSeconds ? [{ ttlSeconds }] : []));
  }

  /** Replace a stored session with what `change` makes of it, in one step. */
  async update(sessionId: string, change: (session: StoredSession) => StoredSession, ttlMs?: number): Promise<boolean> {
    this.validateSessionId(sessionId);
    await this.ensureConnected();
    return updateStoredText(this.storage, sessionId, async (raw) => {
      const session = await this.read(sessionId, raw);
      return session ? this.toStore(change(session), ttlMs) : undefined;
    });
  }

  /** The text a session is stored as, signed with `security.enableSigning`, and for how long. */
  private toStore(session: StoredSession, ttlMs?: number): TextToStore {
    const text = this.security.enableSigning
      ? signSession(session, { secret: this.signingSecret })
      : JSON.stringify(session);
    // Without a TTL the session's own expiry counts; one that is over already is removed on the next read
    const { expiresAt } = session.session;
    const lifetimeMs = ttlMs && ttlMs > 0 ? ttlMs : expiresAt ? expiresAt - Date.now() : 0;
    return lifetimeMs > 0 ? { text, ttlSeconds: Math.ceil(lifetimeMs / 1000) } : { text };
  }

  /**
   * Delete a session
   */
  async delete(sessionId: string): Promise<void> {
    this.validateSessionId(sessionId);
    await this.ensureConnected();
    await this.storage.delete(sessionId);
  }

  /**
   * Check if a session exists
   */
  async exists(sessionId: string): Promise<boolean> {
    this.validateSessionId(sessionId);
    await this.ensureConnected();
    return this.storage.exists(sessionId);
  }

  /**
   * Allocate a new session ID
   */
  allocId(): string {
    return randomUUID();
  }

  /**
   * Disconnect from Redis (only if we created the connection)
   */
  async disconnect(): Promise<void> {
    // The adapter never closes a client it was given; it closes the subscriber connection it opened
    if (!this.externalInstance || this.subscribed) {
      await this.storage.disconnect();
    }
  }

  /** Publish to the instances sharing this store; how many it reached (on a cluster, the most counted around it). */
  async publish(channel: string, message: string): Promise<number> {
    await this.ensureConnected();
    const client = this.storage.getClient();
    if (!client || !isRedisClusterClient(client)) return this.storage.publish(channel, message);
    const prefixed = `${this.keyPrefix}${channel}`;
    const before = await countRedisSubscribers(client, prefixed, { strict: true });
    const received = await this.storage.publish(channel, message);
    const after = await countRedisSubscribers(client, prefixed, { strict: true });
    return Math.max(before, received, after);
  }

  /**
   * Listen on a channel of this store's Redis, named under its key prefix, on a connection of its own.
   * Resolves once subscribed, with a function that stops listening.
   */
  async subscribe(channel: string, onMessage: (message: string) => void): Promise<() => Promise<void>> {
    await this.ensureConnected();
    this.subscribed = true;
    return this.storage.subscribe(channel, (message) => onMessage(message));
  }

  /**
   * Get the underlying Redis client (for advanced use cases): an ioredis `Redis` is typed
   * {@link FrontMcpRedisClient} (BC2-167).
   */
  getRedisClient(): FrontMcpRedisClient | undefined {
    return this.storage.getClient();
  }

  /**
   * Test Redis connection by sending a PING command.
   * Useful for validating connection on startup.
   *
   * @returns true if connection is healthy, false otherwise
   */
  async ping(): Promise<boolean> {
    try {
      await this.ensureConnected();
      return this.storage.ping();
    } catch (error) {
      this.logger?.error('[RedisSessionStore] Connection failed', {
        error: (error as Error).message,
      });
      return false;
    }
  }
}
