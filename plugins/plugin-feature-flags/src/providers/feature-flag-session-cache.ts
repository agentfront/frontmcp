/** A cached adapter answer: `undefined` when the adapter has none (an unknown flag). */
export interface FeatureFlagCacheEntry {
  answer: boolean | undefined;
  expiresAt: number;
}

/** Sessions kept at most; the least recently used one is dropped past it. */
const MAX_SESSIONS = 10_000;

/**
 * The answers `cacheStrategy: 'session'` keeps, by verified session id, for one plugin instance.
 *
 * The accessor that reads them is built for each request, so a cache of its own ended with the
 * request. This one outlives the request: every request of a session reads the same answers until
 * `cacheTtlMs` passes.
 */
export class FeatureFlagSessionCache {
  private readonly sessions = new Map<string, Map<string, FeatureFlagCacheEntry>>();

  /** The answers cached for one session, created on first use. */
  entriesFor(sessionId: string): Map<string, FeatureFlagCacheEntry> {
    let entries = this.sessions.get(sessionId);
    if (entries) {
      // Most recently used last, so the oldest session is the first key
      this.sessions.delete(sessionId);
    } else {
      entries = new Map();
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined) this.sessions.delete(oldest);
      }
    }
    this.sessions.set(sessionId, entries);
    return entries;
  }
}
