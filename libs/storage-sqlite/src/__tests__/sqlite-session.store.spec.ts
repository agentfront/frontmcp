import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SqliteSessionStore } from '../sqlite-session.store';

function tmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-session-'));
  return path.join(dir, 'test.sqlite');
}

function cleanup(dbPath: string): void {
  try {
    const dir = path.dirname(dbPath);
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

describe('SqliteSessionStore', () => {
  let store: SqliteSessionStore;
  let dbPath: string;

  beforeEach(() => {
    dbPath = tmpDbPath();
    store = new SqliteSessionStore({
      path: dbPath,
      ttlCleanupIntervalMs: 0,
    });
  });

  afterEach(() => {
    store.close();
    cleanup(dbPath);
  });

  it('should allocate unique session IDs', () => {
    const id1 = store.allocId();
    const id2 = store.allocId();
    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    expect(id1).not.toBe(id2);
  });

  it('should create and retrieve a session', async () => {
    const sessionData = {
      session: {
        id: 'session-1',
        authorizationId: 'auth-1',
        protocol: 'streamable-http',
        createdAt: Date.now(),
        nodeId: 'node-1',
      },
      authorizationId: 'auth-1',
      createdAt: Date.now(),
      lastAccessedAt: Date.now(),
    };

    await store.set('session-1', sessionData);
    const retrieved = await store.get('session-1');
    expect(retrieved).toEqual(sessionData);
  });

  it('should return null for non-existent session', async () => {
    const result = await store.get('nonexistent');
    expect(result).toBeNull();
  });

  it('should check session existence', async () => {
    expect(await store.exists('session-1')).toBe(false);

    await store.set('session-1', { createdAt: Date.now() });
    expect(await store.exists('session-1')).toBe(true);
  });

  it('should delete a session', async () => {
    await store.set('session-1', { createdAt: Date.now() });
    expect(await store.exists('session-1')).toBe(true);

    await store.delete('session-1');
    expect(await store.exists('session-1')).toBe(false);
  });

  it('should expire sessions based on TTL', async () => {
    await store.set('session-1', { createdAt: Date.now() }, 1); // 1ms TTL

    // Wait for expiry
    await new Promise((r) => setTimeout(r, 10));

    const result = await store.get('session-1');
    expect(result).toBeNull();
  });

  it('should use custom defaultTtlMs and expire after TTL', async () => {
    const customStore = new SqliteSessionStore({
      path: dbPath,
      defaultTtlMs: 50,
      keyPrefix: 'custom-ttl:',
      ttlCleanupIntervalMs: 0,
    });

    await customStore.set('sess-1', { createdAt: Date.now() });
    expect(await customStore.get('sess-1')).not.toBeNull();

    await new Promise((r) => setTimeout(r, 60));
    expect(await customStore.get('sess-1')).toBeNull();

    customStore.close();
  });

  it('should use custom key prefix', () => {
    const customStore = new SqliteSessionStore({
      path: dbPath,
      keyPrefix: 'custom:',
      ttlCleanupIntervalMs: 0,
    });

    customStore.close();
    // Verify it doesn't throw with custom prefix
    expect(true).toBe(true);
  });

  it('should use namespace isolation between stores', async () => {
    const dbPath2 = tmpDbPath();
    const store2 = new SqliteSessionStore({
      path: dbPath2,
      keyPrefix: 'ns2:session:',
      ttlCleanupIntervalMs: 0,
    });

    await store.set('session-1', { ns: 'default' });
    await store2.set('session-1', { ns: 'ns2' });

    expect(await store.get('session-1')).toEqual({ ns: 'default' });
    expect(await store2.get('session-1')).toEqual({ ns: 'ns2' });

    store2.close();
    cleanup(dbPath2);
  });

  describe('update', () => {
    it('replaces a session with what the change makes of it, and renews its TTL', async () => {
      await store.set('session-1', { visits: 1, name: 'kept' }, 1_000);

      await expect(store.update('session-1', (session) => ({ ...session, visits: 2 }), 60_000)).resolves.toBe(true);

      expect(await store.get('session-1')).toEqual({ visits: 2, name: 'kept' });
      expect(store.getKvStore().ttl('mcp:session:session-1')).toBeGreaterThan(1_000);
    });

    it('is false for a session that is not stored, and stores none', async () => {
      const change = jest.fn((session) => session);

      await expect(store.update('session-1', change)).resolves.toBe(false);

      expect(change).not.toHaveBeenCalled();
      expect(await store.exists('session-1')).toBe(false);
    });

    it('keeps the changes that two stores on one file make at once', async () => {
      const other = new SqliteSessionStore({ path: dbPath, ttlCleanupIntervalMs: 0 });
      await store.set('session-1', { visits: 0 });
      const visit = (session: Record<string, unknown>) => ({ visits: Number(session['visits']) + 1 });

      await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? store : other).update('session-1', visit)));

      expect(await store.get('session-1')).toEqual({ visits: 20 });
      other.close();
    });
  });
});
