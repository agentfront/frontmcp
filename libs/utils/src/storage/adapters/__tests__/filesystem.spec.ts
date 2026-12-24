/**
 * FileSystemStorageAdapter Tests
 */

import * as os from 'os';
import * as path from 'path';

import { sha256Hex } from '../../../crypto';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from '../../../fs';
import { StorageConnectionError, StorageNotConnectedError } from '../../errors';
import { FileSystemStorageAdapter } from '../filesystem';

describe('FileSystemStorageAdapter', () => {
  let adapter: FileSystemStorageAdapter;
  let testDir: string;

  beforeEach(async () => {
    // Create a temporary directory for each test
    testDir = await mkdtemp(path.join(os.tmpdir(), 'fs-adapter-test-'));
    adapter = new FileSystemStorageAdapter({ baseDir: testDir });
    await adapter.connect();
  });

  afterEach(async () => {
    // Clean up
    try {
      await adapter.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    try {
      await rm(testDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('Connection Lifecycle', () => {
    it('should connect successfully', async () => {
      const newAdapter = new FileSystemStorageAdapter({ baseDir: testDir });
      await newAdapter.connect();
      expect(await newAdapter.ping()).toBe(true);
      await newAdapter.disconnect();
    });

    it('should handle double connect', async () => {
      await adapter.connect(); // Already connected in beforeEach
      expect(await adapter.ping()).toBe(true);
    });

    it('should disconnect successfully', async () => {
      await adapter.disconnect();
      expect(await adapter.ping()).toBe(false);
    });

    it('should handle double disconnect', async () => {
      await adapter.disconnect();
      await adapter.disconnect();
      expect(await adapter.ping()).toBe(false);
    });

    it('should throw when not connected', async () => {
      const newAdapter = new FileSystemStorageAdapter({ baseDir: testDir });
      await expect(newAdapter.get('key')).rejects.toThrow(StorageNotConnectedError);
    });
  });

  describe('Core Operations', () => {
    it('should set and get a value', async () => {
      await adapter.set('key1', 'value1');
      const result = await adapter.get('key1');
      expect(result).toBe('value1');
    });

    it('should return null for non-existent key', async () => {
      const result = await adapter.get('nonexistent');
      expect(result).toBeNull();
    });

    it('should overwrite existing value', async () => {
      await adapter.set('key1', 'value1');
      await adapter.set('key1', 'value2');
      const result = await adapter.get('key1');
      expect(result).toBe('value2');
    });

    it('should handle special characters in keys', async () => {
      const specialKey = 'user:123:profile:settings';
      await adapter.set(specialKey, 'test-value');
      const result = await adapter.get(specialKey);
      expect(result).toBe('test-value');
    });

    it('should handle keys with spaces', async () => {
      const keyWithSpaces = 'my key with spaces';
      await adapter.set(keyWithSpaces, 'value');
      const result = await adapter.get(keyWithSpaces);
      expect(result).toBe('value');
    });

    it('should delete a key', async () => {
      await adapter.set('key1', 'value1');
      const deleted = await adapter.delete('key1');
      expect(deleted).toBe(true);
      const result = await adapter.get('key1');
      expect(result).toBeNull();
    });

    it('should return false when deleting non-existent key', async () => {
      const deleted = await adapter.delete('nonexistent');
      expect(deleted).toBe(false);
    });

    it('should check if key exists', async () => {
      await adapter.set('key1', 'value1');
      expect(await adapter.exists('key1')).toBe(true);
      expect(await adapter.exists('nonexistent')).toBe(false);
    });
  });

  describe('Conditional Operations', () => {
    it('should respect ifNotExists flag', async () => {
      await adapter.set('key1', 'value1');
      await adapter.set('key1', 'value2', { ifNotExists: true });
      const result = await adapter.get('key1');
      expect(result).toBe('value1'); // Original value preserved
    });

    it('should set when key does not exist with ifNotExists', async () => {
      await adapter.set('newkey', 'newvalue', { ifNotExists: true });
      const result = await adapter.get('newkey');
      expect(result).toBe('newvalue');
    });

    it('keeps one of the ifNotExists writes of a key made at the same time', async () => {
      for (let round = 0; round < 50; round++) {
        const read = await Promise.all(
          ['a', 'b', 'c', 'd', 'e', 'f'].map(async (value) => {
            await adapter.set(`claim-${round}`, value, { ifNotExists: true });
            return adapter.get(`claim-${round}`);
          }),
        );

        expect(new Set(read).size).toBe(1);
      }
    });

    it('keeps a plain write made at the same time as an ifNotExists one', async () => {
      for (let round = 0; round < 50; round++) {
        await Promise.all([
          adapter.set(`key-${round}`, 'if-free', { ifNotExists: true }),
          adapter.set(`key-${round}`, 'always'),
        ]);

        expect(await adapter.get(`key-${round}`)).toBe('always');
      }
    });

    it('should respect ifExists flag', async () => {
      await adapter.set('key1', 'value1');
      await adapter.set('key1', 'value2', { ifExists: true });
      const result = await adapter.get('key1');
      expect(result).toBe('value2');
    });

    it('should not set when key does not exist with ifExists', async () => {
      await adapter.set('nonexistent', 'value', { ifExists: true });
      const result = await adapter.get('nonexistent');
      expect(result).toBeNull();
    });
  });

  describe('TTL Operations', () => {
    it('should expire key after TTL', async () => {
      await adapter.set('ttl-key', 'value', { ttlSeconds: 1 });

      // Should exist immediately
      expect(await adapter.get('ttl-key')).toBe('value');

      // Wait for expiration
      await new Promise((resolve) => setTimeout(resolve, 1100));

      // Should be expired
      expect(await adapter.get('ttl-key')).toBeNull();
    });

    it('should update TTL with expire()', async () => {
      await adapter.set('key1', 'value1');
      const result = await adapter.expire('key1', 60);
      expect(result).toBe(true);

      const ttl = await adapter.ttl('key1');
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60);
    });

    it('should return -1 for key without TTL', async () => {
      await adapter.set('no-ttl', 'value');
      const ttl = await adapter.ttl('no-ttl');
      expect(ttl).toBe(-1);
    });

    it('should return null for TTL of non-existent key', async () => {
      const ttl = await adapter.ttl('nonexistent');
      expect(ttl).toBeNull();
    });

    it('should not expire non-existent key', async () => {
      const result = await adapter.expire('nonexistent', 60);
      expect(result).toBe(false);
    });
  });

  describe('Key Enumeration', () => {
    beforeEach(async () => {
      await adapter.set('user:1', 'alice');
      await adapter.set('user:2', 'bob');
      await adapter.set('admin:1', 'admin');
      await adapter.set('config', 'settings');
    });

    it('should list all keys', async () => {
      const keys = await adapter.keys();
      expect(keys.sort()).toEqual(['admin:1', 'config', 'user:1', 'user:2'].sort());
    });

    it('should list keys matching pattern', async () => {
      const keys = await adapter.keys('user:*');
      expect(keys.sort()).toEqual(['user:1', 'user:2'].sort());
    });

    it('should count all keys', async () => {
      const count = await adapter.count();
      expect(count).toBe(4);
    });

    it('should count keys matching pattern', async () => {
      const count = await adapter.count('user:*');
      expect(count).toBe(2);
    });

    it('should return empty array for no matches', async () => {
      const keys = await adapter.keys('nonexistent:*');
      expect(keys).toEqual([]);
    });
  });

  describe('Atomic Operations', () => {
    it('should increment a value', async () => {
      await adapter.set('counter', '5');
      const result = await adapter.incr('counter');
      expect(result).toBe(6);
    });

    it('should create key with value 1 when incrementing non-existent key', async () => {
      const result = await adapter.incr('new-counter');
      expect(result).toBe(1);
    });

    it('should decrement a value', async () => {
      await adapter.set('counter', '5');
      const result = await adapter.decr('counter');
      expect(result).toBe(4);
    });

    it('should increment by specific amount', async () => {
      await adapter.set('counter', '10');
      const result = await adapter.incrBy('counter', 5);
      expect(result).toBe(15);
    });

    it('should throw when incrementing non-integer value', async () => {
      await adapter.set('not-a-number', 'hello');
      await expect(adapter.incr('not-a-number')).rejects.toThrow('not an integer');
    });
  });

  describe('Batch Operations', () => {
    it('should get multiple values', async () => {
      await adapter.set('key1', 'value1');
      await adapter.set('key2', 'value2');

      const results = await adapter.mget(['key1', 'key2', 'nonexistent']);
      expect(results).toEqual(['value1', 'value2', null]);
    });

    it('should set multiple values', async () => {
      await adapter.mset([
        { key: 'key1', value: 'value1' },
        { key: 'key2', value: 'value2' },
      ]);

      expect(await adapter.get('key1')).toBe('value1');
      expect(await adapter.get('key2')).toBe('value2');
    });

    it('should delete multiple keys', async () => {
      await adapter.set('key1', 'value1');
      await adapter.set('key2', 'value2');
      await adapter.set('key3', 'value3');

      const deleted = await adapter.mdelete(['key1', 'key2', 'nonexistent']);
      expect(deleted).toBe(2);

      expect(await adapter.get('key1')).toBeNull();
      expect(await adapter.get('key2')).toBeNull();
      expect(await adapter.get('key3')).toBe('value3');
    });
  });

  describe('Pub/Sub', () => {
    it('should not support pub/sub', () => {
      expect(adapter.supportsPubSub()).toBe(false);
    });

    it('should throw on publish', async () => {
      await expect(adapter.publish('channel', 'message')).rejects.toThrow();
    });

    it('should throw on subscribe', async () => {
      await expect(adapter.subscribe('channel', () => {})).rejects.toThrow();
    });
  });

  describe('File Encoding', () => {
    it('should handle unicode characters in values', async () => {
      const unicodeValue = 'Hello 世界 🌍 مرحبا';
      await adapter.set('unicode', unicodeValue);
      const result = await adapter.get('unicode');
      expect(result).toBe(unicodeValue);
    });

    it('should handle JSON-like values', async () => {
      const jsonValue = JSON.stringify({ name: 'test', nested: { array: [1, 2, 3] } });
      await adapter.set('json', jsonValue);
      const result = await adapter.get('json');
      expect(result).toBe(jsonValue);
    });
  });

  describe('Custom Options', () => {
    it('should use custom file extension', async () => {
      const customAdapter = new FileSystemStorageAdapter({
        baseDir: testDir,
        extension: '.dat',
      });
      await customAdapter.connect();

      await customAdapter.set('test', 'value');
      const result = await customAdapter.get('test');
      expect(result).toBe('value');

      await customAdapter.disconnect();
    });
  });

  describe('File names', () => {
    it('names the file of a key without upper-case letters, and lists the key as it was written', async () => {
      const keys = ['report:Draft', 'report:draft', 'report:DRAFT.1', '100%Aa'];
      for (const key of keys) await adapter.set(key, `value of ${key}`);

      const names = await readdir(testDir);
      expect(names.join().replace(/%[0-9A-F]{2}/g, '')).not.toMatch(/[A-Z]/);
      expect((await adapter.keys()).sort()).toEqual([...keys].sort());
      expect(await adapter.mget(keys)).toEqual(keys.map((key) => `value of ${key}`));
    });

    it('finds the values an earlier version stored, whose file names kept upper-case letters', async () => {
      await adapter.disconnect();
      await writeFile(path.join(testDir, 'audit%3AKey%2E1.json'), JSON.stringify({ value: 'kept' }));
      await adapter.connect();

      expect(await adapter.get('audit:Key.1')).toBe('kept');
      expect(await adapter.keys()).toEqual(['audit:Key.1']);
    });

    it('finds them in a store without a file extension', async () => {
      await writeFile(path.join(testDir, 'audit%3AKey'), JSON.stringify({ value: 'kept' }));
      const plain = new FileSystemStorageAdapter({ baseDir: testDir, extension: '' });
      await plain.connect();

      expect(await plain.get('audit:Key')).toBe('kept');
      expect(await plain.keys()).toEqual(['audit:Key']);
    });

    it('does not connect while a value has a file it cannot rename, and names the file', async () => {
      await adapter.disconnect();
      const file = 'audit%3AKey.json';
      const taken = 'audit%3A%4Bey.json';
      await writeFile(path.join(testDir, file), JSON.stringify({ value: 'kept' }));
      await mkdir(path.join(testDir, taken));

      await expect(adapter.connect()).rejects.toThrow(StorageConnectionError);
      await expect(adapter.connect()).rejects.toThrow(`"${file}"`);
      expect((await readdir(testDir)).sort()).toEqual([taken, file].sort());

      await writeFile(path.join(testDir, file), JSON.stringify({ value: 'old', expiresAt: 1 }));
      await adapter.connect();
      expect(await adapter.keys()).toEqual([]);
    });

    // A process of the root user reads every file
    const itAsUser = process.getuid?.() === 0 || process.platform === 'win32' ? it.skip : it;

    itAsUser('does not connect while the file of a value cannot be read, and names the file', async () => {
      await adapter.disconnect();
      const file = path.join(testDir, 'audit%3AKey.json');
      await writeFile(file, JSON.stringify({ value: 'kept' }));
      await chmod(file, 0o000);

      const connecting = adapter.connect();
      await expect(connecting).rejects.toThrow(StorageConnectionError);
      await expect(connecting).rejects.toThrow('"audit%3AKey.json"');

      await chmod(file, 0o600);
      await adapter.connect();
      expect(await adapter.get('audit:Key')).toBe('kept');
    });

    itAsUser('does not connect while the files of the directory cannot be listed', async () => {
      await adapter.disconnect();
      await chmod(testDir, 0o300);

      await expect(adapter.connect()).rejects.toThrow(StorageConnectionError);

      await chmod(testDir, 0o700);
    });

    it.each([
      ['with capitals', 'Report'.repeat(30), 'Memo'.repeat(40)],
      ['of any other text', 'é'.repeat(100), 'è'.repeat(100)],
    ])(
      'stores a long key %s in a file named by its hash, and lists it as it was written',
      async (_name, key, other) => {
        await adapter.set(key, '1', { ttlSeconds: 600 });
        await adapter.incrBy(key, 2);
        await adapter.expire(key, 1200);
        await adapter.set(other, 'other');

        expect(await adapter.get(key)).toBe('3');
        expect(await adapter.ttl(key)).toBeGreaterThan(600);
        expect((await adapter.keys()).sort()).toEqual([key, other].sort());
        expect(await adapter.keys(`${key.slice(0, 2)}*`)).toEqual([key]);
        expect((await readdir(testDir)).every((file) => file.length <= 230)).toBe(true);
        expect(await readdir(testDir)).toContainEqual(expect.stringMatching(/^sha256\.[0-9a-f]{64}\.json$/));
        expect(await adapter.delete(key)).toBe(true);
        expect(await adapter.keys()).toEqual([other]);
      },
    );

    it('counts the bytes of the extension of its files, not the letters', async () => {
      const accented = new FileSystemStorageAdapter({ baseDir: testDir, extension: '.éé' });
      await accented.connect();
      const key = 'A'.repeat(77);

      await accented.set(key, 'kept');

      expect(await accented.get(key)).toBe('kept');
      expect(await accented.keys()).toEqual([key]);
      await accented.disconnect();
    });

    it.each([
      ['with capitals', 'Report'.repeat(30)],
      ['without capitals', 'r'.repeat(240)],
    ])('finds the value of a long key %s that an earlier version stored', async (_name, key) => {
      await adapter.disconnect();
      await writeFile(path.join(testDir, `${key}.json`), JSON.stringify({ value: 'kept' }));
      await adapter.connect();

      expect(await adapter.get(key)).toBe('kept');
      expect(await adapter.keys()).toEqual([key]);
      expect((await readdir(testDir)).filter((file) => !file.startsWith('sha256.'))).toEqual([]);

      await adapter.set(key, 'new');
      expect(await adapter.keys()).toEqual([key]);
      await adapter.delete(key);
      expect(await readdir(testDir)).toEqual([]);
    });

    it.each([
      ['write', 'new'],
      ['delete', null],
    ])('leaves a long key alone that a store connected at the same time %ss at once', async (change, expected) => {
      const key = 'Report'.repeat(30);
      for (let round = 0; round < 25; round++) {
        const baseDir = path.join(testDir, String(round));
        await mkdir(baseDir);
        await writeFile(path.join(baseDir, `${key}.json`), JSON.stringify({ value: 'old' }));
        const [first, second] = [0, 1].map(() => new FileSystemStorageAdapter({ baseDir }));
        await Promise.all([
          first.connect(),
          second.connect().then(async () => {
            if (change === 'write') await second.set(key, 'new');
            else await second.delete(key);
          }),
        ]);

        expect(await first.get(key)).toBe(expected);
        expect(await first.keys()).toEqual(expected === null ? [] : [key]);
      }
    });

    it('finds a long key that an earlier version stored in files with a long extension', async () => {
      const long = new FileSystemStorageAdapter({ baseDir: testDir, extension: `.${'x'.repeat(159)}` });
      const key = 'A'.repeat(60);
      await writeFile(path.join(testDir, `${key}.${'x'.repeat(159)}`), JSON.stringify({ value: 'kept' }));
      await long.connect();

      expect(await long.get(key)).toBe('kept');
      expect(await long.keys()).toEqual([key]);
      await long.delete(key);
      expect(await readdir(testDir)).toEqual([]);
    });

    it('leaves a file named by a hash as it is when its name is as long as one of an earlier version', async () => {
      const extension = `.${'é'.repeat(82)}`;
      const key = 'a'.repeat(100);
      const file = `sha256.${sha256Hex(key)}${extension}`;
      await writeFile(path.join(testDir, file), JSON.stringify({ value: 'kept', key }));
      const accented = new FileSystemStorageAdapter({ baseDir: testDir, extension });
      await accented.connect();

      expect(await accented.get(key)).toBe('kept');
      expect(await accented.keys()).toEqual([key]);
    });

    it('finds and lists a long key when the store that renamed its file ended there', async () => {
      await adapter.disconnect();
      const key = 'Report'.repeat(30);
      await writeFile(path.join(testDir, `${key}.json`), JSON.stringify({ value: 'kept' }));
      const ended = new FileSystemStorageAdapter({ baseDir: testDir });
      jest.spyOn(ended as never, 'writeEntry').mockRejectedValue(new Error('ended') as never);
      await ended.connect();
      await adapter.connect();

      expect(await adapter.get(key)).toBe('kept');
      expect(await adapter.keys()).toEqual([key]);
    });

    it.each([
      ['wrote', 'new'],
      ['deleted', null],
    ])('leaves a long key alone that another store %s while it connected', async (change, expected) => {
      await adapter.disconnect();
      const key = 'Report'.repeat(30);
      await writeFile(path.join(testDir, `${key}.json`), JSON.stringify({ value: 'old' }));
      const late = new FileSystemStorageAdapter({ baseDir: testDir });
      const read = late['readEarlierEntry'].bind(late);
      jest.spyOn(late as never, 'readEarlierEntry').mockImplementation((async (file: string) => {
        const entry = await read(file);
        await adapter.connect();
        if (change === 'wrote') await adapter.set(key, 'new');
        else await adapter.delete(key);
        return entry;
      }) as never);

      await late.connect();

      expect(await late.get(key)).toBe(expected);
      expect(await late.keys()).toEqual(expected === null ? [] : [key]);
    });

    it('leaves files alone that hold no stored value', async () => {
      await adapter.disconnect();
      const files = ['README.json', 'Notes.txt', '100%.json', 'Bad%.json', 'Old.json', 'sha256.notes.json'];
      await writeFile(path.join(testDir, 'README.json'), '{"name":"notes"}');
      await writeFile(path.join(testDir, 'Notes.txt'), 'notes');
      await writeFile(path.join(testDir, '100%.json'), '{}');
      await writeFile(path.join(testDir, 'Bad%.json'), '{"value":"text"}');
      await mkdir(path.join(testDir, 'Old.json'));
      await writeFile(path.join(testDir, 'sha256.notes.json'), '{"value":"text"}');
      await adapter.connect();

      expect((await readdir(testDir)).sort()).toEqual([...files].sort());
    });
  });
});
