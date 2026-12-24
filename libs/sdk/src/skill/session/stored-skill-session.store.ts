// file: libs/sdk/src/skill/session/stored-skill-session.store.ts

import type { StoredSession } from '@frontmcp/auth/schemas';

import type { FrontMcpLogger } from '../../common';
import { InvalidTransportSessionError } from '../../errors/transport.errors';
import { sessionIdHash } from '../../logger/session-id-hash';
import type { TransportService } from '../../transport/transport.registry';
import { SkillSessionUnknownError } from '../errors/skill-session-unknown.error';
import { MemorySkillSessionStore } from './skill-session-store.interface';
import { activeSkillsText, parseActiveSkills } from './skill-session.text';
import type { SkillSessionState } from './skill-session.types';

/** The session records of the server: see {@link TransportService.withStoredSession}. */
type SessionRecords = Pick<TransportService, 'withStoredSession'>;

/**
 * The skills active in a session, as its record holds them.
 *
 * @throws InvalidTransportSessionError when the record does not tell, as one an earlier version wrote
 */
function activeSkillsOf({ session, skillSession }: StoredSession): SkillSessionState {
  try {
    if (skillSession !== undefined) return parseActiveSkills(session.id, skillSession);
  } catch {
    // A text that is no state tells as little as none
  }
  throw new InvalidTransportSessionError('Invalid session: its record does not tell which skills are active.');
}

/**
 * Keeps the active skills of a session in the session's own record, so they last as long as the session does: after a
 * restart, and on every instance that shares the session store. A session without a record is kept in memory.
 * When the record cannot be read or changed, or does not tell, the request fails with {@link SkillSessionUnknownError}.
 * A record that is gone or does not tell also ends the session, so its next request is answered 404.
 */
export class StoredSkillSessionStore extends MemorySkillSessionStore {
  constructor(
    private readonly records: () => SessionRecords | undefined,
    private readonly logger?: FrontMcpLogger,
  ) {
    super();
  }

  override async get(sessionId: string): Promise<SkillSessionState | null> {
    const stored = await this.orUnknown(sessionId, () =>
      this.records()?.withStoredSession(sessionId, async (store) => {
        const record = await store.get(sessionId);
        return record && activeSkillsOf(record);
      }),
    );
    return stored ?? super.get(sessionId);
  }

  override async change(sessionId: string, apply: (session: SkillSessionState) => void): Promise<void> {
    const changeRecord = (record: StoredSession): StoredSession => {
      const state = activeSkillsOf(record);
      apply(state);
      return { ...record, skillSession: activeSkillsText(state) };
    };
    const changed = await this.orUnknown(sessionId, () =>
      this.records()?.withStoredSession(
        sessionId,
        async (store, ttlMs) => (await store.update(sessionId, changeRecord, ttlMs)) || null,
      ),
    );
    if (!changed) await super.change(sessionId, apply);
  }

  override async hasRoomFor(sessionId: string): Promise<boolean> {
    const stored = await this.orUnknown(sessionId, () =>
      this.records()?.withStoredSession(sessionId, async (store) => (await store.exists(sessionId)) || null),
    );
    return stored ?? super.hasRoomFor(sessionId);
  }

  private async orUnknown<T>(sessionId: string, operation: () => Promise<T> | undefined): Promise<T | undefined> {
    try {
      return await operation();
    } catch (error) {
      this.logger?.warn('The active skills of a session could not be read or stored', {
        sessionIdHash: sessionIdHash(sessionId),
        error: error instanceof Error ? error.message : String(error),
      });
      throw new SkillSessionUnknownError();
    }
  }
}
