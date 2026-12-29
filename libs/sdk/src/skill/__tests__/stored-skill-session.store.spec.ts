import type { SessionStore, StoredSession } from '@frontmcp/auth/schemas';

import { InMemorySessionStore } from '../../__test-utils__/helpers/in-memory-session.store';
import type { SkillContent } from '../../common/interfaces';
import { InvalidTransportSessionError } from '../../errors/transport.errors';
import { SkillSessionUnknownError } from '../errors';
import { SkillSessionManager, StoredSkillSessionStore, type SkillPolicyMode } from '../session';

const skill = (id: string, tools: string[]): SkillContent => ({
  id,
  name: id,
  description: id,
  instructions: id,
  tools: tools.map((name) => ({ name })),
});

const loaded = (content: SkillContent) => ({
  skill: content,
  availableTools: [],
  missingTools: [],
  isComplete: true,
});

const record = (id: string, skillSession?: string): StoredSession => ({
  session: { id, authorizationId: 'auth', protocol: 'streamable-http', createdAt: 1, nodeId: 'node' },
  authorizationId: 'auth',
  createdAt: 1,
  lastAccessedAt: 1,
  ...(skillSession !== undefined && { skillSession }),
});

/** The part of the transport service the store uses: `stored` are the sessions whose record it wrote or read. */
function recordsOf(sessions: SessionStore, stored: string[]) {
  return {
    async withStoredSession<T>(sessionId: string, operation: (store: SessionStore) => Promise<T | null>) {
      const result = await operation(sessions);
      if (result === null && stored.includes(sessionId)) throw new InvalidTransportSessionError('gone');
      return result ?? undefined;
    },
  };
}

describe('the active skills of a session in its record', () => {
  let sessions: InMemorySessionStore;

  beforeEach(async () => {
    sessions = new InMemorySessionStore();
    await sessions.set('s1', record('s1', ''));
  });

  /** An instance of the server, with a manager of its own on the shared sessions. */
  const instance = () =>
    new SkillSessionManager({}, undefined, new StoredSkillSessionStore(() => recordsOf(sessions, ['s1'])));

  const activate = (manager: SkillSessionManager, content: SkillContent, policyMode?: SkillPolicyMode) =>
    manager.runWithSession('s1', async () => {
      manager.activateSkill(content.id, content, loaded(content), policyMode && { policyMode });
    });

  const isAllowed = (manager: SkillSessionManager, tool: string, sessionId = 's1') =>
    manager.runWithSession(sessionId, async () => manager.isToolAllowed(tool));

  it('is read by every instance, as the last change left it', async () => {
    const [first, second] = [instance(), instance()];

    await activate(first, skill('review', ['read']), 'strict');
    expect([await isAllowed(second, 'read'), await isAllowed(second, 'merge')]).toEqual([true, false]);

    await second.runWithSession('s1', async () => second.deactivateSkill());
    expect(await isAllowed(first, 'merge')).toBe(true);
    expect((await sessions.get('s1'))?.skillSession).toBe('');
  });

  it('keeps both skills that two requests activate at once', async () => {
    const [first, second] = [instance(), instance()];

    await Promise.all([
      activate(first, skill('review', ['read']), 'strict'),
      activate(second, skill('label', ['tag'])),
    ]);

    const allowed = ['read', 'tag', 'merge'].map((tool) => isAllowed(instance(), tool));
    expect(await Promise.all(allowed)).toEqual([true, true, false]);
  });

  it('keeps an approval and a denial of one tool each, made at once', async () => {
    const [first, second] = [instance(), instance()];
    await activate(first, skill('review', ['read', 'comment']), 'approval');

    await Promise.all([
      first.runWithSession('s1', async () => first.approveToolForSession('merge')),
      second.runWithSession('s1', async () => second.denyToolForSession('comment')),
    ]);

    expect([await isAllowed(first, 'merge'), await isAllowed(first, 'comment')]).toEqual([true, false]);
  });

  it('does not carry an approval over to a skill activated after the approved one ended', async () => {
    const [first, second] = [instance(), instance()];
    await activate(first, skill('review', ['read']), 'approval');

    await first.runWithSession('s1', async () => {
      await second.runWithSession('s1', async () => second.deactivateSkill());
      first.approveToolForSession('merge');
    });
    await activate(second, skill('label', ['tag']), 'approval');

    expect(await isAllowed(first, 'merge')).toBe(false);
  });

  it('is kept in memory for a session without a record', async () => {
    const [first, second] = [instance(), instance()];

    await first.runWithSession('in-process', async () => {
      const content = skill('review', ['read']);
      first.activateSkill('review', content, loaded(content), { policyMode: 'strict' });
    });

    expect(await isAllowed(first, 'merge', 'in-process')).toBe(false);
    expect(await isAllowed(second, 'merge', 'in-process')).toBe(true);
  });

  it.each([
    ['does not tell which skills are active', record('s1')],
    ['holds text that is no state', record('s1', 'x')],
    ['holds a state without an active skill', record('s1', '{}')],
    ['is gone', undefined],
  ])('runs and activates nothing when the record %s, and ends the session', async (_case, kept) => {
    await sessions.delete('s1');
    if (kept) await sessions.set('s1', kept);
    const records = recordsOf(sessions, ['s1']);
    const access = jest.spyOn(records, 'withStoredSession');
    const manager = new SkillSessionManager({}, undefined, new StoredSkillSessionStore(() => records));
    const run = jest.fn(async () => undefined);

    await expect(manager.runWithSession('s1', run)).rejects.toThrow(SkillSessionUnknownError);

    expect(run).not.toHaveBeenCalled();
    // The transport service ends a session on this error
    await expect(access.mock.results[0].value).rejects.toThrow(InvalidTransportSessionError);
  });

  it('does not take a skill for active when the record could not be changed', async () => {
    jest.spyOn(sessions, 'update').mockRejectedValue(new Error('the store is down'));

    await expect(activate(instance(), skill('review', ['read']), 'strict')).rejects.toMatchObject({
      code: 'SKILL_SESSION_UNKNOWN',
      statusCode: 503,
    });
  });

  it('does not write the record for each tool call', async () => {
    const manager = instance();
    await activate(manager, skill('review', ['read']), 'strict');
    const update = jest.spyOn(sessions, 'update');

    await manager.runWithSession('s1', async () => manager.recordToolCall('read'));

    expect(update).not.toHaveBeenCalled();
  });
});
