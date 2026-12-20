/**
 * Tiny TTL Cache
 *
 * A simple in-memory cache with time-to-live expiration.
 */

export class TinyTtlCache<K, V> {
  private map = new Map<K, { v: V; exp: number }>();
  private lastSweepAt = Date.now();

  /** With `maxEntries`, expired entries are dropped on writes (once per TTL) and the oldest go past the cap. */
  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries?: number,
  ) {}

  get(k: K): V | undefined {
    const hit = this.map.get(k);
    if (!hit) return undefined;
    if (hit.exp < Date.now()) {
      this.map.delete(k);
      return undefined;
    }
    return hit.v;
  }

  set(k: K, v: V) {
    const now = Date.now();
    this.map.delete(k);
    this.map.set(k, { v, exp: now + this.ttlMs });
    if (this.maxEntries === undefined) return;
    if (now - this.lastSweepAt >= this.ttlMs) {
      this.lastSweepAt = now;
      this.cleanup();
    }
    for (const oldest of this.map.keys()) {
      if (this.map.size <= this.maxEntries) break;
      this.map.delete(oldest);
    }
  }

  delete(k: K): boolean {
    return this.map.delete(k);
  }

  clear(): void {
    this.map.clear();
  }

  size(): number {
    return this.map.size;
  }

  /**
   * Remove all expired entries
   */
  cleanup(): number {
    const now = Date.now();
    let removed = 0;
    for (const [k, { exp }] of this.map) {
      if (exp < now) {
        this.map.delete(k);
        removed++;
      }
    }
    return removed;
  }
}
