/**
 * The SQLite adapter's sets: a JSON array under one key, read and written in one transaction, so two connections to
 * the same file never lose each other's members.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { StorageOperationError } from '@frontmcp/utils';

import { SqliteStorageAdapter } from '../sqlite-storage.adapter';

describe('SqliteStorageAdapter sets', () => {
  let dir: string;
  let adapter: SqliteStorageAdapter;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-sets-'));
    adapter = new SqliteStorageAdapter({ path: path.join(dir, 'sets.sqlite'), ttlCleanupIntervalMs: 0 });
    await adapter.connect();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await adapter.disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('adds each member once, removes members, and deletes a set left empty', async () => {
    await adapter.addToSet('index', ['crm', 'jira']);
    await adapter.addToSet('index', ['crm']);

    expect((await adapter.setMembers('index')).sort()).toEqual(['crm', 'jira']);
    await adapter.removeFromSet('index', ['crm']);
    expect(await adapter.setMembers('index')).toEqual(['jira']);
    await adapter.removeFromSet('index', ['jira']);
    expect(await adapter.exists('index')).toBe(false);
  });

  it('raises the TTL to the longest member, keeps it on a remove, and never gives a set without expiry one', async () => {
    await adapter.addToSet('index', ['crm'], { ttlSeconds: 60 });
    await adapter.addToSet('index', ['jira'], { ttlSeconds: 10 });
    expect(await adapter.ttl('index')).toBe(60);
    await adapter.removeFromSet('index', ['jira']);
    expect(await adapter.ttl('index')).toBe(60);

    await adapter.addToSet('index', ['notes']);
    await adapter.addToSet('index', ['short'], { ttlSeconds: 5 });
    expect(await adapter.ttl('index')).toBe(-1);
  });

  it('keeps every member two connections to the same file add at once', async () => {
    const other = new SqliteStorageAdapter({ path: path.join(dir, 'sets.sqlite'), ttlCleanupIntervalMs: 0 });
    await other.connect();
    const providers = Array.from({ length: 20 }, (_, index) => `provider-${index}`);

    await Promise.all(providers.map((provider, index) => (index % 2 ? adapter : other).addToSet('index', [provider])));

    expect((await adapter.setMembers('index')).sort()).toEqual([...providers].sort());
    await other.disconnect();
  });

  it('refuses a key that holds another value', async () => {
    await adapter.set('index', 'not a set');

    await expect(adapter.addToSet('index', ['crm'])).rejects.toThrow(StorageOperationError);
  });
});
