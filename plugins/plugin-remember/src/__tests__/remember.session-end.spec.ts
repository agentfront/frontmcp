import type { FrontMcpContext } from '@frontmcp/sdk';

import { RememberAccessor } from '../providers/remember-accessor.provider';
import { RememberEraser } from '../providers/remember-eraser.provider';
import RememberMemoryProvider from '../providers/remember-memory.provider';
import type { RememberPluginOptions } from '../remember.types';

const config = (overrides: Partial<RememberPluginOptions> = {}): RememberPluginOptions =>
  ({
    type: 'memory',
    keyPrefix: 'remember:',
    encryption: { enabled: true },
    skipLegacyPurge: true,
    ...overrides,
  }) as RememberPluginOptions;

function contextOf(session: string, sub?: string): FrontMcpContext {
  const user = sub ? { sub } : { sub: `anon:${session}` };
  return {
    sessionId: session,
    authInfo: { sessionId: session, clientId: user.sub, user, extra: { sub: user.sub, user } },
  } as unknown as FrontMcpContext;
}

describe('Remember session memory when a session ends', () => {
  let store: RememberMemoryProvider;
  let eraser: RememberEraser;

  beforeEach(() => {
    store = new RememberMemoryProvider();
    eraser = new RememberEraser(store, config());
  });

  afterEach(async () => {
    await store.close();
  });

  it('erases the session memory of the session that ended, and only its', async () => {
    const ended = new RememberAccessor(store, contextOf('session-a'), config());
    const other = new RememberAccessor(store, contextOf('session-b'), config());
    await ended.set('draft', 'kept by a');
    await ended.set('step', 3);
    await other.set('draft', 'kept by b');

    await eraser.onSessionEnd('session-a');

    await expect(ended.get('draft')).resolves.toBeUndefined();
    await expect(ended.get('step')).resolves.toBeUndefined();
    await expect(other.get('draft')).resolves.toBe('kept by b');
  });

  it("keeps the tool memory of the session that ended until its TTL, and eraseOwner() erases it with the session's id", async () => {
    const ended = new RememberAccessor(store, contextOf('session-a'), config());
    await ended.set('cursor', 'page-3', { scope: 'tool' });

    await eraser.onSessionEnd('session-a');
    await expect(ended.get('cursor', { scope: 'tool' })).resolves.toBe('page-3');

    await expect(eraser.eraseOwner({ sessionId: 'session-a' })).resolves.toBe(1);
    await expect(ended.get('cursor', { scope: 'tool' })).resolves.toBeUndefined();
  });

  it('keeps the user memory of a signed-in caller whose session ended', async () => {
    const alice = new RememberAccessor(store, contextOf('session-a', 'alice'), config());
    await alice.set('draft', 'session value');
    await alice.set('theme', 'dark', { scope: 'user' });

    await eraser.onSessionEnd('session-a');

    await expect(alice.get('draft')).resolves.toBeUndefined();
    const next = new RememberAccessor(store, contextOf('session-b', 'alice'), config());
    await expect(next.get('theme', { scope: 'user' })).resolves.toBe('dark');
  });

  it("removes the ended session's entries from a signed-in user's index, so quota no longer counts them", async () => {
    const quota = config({ quota: { maxEntries: 2 } });
    const first = new RememberAccessor(store, contextOf('session-a', 'alice'), quota);
    await first.set('one', 1);
    await first.set('two', 2);

    await eraser.onSessionEnd('session-a');

    const second = new RememberAccessor(store, contextOf('session-b', 'alice'), quota);
    await expect(second.set('three', 3)).resolves.toBeDefined();
    await expect(second.set('four', 4)).resolves.toBeDefined();
    const ownerKeys = (await store.keys('remember:v2:owner:*')).filter((key) => key.includes('session-a'));
    expect(ownerKeys).toEqual([]);
  });

  it('erases nothing for a session that kept nothing, and is safe to run twice', async () => {
    await expect(eraser.eraseSession('session-none')).resolves.toBe(0);

    const accessor = new RememberAccessor(store, contextOf('session-a'), config());
    await accessor.set('draft', 'x');
    await expect(eraser.eraseSession('session-a')).resolves.toBe(1);
    await expect(eraser.eraseSession('session-a')).resolves.toBe(0);
  });

  it('erases a session whose id is longer than one store pattern may be', async () => {
    const longId = `${'x'.repeat(700)}-session`;
    const quota = config({ quota: { maxEntries: 5 } });
    const accessor = new RememberAccessor(store, contextOf(longId, 'alice'), quota);
    await accessor.set('draft', 'long');

    await expect(eraser.eraseSession(longId)).resolves.toBe(1);
    await expect(accessor.get('draft')).resolves.toBeUndefined();
    expect((await store.keys('remember:v2:owner:*')).filter((key) => key.includes('-session'))).toEqual([]);
  });

  it('erases a session whose id holds glob and separator characters as that id alone', async () => {
    const odd = new RememberAccessor(store, contextOf('a*b:[c]'), config());
    const near = new RememberAccessor(store, contextOf('aXb:[c]'), config());
    await odd.set('draft', 'odd');
    await near.set('draft', 'near');

    await eraser.onSessionEnd('a*b:[c]');

    await expect(odd.get('draft')).resolves.toBeUndefined();
    await expect(near.get('draft')).resolves.toBe('near');
  });
});
