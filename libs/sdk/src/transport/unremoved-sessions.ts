import type { SessionStore, StoredSession } from '@frontmcp/auth';

import type { FrontMcpLogger } from '../common/interfaces/logger.interface';

/** How many sessions a node remembers whose record the store has not removed; the oldest make room. */
const MAX_UNREMOVED = 10_000;

/** The wait before the first new attempt, which doubles with each one that fails. */
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;

interface Removal {
  endedAt: number;
  /** Whether the store refused it, so it is tried again. */
  refused: boolean;
  /** Whether the store took the record as one that is over. */
  writtenAsOver: boolean;
}

/**
 * Whether the record is that of a session opened under the same id after `endedAt`, through another instance. One that
 * another instance only went on with keeps its `createdAt`: it is the session that ended, and is removed.
 */
function isOfLaterSession(stored: StoredSession | null, endedAt: number): boolean {
  return !!stored && stored.createdAt > endedAt;
}

/**
 * The sessions that ended here and whose stored record is still there. A record says that a session is open, so this
 * instance takes none of these for one, and removes the records the store refused to remove as soon as it takes that.
 *
 * Where the store takes a write but no removal, the record is written as one that is over, for the other instances.
 */
export class UnremovedSessions {
  private readonly removals = new Map<string, Removal>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;
  private closed = false;
  private hasWarned = false;
  private hasWarnedOfOldest = false;

  constructor(private readonly logger: Pick<FrontMcpLogger, 'warn' | 'info'>) {}

  /** Whether the session ended here, and its record was not removed yet. */
  has(sessionId: string): boolean {
    return this.removals.has(sessionId);
  }

  /** The id names an open session again: its record is that session's. */
  forget(sessionId: string): void {
    this.removals.delete(sessionId);
  }

  /** Remove the record of a session that ended. Rejects when the store refuses; the removal is then tried again. */
  async remove(store: SessionStore, sessionId: string): Promise<void> {
    const removal: Removal = { endedAt: Date.now(), refused: false, writtenAsOver: false };
    this.remember(sessionId, removal);
    try {
      await store.delete(sessionId);
      if (this.removals.get(sessionId) === removal) this.removals.delete(sessionId);
    } catch (error) {
      if (this.removals.get(sessionId) !== removal) throw error;
      removal.refused = true;
      this.scheduleRetry(store);
      removal.writtenAsOver = await this.writeAsOver(store, sessionId, removal.endedAt);
      if (removal.writtenAsOver) return;
      this.warnOnce(sessionId, error);
      throw error;
    }
  }

  /** Stop trying, after one last attempt that takes at most `withinMs`. */
  async close(store: SessionStore | undefined, withinMs: number): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (store && this.refusedIds().length > 0) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const elapsed = new Promise<void>((resolve) => (timeout = setTimeout(resolve, withinMs)));
      await Promise.race([this.removeRefused(store), elapsed]).finally(() => clearTimeout(timeout));
    }
    this.removals.clear();
  }

  private remember(sessionId: string, removal: Removal): void {
    // Set anew, so the map stays in the order of the ends
    this.removals.delete(sessionId);
    if (this.removals.size >= MAX_UNREMOVED) {
      const [[oldest, { refused, writtenAsOver }]] = this.removals;
      this.removals.delete(oldest);
      if (refused && !writtenAsOver) this.warnOfOldest(oldest);
    }
    this.removals.set(sessionId, removal);
  }

  /**
   * Give the record an end that has passed, and the shortest time to live; whether the store took it. The record of a
   * session opened later under the same id stays as it is.
   */
  private async writeAsOver(store: SessionStore, sessionId: string, endedAt: number): Promise<boolean> {
    const over = (stored: StoredSession): StoredSession => {
      if (isOfLaterSession(stored, endedAt)) throw new Error('the id names a session that was opened later');
      return { ...stored, session: { ...stored.session, expiresAt: Date.now() - 1 } };
    };
    try {
      await store.update(sessionId, over, 1);
      return true;
    } catch {
      return false;
    }
  }

  /** One warning for a store that refuses, however many sessions end meanwhile. */
  private warnOnce(sessionId: string, error: unknown): void {
    if (this.hasWarned) return;
    this.hasWarned = true;
    this.logger.warn(
      '[TransportService] The session store did not remove the record of an ended session. Its id is not served here, ' +
        'and the removal is tried again; until then, another instance or a restart can read the session as open',
      { sessionId: sessionId.slice(0, 20), error: error instanceof Error ? error.message : String(error) },
    );
  }

  /** One warning for a store that refuses, however many removals are given up. */
  private warnOfOldest(sessionId: string): void {
    if (this.hasWarnedOfOldest) return;
    this.hasWarnedOfOldest = true;
    this.logger.warn(
      `[TransportService] The session store refused the records of more than ${MAX_UNREMOVED} ended sessions. The oldest ` +
        'are not removed any more: such a session reads as open until its record expires',
      { sessionId: sessionId.slice(0, 20) },
    );
  }

  private refusedIds(): string[] {
    return [...this.removals].filter(([, removal]) => removal.refused).map(([sessionId]) => sessionId);
  }

  private scheduleRetry(store: SessionStore): void {
    if (this.closed || this.timer) return;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** this.attempt);
    this.attempt++;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.removeRefused(store).then((allRemoved) => {
        if (!allRemoved) return this.scheduleRetry(store);
        this.attempt = 0;
        if (this.hasWarned && !this.closed) {
          this.hasWarned = false;
          this.hasWarnedOfOldest = false;
          this.logger.info('[TransportService] The session store removed the records of the ended sessions');
        }
      });
    }, delay);
    this.timer.unref?.();
  }

  /** Try the refused removals again, up to the first the store refuses again; whether none is left. */
  private async removeRefused(store: SessionStore): Promise<boolean> {
    try {
      for (const sessionId of this.refusedIds()) {
        const removal = this.removals.get(sessionId);
        if (!removal) continue;
        const stored = await store.get(sessionId);
        const isGone = !stored && removal.writtenAsOver;
        if (!isGone && !isOfLaterSession(stored, removal.endedAt)) await store.delete(sessionId);
        if (this.removals.get(sessionId) === removal) this.removals.delete(sessionId);
      }
      return true;
    } catch {
      return false;
    }
  }
}
