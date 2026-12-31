// file: libs/sdk/src/skill/session/skill-session-store.interface.ts

import { createEmptySessionState, type SkillSessionState } from './skill-session.types';

/**
 * Interface for skill session storage.
 * Implementations can store session state in memory, Redis, etc.
 */
export interface SkillSessionStore {
  /**
   * Save or update a session state.
   */
  save(session: SkillSessionState): Promise<void>;

  /**
   * Make a change to a session as it is kept now, in one step, so that requests at the same time keep each other's
   * changes. A session not kept yet starts empty; `apply` may run more than once.
   */
  change(sessionId: string, apply: (session: SkillSessionState) => void): Promise<void>;

  /**
   * Get a session state by ID.
   * Returns null if session doesn't exist.
   */
  get(sessionId: string): Promise<SkillSessionState | null>;

  /**
   * Update specific fields of a session.
   */
  update(sessionId: string, updates: Partial<SkillSessionState>): Promise<void>;

  /**
   * Delete a session.
   */
  delete(sessionId: string): Promise<void>;

  /** Whether `sessionId` can be saved: it is kept already, or the store has room for one more session. */
  hasRoomFor?(sessionId: string): Promise<boolean>;

  /**
   * List active sessions (sessions with an active skill).
   */
  listActive(options?: { limit?: number }): Promise<SkillSessionState[]>;

  /**
   * Clean up expired sessions.
   * @param maxAge - Maximum age in milliseconds
   */
  cleanup(maxAge: number): Promise<number>;

  /**
   * Store type identifier.
   */
  readonly type: 'memory' | 'redis' | 'custom';
}

/** How long a session is unused before a full store gives its place to another one. */
const IDLE_SESSION_MS = 60 * 60 * 1000;

/**
 * In-memory implementation of SkillSessionStore.
 * Suitable for single-instance deployments or testing.
 */
export class MemorySkillSessionStore implements SkillSessionStore {
  readonly type = 'memory' as const;
  private sessions = new Map<string, SkillSessionState>();
  /** When each session was used last, the one unused the longest first. */
  private readonly lastUsedAt = new Map<string, number>();

  /**
   * Deep-clone the activeSkills Map and its nested Sets.
   */
  private cloneActiveSkills(
    activeSkills: Map<string, import('./skill-session.types').ActiveSkillInfo>,
  ): Map<string, import('./skill-session.types').ActiveSkillInfo> {
    const cloned = new Map<string, import('./skill-session.types').ActiveSkillInfo>();
    for (const [id, info] of activeSkills) {
      cloned.set(id, {
        ...info,
        allowedTools: new Set(info.allowedTools),
        requiredTools: new Set(info.requiredTools),
      });
    }
    return cloned;
  }

  constructor(private readonly maxSessions = 10_000) {}

  async hasRoomFor(sessionId: string): Promise<boolean> {
    return this.sessions.has(sessionId) || this.sessions.size < this.maxSessions || this.idleSession() !== undefined;
  }

  /** The session unused the longest, if that is long enough to release it: a client that left without a `DELETE`. */
  private idleSession(): string | undefined {
    const [oldest] = this.lastUsedAt;
    return oldest && Date.now() - oldest[1] >= IDLE_SESSION_MS ? oldest[0] : undefined;
  }

  private markUsed(sessionId: string): void {
    this.lastUsedAt.delete(sessionId);
    this.lastUsedAt.set(sessionId, Date.now());
  }

  private forget(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.lastUsedAt.delete(sessionId);
  }

  async save(session: SkillSessionState): Promise<void> {
    this.takePlace(session.sessionId);
    // Clone the session to avoid reference issues
    this.sessions.set(session.sessionId, {
      ...session,
      activeSkills: this.cloneActiveSkills(session.activeSkills),
      allowedTools: new Set(session.allowedTools),
      requiredTools: new Set(session.requiredTools),
      approvedTools: new Set(session.approvedTools),
      deniedTools: new Set(session.deniedTools),
    });
  }

