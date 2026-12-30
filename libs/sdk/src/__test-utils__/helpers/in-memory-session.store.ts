import type { SessionStore, StoredSession } from '@frontmcp/auth';
import { randomUUID } from '@frontmcp/utils';

/** A session store in memory, for specs. */
export class InMemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, StoredSession>();

  async get(sessionId: string): Promise<StoredSession | null> {
    return this.read(sessionId);
  }

  private read(sessionId: string): StoredSession | null {
    const stored = this.sessions.get(sessionId);
    if (!stored) return null;

    // Check absolute maximum lifetime (prevents indefinite session extension)
    if (stored.maxLifetimeAt && stored.maxLifetimeAt < Date.now()) {
      this.sessions.delete(sessionId);
      return null;
    }

    // Check expiration
    if (stored.session.expiresAt && stored.session.expiresAt < Date.now()) {
      this.sessions.delete(sessionId);
      return null;
    }

    // Update last accessed
    stored.lastAccessedAt = Date.now();
    return stored;
  }

  async set(sessionId: string, session: StoredSession, ttlMs?: number): Promise<void> {
    if (ttlMs) {
      session.session.expiresAt = Date.now() + ttlMs;
    }
    this.sessions.set(sessionId, session);
  }

  async update(sessionId: string, change: (session: StoredSession) => StoredSession, ttlMs?: number): Promise<boolean> {
    const stored = this.read(sessionId);
    if (!stored) return false;
    await this.set(sessionId, change(stored), ttlMs);
    return true;
  }

  async delete(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }

  async exists(sessionId: string): Promise<boolean> {
    const stored = this.sessions.get(sessionId);
    if (!stored) return false;

    // Check absolute maximum lifetime
    if (stored.maxLifetimeAt && stored.maxLifetimeAt < Date.now()) {
      this.sessions.delete(sessionId);
      return false;
    }

    // Check expiration
    if (stored.session.expiresAt && stored.session.expiresAt < Date.now()) {
      this.sessions.delete(sessionId);
      return false;
    }
    return true;
  }

  allocId(): string {
    return randomUUID();
  }
}
