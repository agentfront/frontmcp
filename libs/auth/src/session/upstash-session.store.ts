/**
 * Upstash Session Store
 *
 * Session store on Upstash Redis over its REST API (`@upstash/redis`), which runs on edge runtimes.
 * Uses @frontmcp/utils UpstashStorageAdapter internally.
 *
 * @warning **Atomicity Limitation**: the storage adapter has no atomic GET+EXPIRE (GETEX).
 * The `get()` method uses separate GET and EXPIRE calls, creating a small race window
 * where the session could expire between these two operations. For mission-critical
 * session handling requiring strict atomicity guarantees, consider using Redis directly
 * via `RedisSessionStore`.
 *
 * @see https://upstash.com/docs/redis/features/restapi
 */

import { randomUUID, UpstashStorageAdapter } from '@frontmcp/utils';

import type { AuthLogger } from '../common/auth-logger.interface';
import { SessionIdEmptyError } from '../errors/auth-internal.errors';
import { resolveSessionSigningSecret, signSession, verifySession } from './session-crypto';
import { SessionRateLimiter } from './session-rate-limiter';
import { updateStoredText, type TextToStore } from './stored-session.update';
import {
  sessionMaxLifetimeAt,
  storedSessionSchema,
  type SessionSecurityConfig,
  type SessionStore,
  type StoredSession,
} from './transport-session.types';

export interface UpstashSessionConfig {
  /**
   * Upstash REST URL
   * @default process.env.UPSTASH_REDIS_REST_URL
   */
  url?: string;

  /**
   * Upstash REST token
   * @default process.env.UPSTASH_REDIS_REST_TOKEN
   */
  token?: string;

  /**
   * Key prefix for session keys
   * @default 'mcp:session:'
   */
  keyPrefix?: string;

  /**
   * Default TTL in milliseconds for session extension on access
   * @default 3600000 (1 hour)
   */
  defaultTtlMs?: number;

  /**
   * Security hardening options
   */
  security?: SessionSecurityConfig;
}

/**
 * Upstash-backed session store implementation
 *
 * Provides persistent session storage for edge deployments using Upstash.
 * Sessions are stored as JSON with optional TTL.
 * Uses @frontmcp/utils UpstashStorageAdapter internally.
 */
export class UpstashSessionStore implements SessionStore {
  private readonly storage: UpstashStorageAdapter;
  private readonly keyPrefix: string;
  private readonly defaultTtlMs: number;
  private readonly logger?: AuthLogger;

  // Security features
  private readonly security: SessionSecurityConfig;
  private readonly rateLimiter?: SessionRateLimiter;
  /** The secret stored sessions are signed with, when `security.enableSigning` is on. */
  private readonly signingSecret?: string;

  constructor(
    config:
      | UpstashSessionConfig
      | {
          provider?: string;
          url?: string;
          token?: string;
          keyPrefix?: string;
          defaultTtlMs?: number;
          security?: SessionSecurityConfig;
        },
    logger?: AuthLogger,
  ) {
    this.keyPrefix = config.keyPrefix ?? 'mcp:session:';
    this.defaultTtlMs = config.defaultTtlMs ?? 3600000;
    this.logger = logger;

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

    // Create storage adapter
    this.storage = new UpstashStorageAdapter({
      url: config.url,
      token: config.token,
      keyPrefix: this.keyPrefix,
    });
  }

  /**
   * Validate session ID
   * @throws Error if sessionId is empty
   */
  private validateSessionId(sessionId: string): void {
    if (!sessionId || sessionId.trim() === '') {
      throw new SessionIdEmptyError('UpstashSessionStore');
    }
  }

  /**
   * Connect to Upstash
   * Thread-safe: concurrent calls will share the same connection via adapter.
   */
  async connect(): Promise<void> {
    // connect() is idempotent - it returns early if already connected
    await this.storage.connect();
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
   * Note: Upstash doesn't support GETEX, so we use GET + EXPIRE separately.
   * This is slightly less atomic than Redis GETEX but sufficient for most use cases.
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
        this.logger?.warn('[UpstashSessionStore] Rate limit exceeded for session lookup', {
          sessionId: sessionId.slice(0, 20),
          clientIdentifier: options?.clientIdentifier ? options.clientIdentifier.slice(0, 20) : undefined,
          retryAfterMs: rateLimitResult.retryAfterMs,
        });
        return null;
      }
    }

    await this.ensureConnected();

    // Get the session
    const raw = await this.storage.get(sessionId);
    if (!raw) return null;

    const ttlSeconds = Math.ceil(this.defaultTtlMs / 1000);

    // Extend TTL (fire-and-forget with logging, similar to Redis GETEX behavior)
    // Note: This is non-atomic - see class-level @warning for details
    this.storage.expire(sessionId, ttlSeconds).catch((err) => {
      this.logger?.warn('[UpstashSessionStore] TTL extension failed', {
        sessionId: sessionId.slice(0, 20),
        error: (err as Error).message,
      });
    });

    const session = await this.read(sessionId, raw);
    if (!session) return null;

    // Bound TTL by session.expiresAt to avoid keeping expired sessions
    if (session.session.expiresAt) {
      const ttlMs = Math.min(this.defaultTtlMs, session.session.expiresAt - Date.now());
      if (ttlMs > 0 && ttlMs < this.defaultTtlMs) {
        const boundedTtlSeconds = Math.ceil(ttlMs / 1000);
        // Fire-and-forget with logging - we're only optimizing cache eviction timing
        this.storage.expire(sessionId, boundedTtlSeconds).catch((err) => {
          this.logger?.warn('[UpstashSessionStore] TTL bound extension failed', {
            sessionId: sessionId.slice(0, 20),
            error: (err as Error).message,
          });
        });
      }
    }

    // Update last accessed timestamp (in the returned object)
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
          this.logger?.warn('[UpstashSessionStore] Session signature verification failed', {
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
        this.logger?.warn('[UpstashSessionStore] Invalid session format', {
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
        this.logger?.info('[UpstashSessionStore] Session exceeded max lifetime', {
          sessionId: sessionId.slice(0, 20),
          maxLifetimeAt,
        });
        await this.delete(sessionId);
        return null;
      }

      // Check application-level expiration (separate from the store's TTL)
      if (session.session.expiresAt && session.session.expiresAt < Date.now()) {
        // Session is logically expired - delete it
        await this.delete(sessionId);
        return null;
      }

      return session;
    } catch (error) {
      this.logger?.warn('[UpstashSessionStore] Failed to parse session', {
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
   * Disconnect from Upstash
   * Upstash uses REST API, so this just clears internal state
   */
  async disconnect(): Promise<void> {
    await this.storage.disconnect();
  }

  /**
   * Test Upstash connection by checking if we can access the API.
   * Useful for validating connection on startup.
   *
   * @returns true if connection is healthy, false otherwise
   */
  async ping(): Promise<boolean> {
    try {
      await this.ensureConnected();
      return this.storage.ping();
    } catch (error) {
      this.logger?.error('[UpstashSessionStore] Connection failed', {
        error: (error as Error).message,
      });
      return false;
    }
  }
}
