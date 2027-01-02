import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { deriveEncryptionKey, encryptValue } from '../encryption';
import { SqliteKvStore } from '../sqlite-kv.store';

function tmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-enc-'));
  return path.join(dir, 'test.sqlite');
}

function cleanup(dbPath: string): void {
  try {
    const dir = path.dirname(dbPath);
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Cleanup is best-effort; temp directories are reclaimed by the OS
  }
}

describe('SqliteKvStore with encryption', () => {
  let store: SqliteKvStore;
  let dbPath: string;
  const secret = 'test-encryption-secret-for-kv';
  const key = deriveEncryptionKey(secret);

  beforeEach(() => {
    dbPath = tmpDbPath();
    store = new SqliteKvStore({
      path: dbPath,
      encryption: { secret },
      ttlCleanupIntervalMs: 0,
    });
  });

  afterEach(() => {
    store.close();
    cleanup(dbPath);
  });

  it('should encrypt values at rest', () => {
    store.set('key1', 'sensitive-data');

    // Read raw value from database to verify it's encrypted
    const db = store.getDatabase();
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get('key1') as { value: string };
    expect(row.value).not.toBe('sensitive-data');
    expect(row.value).toContain(':'); // encrypted format: v2:iv:tag:ciphertext
  });

  it('should decrypt values correctly on read', () => {
    store.set('key1', 'sensitive-data');
    expect(store.get('key1')).toBe('sensitive-data');
  });

  it('should encrypt/decrypt JSON values', () => {
    const data = { password: 'hunter2', token: 'abc123' };
    store.setJSON('secrets', data);
    expect(store.getJSON('secrets')).toEqual(data);
  });

  it('should not decrypt with different secret', () => {
    store.set('key1', 'sensitive-data');
    store.close();

    // Open with different secret
    const wrongStore = new SqliteKvStore({
      path: dbPath,
      encryption: { secret: 'wrong-secret' },
      ttlCleanupIntervalMs: 0,
    });

    expect(() => wrongStore.get('key1')).toThrow();
    wrongStore.close();
  });

  it('should store keys in plaintext', () => {
    store.set('my-key', 'my-value');

    // Read raw key from database to verify it's plaintext
    const db = store.getDatabase();
    const row = db.prepare('SELECT key FROM kv WHERE key = ?').get('my-key') as { key: string };
    expect(row.key).toBe('my-key');
  });

  it('keeps a value through a new expiry, also one set before its value is read', () => {
    store.set('key1', 'sensitive-data', 1_000);
    expect(store.expire('key1', 60_000)).toBe(true);
    expect(store.get('key1')).toBe('sensitive-data');
    expect(store.ttl('key1')).toBeGreaterThan(1_000);
    expect(store.expire('missing', 60_000)).toBe(false);
  });

  it('does not set the expiry of a value that has expired', () => {
    store.set('key1', 'sensitive-data', -1);
    expect(store.expire('key1', 60_000)).toBe(false);
  });

  it('sets the expiry of the value another store wrote in between', () => {
    store.set('key1', 'first');
    const other = new SqliteKvStore({ path: dbPath, encryption: { secret }, ttlCleanupIntervalMs: 0 });
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValueOnce(now);
    clock.mockImplementationOnce(() => {
      other.set('key1', 'second');
      return now;
    });
    try {
      expect(store.expire('key1', 60_000)).toBe(true);
      expect(store.get('key1')).toBe('second');
      expect(store.ttl('key1')).toBeGreaterThan(0);
    } finally {
      clock.mockRestore();
      other.close();
    }
  });

  it('gives up on the expiry of a value that changes every time', () => {
    store.set('key1', 'first');
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => {
      store
        .getDatabase()
        .prepare('UPDATE kv SET value = ? WHERE key = ?')
        .run(encryptValue(key, String(Math.random()), ['kv', 'key1', null]), 'key1');
      return 1_700_000_000_000;
    });
    try {
      expect(() => store.expire('key1', 60_000)).toThrow('kept changing');
    } finally {
      clock.mockRestore();
    }
  });
});