  async change(sessionId: string, apply: (session: SkillSessionState) => void): Promise<void> {
    const session = this.sessions.get(sessionId) ?? createEmptySessionState(sessionId);
    this.takePlace(sessionId);
    apply(session);
    this.sessions.set(sessionId, session);
  }

  private takePlace(sessionId: string): void {
    if (!this.sessions.has(sessionId) && this.sessions.size >= this.maxSessions) {
      const idle = this.idleSession();
      if (idle === undefined) {
        throw new Error(`The skill session store keeps its maximum of ${this.maxSessions} sessions`);
      }
      this.forget(idle);
    }
    this.markUsed(sessionId);
  }

  async get(sessionId: string): Promise<SkillSessionState | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    this.markUsed(sessionId);

    // Return a clone
    return {
      ...session,
      activeSkills: this.cloneActiveSkills(session.activeSkills),
      allowedTools: new Set(session.allowedTools),
      requiredTools: new Set(session.requiredTools),
      approvedTools: new Set(session.approvedTools),
      deniedTools: new Set(session.deniedTools),
    };
  }

  async update(sessionId: string, updates: Partial<SkillSessionState>): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    // Deep-clone Set and Map fields to avoid mutation issues
    const clonedUpdates = { ...updates };
    if (updates.activeSkills) {
      clonedUpdates.activeSkills = this.cloneActiveSkills(updates.activeSkills);
    }
    if (updates.allowedTools) {
      clonedUpdates.allowedTools = new Set(updates.allowedTools);
    }
    if (updates.requiredTools) {
      clonedUpdates.requiredTools = new Set(updates.requiredTools);
    }
    if (updates.approvedTools) {
      clonedUpdates.approvedTools = new Set(updates.approvedTools);
    }
    if (updates.deniedTools) {
      clonedUpdates.deniedTools = new Set(updates.deniedTools);
    }

    Object.assign(session, clonedUpdates);
  }

  async delete(sessionId: string): Promise<void> {
    this.forget(sessionId);
  }

  async listActive(options?: { limit?: number }): Promise<SkillSessionState[]> {
    const active: SkillSessionState[] = [];
    const limit = options?.limit ?? Infinity;

    for (const session of this.sessions.values()) {
      if (session.activeSkillId !== null) {
        active.push({
          ...session,
          activeSkills: this.cloneActiveSkills(session.activeSkills),
          allowedTools: new Set(session.allowedTools),
          requiredTools: new Set(session.requiredTools),
          approvedTools: new Set(session.approvedTools),
          deniedTools: new Set(session.deniedTools),
        });
        if (active.length >= limit) break;
      }
    }

    return active;
  }

  async cleanup(maxAge: number): Promise<number> {
    const now = Date.now();
    let cleaned = 0;

    for (const [sessionId, session] of this.sessions) {
      // Clean up sessions older than maxAge based on startedAt timestamp
      if (session.startedAt > 0 && now - session.startedAt > maxAge) {
        this.forget(sessionId);
        cleaned++;
      }
    }

    return cleaned;
  }

  /**
   * Clear all sessions. Useful for testing.
   */
  clear(): void {
    this.sessions.clear();
    this.lastUsedAt.clear();
  }

  /**
   * Get the number of stored sessions.
   */
  size(): number {
    return this.sessions.size;
  }
}

/**
 * Factory function to create a skill session store.
 */
export function createSkillSessionStore(options?: {
  type?: 'memory' | 'redis';
  redis?: {
    host?: string;
    port?: number;
    keyPrefix?: string;
  };
}): SkillSessionStore {
  const type = options?.type ?? 'memory';

  switch (type) {
    case 'memory':
      return new MemorySkillSessionStore();

    case 'redis':
      // Redis implementation would go here
      // For now, fall back to memory
      console.warn('Redis skill session store not implemented, using memory store');
      return new MemorySkillSessionStore();

    default:
      return new MemorySkillSessionStore();
  }
}
