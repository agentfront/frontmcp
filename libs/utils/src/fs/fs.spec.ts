import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  access,
  appendFile,
  chmod,
  copyFile,
  cp,
  ensureDir,
  ensureDirSync,
  ensureOwnerOnlyDirSync,
  ensureOwnerOnlyFileSync,
  fileExists,
  fileExistsSync,
  findReplaceableDirectorySync,
  getSpawnFn,
  isDirEmpty,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readFileBuffer,
  readFileSync,
  readJSON,
  rename,
  rm,
  runCmd,
  stat,
  symlink,
  unlink,
  watchFile,
  writeFile,
  writeFileAtomic,
  writeJSON,
  type TrustedOwnersSync,
} from './fs';

describe('FS Utils', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'utils-test-'));
  });

  afterEach(async () => {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  describe('fileExists', () => {
    it('should return true for existing file', async () => {
      const filePath = path.join(tempDir, 'test.txt');
      await fs.promises.writeFile(filePath, 'content');

      expect(await fileExists(filePath)).toBe(true);
    });

    it('should return false for non-existing file', async () => {
      const filePath = path.join(tempDir, 'nonexistent.txt');

      expect(await fileExists(filePath)).toBe(false);
    });

    it('should return true for existing directory', async () => {
      expect(await fileExists(tempDir)).toBe(true);
    });
  });

  describe('fileExistsSync', () => {
    it('reports existing files and directories', async () => {
      const filePath = path.join(tempDir, 'sync-exists.txt');
      await fs.promises.writeFile(filePath, 'content');

      expect(fileExistsSync(filePath)).toBe(true);
      expect(fileExistsSync(tempDir)).toBe(true);
    });

    it('returns false for a missing path', () => {
      expect(fileExistsSync(path.join(tempDir, 'missing.txt'))).toBe(false);
    });
  });

  describe('readFileSync', () => {
    it('should read file contents as string', () => {
      const testContent = 'hello world';
      const filePath = path.join(tempDir, 'sync-test.txt');
      fs.writeFileSync(filePath, testContent);

      const content = readFileSync(filePath);
      expect(content).toBe(testContent);
    });

    it('should throw ENOENT for non-existing file', () => {
      expect(() => readFileSync(path.join(tempDir, 'nonexistent.txt'))).toThrow(/ENOENT/);
    });

    it('should support custom encoding', () => {
      const filePath = path.join(tempDir, 'encoding-test.txt');
      fs.writeFileSync(filePath, 'test content');

      const content = readFileSync(filePath, 'utf8');
      expect(content).toBe('test content');
    });
  });

  describe('readJSON', () => {
    it('should read and parse JSON file', async () => {
      const filePath = path.join(tempDir, 'data.json');
      await fs.promises.writeFile(filePath, '{"key": "value", "num": 42}');

      const result = await readJSON<{ key: string; num: number }>(filePath);

      expect(result).toEqual({ key: 'value', num: 42 });
    });

    it('should return null for non-existing file', async () => {
      const filePath = path.join(tempDir, 'nonexistent.json');

      expect(await readJSON(filePath)).toBeNull();
    });

    it('should return null for invalid JSON', async () => {
      const filePath = path.join(tempDir, 'invalid.json');
      await fs.promises.writeFile(filePath, 'not valid json');

      expect(await readJSON(filePath)).toBeNull();
    });
  });

  describe('writeJSON', () => {
    it('should write JSON with pretty formatting', async () => {
      const filePath = path.join(tempDir, 'output.json');
      const data = { key: 'value', nested: { a: 1 } };

      await writeJSON(filePath, data);

      const content = await fs.promises.readFile(filePath, 'utf8');
      expect(content).toBe(JSON.stringify(data, null, 2) + '\n');
    });

    it('should overwrite existing file', async () => {
      const filePath = path.join(tempDir, 'output.json');
      await fs.promises.writeFile(filePath, '{"old": true}');

      await writeJSON(filePath, { new: true });

      const result = await readJSON(filePath);
      expect(result).toEqual({ new: true });
    });
  });

  describe('ensureDir', () => {
    it('should create directory if not exists', async () => {
      const dirPath = path.join(tempDir, 'new', 'nested', 'dir');

      await ensureDir(dirPath);

      expect(await fileExists(dirPath)).toBe(true);
    });

    it('should not throw if directory exists', async () => {
      await expect(ensureDir(tempDir)).resolves.toBeUndefined();
    });
  });

  describe('ensureDirSync', () => {
    it('should create nested directories synchronously', () => {
      const dirPath = path.join(tempDir, 'sync', 'nested', 'dir');

      ensureDirSync(dirPath);

      expect(fs.existsSync(dirPath)).toBe(true);
    });

    it('should not throw if directory already exists', () => {
      expect(() => ensureDirSync(tempDir)).not.toThrow();
    });

    const onPosix = process.platform === 'win32' ? it.skip : it;

    onPosix('gives every directory it creates the mode asked for, and leaves an existing one as it is', () => {
      const previousUmask = process.umask(0o022);
      try {
        fs.chmodSync(tempDir, 0o755);
        ensureDirSync(path.join(tempDir, 'a', 'b'), { mode: 0o700 });

        expect(fs.statSync(path.join(tempDir, 'a')).mode & 0o777).toBe(0o700);
        expect(fs.statSync(path.join(tempDir, 'a', 'b')).mode & 0o777).toBe(0o700);
        expect(fs.statSync(tempDir).mode & 0o777).toBe(0o755);
      } finally {
        process.umask(previousUmask);
      }
    });
  });

  describe('ensureOwnerOnlyFileSync', () => {
    const onPosix = process.platform === 'win32' ? it.skip : it;

    onPosix('creates a missing file readable and writable by its owner only', () => {
      const previousUmask = process.umask(0o022);
      try {
        const file = path.join(tempDir, 'store.sqlite');
        ensureOwnerOnlyFileSync(file);

        expect(fs.readFileSync(file, 'utf8')).toBe('');
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      } finally {
        process.umask(previousUmask);
      }
    });

    onPosix('takes the access of the group and others from an existing file, and keeps its content', () => {
      const file = path.join(tempDir, 'store.sqlite');
      fs.writeFileSync(file, 'content');
      fs.chmodSync(file, 0o644);

      ensureOwnerOnlyFileSync(file);

      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(file, 'utf8')).toBe('content');
    });

    onPosix('leaves the file a symbolic link points to as it is', () => {
      const target = path.join(tempDir, 'target');
      const link = path.join(tempDir, 'link');
      fs.writeFileSync(target, '');
      fs.chmodSync(target, 0o644);
      fs.symlinkSync(target, link);

      ensureOwnerOnlyFileSync(link);

      expect(fs.statSync(target).mode & 0o777).toBe(0o644);
    });
  });

  describe('ensureOwnerOnlyDirSync', () => {
    const onPosix = process.platform === 'win32' ? it.skip : it;
    const modeOf = (p: string) => fs.statSync(p).mode & 0o777;

    onPosix('creates a missing directory for its owner only, and those above it with the default mode', () => {
      const previousUmask = process.umask(0o022);
      try {
        const home = path.join(tempDir, 'home');
        ensureOwnerOnlyDirSync(path.join(home, 'logs'));

        expect([modeOf(home), modeOf(path.join(home, 'logs'))]).toEqual([0o755, 0o700]);
      } finally {
        process.umask(previousUmask);
      }
    });

    onPosix('takes the access of the group and others from an existing directory, and keeps what is in it', () => {
      const logs = path.join(tempDir, 'logs');
      fs.mkdirSync(logs);
      fs.chmodSync(logs, 0o755);
      fs.writeFileSync(path.join(logs, 'desk.log'), 'line');

      ensureOwnerOnlyDirSync(logs);

      expect(modeOf(logs)).toBe(0o700);
      expect(fs.readFileSync(path.join(logs, 'desk.log'), 'utf8')).toBe('line');
    });

    onPosix('leaves the directory a symbolic link points to as it is', () => {
      const target = path.join(tempDir, 'target');
      fs.mkdirSync(target);
      fs.chmodSync(target, 0o755);
      fs.symlinkSync(target, path.join(tempDir, 'logs'));

      ensureOwnerOnlyDirSync(path.join(tempDir, 'logs'));

      expect(modeOf(target)).toBe(0o755);
    });
  });

  describe('findReplaceableDirectorySync', () => {
    const onPosix = process.platform === 'win32' ? it.skip : it;

    onPosix('finds a directory on the way up that others can write to without the sticky bit', () => {
      const shared = path.join(tempDir, 'shared');
      fs.mkdirSync(path.join(shared, 'app'), { recursive: true });
      fs.chmodSync(shared, 0o777);

      expect(findReplaceableDirectorySync(path.join(shared, 'app'))).toMatchObject({ directory: shared });
    });

    onPosix('walks the folders above a relative path too', () => {
      const shared = path.join(tempDir, 'shared');
      fs.mkdirSync(path.join(shared, 'app'), { recursive: true });
      fs.chmodSync(shared, 0o777);
      const cwd = process.cwd();
      process.chdir(path.join(shared, 'app'));
      try {
        expect(findReplaceableDirectorySync('.')?.directory).toBe(fs.realpathSync(shared));
      } finally {
        process.chdir(cwd);
      }
    });

    onPosix('accepts a directory others can write to with the sticky bit', () => {
      const shared = path.join(tempDir, 'shared');
      fs.mkdirSync(path.join(shared, 'app'), { recursive: true });
      fs.chmodSync(shared, 0o1777);

      expect(findReplaceableDirectorySync(path.join(shared, 'app'))?.directory).not.toBe(shared);
    });

    onPosix('accepts the write access of a trusted group, and a trusted user, but not the access of others', () => {
      const shared = path.join(tempDir, 'shared');
      fs.mkdirSync(shared);
      fs.chmodSync(shared, 0o775);
      const { uid, gid } = fs.statSync(shared);
      const found = (trusted: TrustedOwnersSync) => findReplaceableDirectorySync(shared, trusted)?.directory;

      expect(found({})).toBe(shared);
      expect(found({ isTrustedGroup: (other) => other === gid })).not.toBe(shared);
      expect(found({ isTrustedGroup: (_gid, directory) => directory !== shared })).toBe(shared);
      fs.chmodSync(shared, 0o777);
      expect(found({ isTrustedGroup: () => true })).toBe(shared);

      fs.chmodSync(shared, 0o755);
      const getuid = jest.spyOn(process, 'getuid').mockReturnValue(uid + 1);
      try {
        expect(findReplaceableDirectorySync(shared)).toMatchObject({ directory: shared, ownerUid: uid });
        expect(found({ isTrustedUser: (other) => other === uid })).not.toBe(shared);
      } finally {
        getuid.mockRestore();
      }
    });
  });

  describe('isDirEmpty', () => {
    it('should return true for empty directory', async () => {
      expect(await isDirEmpty(tempDir)).toBe(true);
    });

    it('should return false for non-empty directory', async () => {
      await fs.promises.writeFile(path.join(tempDir, 'file.txt'), 'content');

      expect(await isDirEmpty(tempDir)).toBe(false);
    });

    it('should return true for non-existing directory', async () => {
      const nonExistent = path.join(tempDir, 'nonexistent');

      expect(await isDirEmpty(nonExistent)).toBe(true);
    });
  });

  describe('runCmd', () => {
    it('should resolve for successful command', async () => {
      await expect(runCmd('echo', ['hello'])).resolves.toBeUndefined();
    });

    it('should reject for failed command', async () => {
      await expect(runCmd('false', [])).rejects.toThrow('exited with code');
    });

    it('should reject for non-existing command', async () => {
      await expect(runCmd('nonexistent-command-xyz', [])).rejects.toThrow();
    });

    it('accepts windowsVerbatimArguments (a no-op off Windows)', async () => {
      await expect(
        runCmd('node', ['-e', 'process.exit(0)'], { cwd: tempDir, windowsVerbatimArguments: true }),
      ).resolves.toBeUndefined();
    });

    it('should use cwd option', async () => {
      // Use node instead of pwd for cross-platform compatibility
      await expect(runCmd('node', ['-e', 'console.log(process.cwd())'], { cwd: tempDir })).resolves.toBeUndefined();
    });

    describe('with an abort signal', () => {
      /** Resolves once `file` exists: the child writes it when its signal handlers are in place. */
      async function waitForFile(file: string): Promise<void> {
        for (let i = 0; i < 200 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 25));
        if (!fs.existsSync(file)) throw new Error(`${file} was not written`);
      }

      it('sends the child the signal named by the abort reason, and settles only once the child has exited', async () => {
        const ready = path.join(tempDir, 'ready');
        const log = path.join(tempDir, 'log');
        const script = [
          "const fs = require('fs');",
          'const [ready, log] = process.argv.slice(1);',
          "process.on('SIGINT', () => { fs.appendFileSync(log, 'SIGINT;');",
          "  setTimeout(() => { fs.appendFileSync(log, 'exited'); process.exit(0); }, 200); });",
          "fs.writeFileSync(ready, '');",
          'setInterval(() => undefined, 1000);',
        ].join('\n');
        const controller = new AbortController();
        const run = runCmd('node', ['-e', script, ready, log], { signal: controller.signal });
        await waitForFile(ready);

        controller.abort('SIGINT');

        await expect(run).rejects.toMatchObject({ name: 'AbortError', message: 'node was stopped', cause: 'SIGINT' });
        expect(fs.readFileSync(log, 'utf8')).toBe('SIGINT;exited');
      });

      it('sends SIGKILL to a child still running killTimeoutMs after the signal', async () => {
        const ready = path.join(tempDir, 'ready');
        const script = [
          "process.on('SIGTERM', () => undefined);",
          "require('fs').writeFileSync(process.argv[1], '');",
          'setInterval(() => undefined, 1000);',
        ].join('\n');
        const controller = new AbortController();
        const started = Date.now();
        const run = runCmd('node', ['-e', script, ready], { signal: controller.signal, killTimeoutMs: 200 });
        await waitForFile(ready);

        controller.abort(new Error('cancelled'));

        await expect(run).rejects.toMatchObject({ name: 'AbortError' });
        expect(Date.now() - started).toBeLessThan(4_000);
      });

      it('does not start the command when the signal has already aborted', async () => {
        const marker = path.join(tempDir, 'started');
        const controller = new AbortController();
        controller.abort();

        await expect(
          runCmd('node', ['-e', "require('fs').writeFileSync(process.argv[1], '')", marker], {
            signal: controller.signal,
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        await new Promise((r) => setTimeout(r, 200));
        expect(fs.existsSync(marker)).toBe(false);
      });

      it('resolves as before when the signal never aborts', async () => {
        const controller = new AbortController();
        await expect(runCmd('node', ['-e', 'process.exit(0)'], { signal: controller.signal })).resolves.toBeUndefined();
      });
    });
  });

  describe('readFile', () => {
    it('should read file contents as string with default utf8 encoding', async () => {
      const filePath = path.join(tempDir, 'read-test.txt');
      await fs.promises.writeFile(filePath, 'hello world');

      const content = await readFile(filePath);
      expect(content).toBe('hello world');
    });

    it('should read file with custom encoding', async () => {
      const filePath = path.join(tempDir, 'encoding-test.txt');
      await fs.promises.writeFile(filePath, 'test content', 'utf8');

      const content = await readFile(filePath, 'utf8');
      expect(content).toBe('test content');
    });

    it('should throw for non-existing file', async () => {
      const filePath = path.join(tempDir, 'nonexistent.txt');
      await expect(readFile(filePath)).rejects.toThrow(/ENOENT/);
    });
  });

  describe('readFileBuffer', () => {
    it('should read file as Buffer', async () => {
      const filePath = path.join(tempDir, 'buffer-test.bin');
      const binaryData = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]);
      await fs.promises.writeFile(filePath, binaryData);

      const buffer = await readFileBuffer(filePath);
      expect(buffer).toBeInstanceOf(Buffer);
      expect(buffer).toEqual(binaryData);
    });

    it('should throw for non-existing file', async () => {
      const filePath = path.join(tempDir, 'nonexistent.bin');
      await expect(readFileBuffer(filePath)).rejects.toThrow(/ENOENT/);
    });
  });

  describe('appendFile', () => {
    it('should create the file and append to it', async () => {
      const filePath = path.join(tempDir, 'append-test.txt');

      await appendFile(filePath, 'one\n');
      await appendFile(filePath, 'two\n');

      expect(await fs.promises.readFile(filePath, 'utf8')).toBe('one\ntwo\n');
    });

    it('should create the file with the given mode', async () => {
      const filePath = path.join(tempDir, 'append-mode.txt');

      await appendFile(filePath, 'one\n', { mode: 0o600 });

      expect((await fs.promises.stat(filePath)).mode & 0o777).toBe(0o600);
    });
  });

  describe('writeFile', () => {
    it('should write content to file', async () => {
      const filePath = path.join(tempDir, 'write-test.txt');

      await writeFile(filePath, 'test content');

      const content = await fs.promises.readFile(filePath, 'utf8');
      expect(content).toBe('test content');
    });

    it('should write file with mode option', async () => {
      const filePath = path.join(tempDir, 'mode-test.txt');

      await writeFile(filePath, 'secret content', { mode: 0o600 });

      const stats = await fs.promises.stat(filePath);
      // Check write permission for owner (mode & 0o200)
      expect(stats.mode & 0o600).toBeTruthy();
    });

    it('should overwrite existing file', async () => {
      const filePath = path.join(tempDir, 'overwrite-test.txt');
      await fs.promises.writeFile(filePath, 'original');

      await writeFile(filePath, 'updated');

      const content = await fs.promises.readFile(filePath, 'utf8');
      expect(content).toBe('updated');
    });

    it('appends with the append flag, creating the file with the mode only when it is missing', async () => {
      const filePath = path.join(tempDir, 'append-test.txt');

      await writeFile(filePath, 'first', { flag: 'a', mode: 0o600 });
      await writeFile(filePath, '', { flag: 'a', mode: 0o644 });

      expect(await fs.promises.readFile(filePath, 'utf8')).toBe('first');
      if (process.platform !== 'win32') expect((await fs.promises.stat(filePath)).mode & 0o777).toBe(0o600);
    });
  });

  describe('writeFileAtomic', () => {
    it('writes the file and leaves nothing else in its directory', async () => {
      const filePath = path.join(tempDir, 'bundle.mjs');

      await writeFileAtomic(filePath, 'export default 1;');

      expect(await fs.promises.readFile(filePath, 'utf8')).toBe('export default 1;');
      expect(await fs.promises.readdir(tempDir)).toEqual(['bundle.mjs']);
    });

    it('replaces an existing file with a new one, so a reader that opened the old one keeps reading it whole', async () => {
      const filePath = path.join(tempDir, 'bundle.mjs');
      await fs.promises.writeFile(filePath, 'old content');
      const openedBefore = await fs.promises.open(filePath, 'r');

      try {
        await writeFileAtomic(filePath, 'new content');

        expect(await openedBefore.readFile('utf8')).toBe('old content');
        expect(await fs.promises.readFile(filePath, 'utf8')).toBe('new content');
      } finally {
        await openedBefore.close();
      }
    });

    it('gives the file the requested mode', async () => {
      const filePath = path.join(tempDir, 'secret.json');

      await writeFileAtomic(filePath, '{}', { mode: 0o600 });

      if (process.platform !== 'win32') expect((await fs.promises.stat(filePath)).mode & 0o777).toBe(0o600);
    });

    it('keeps every parallel write whole', async () => {
      const filePath = path.join(tempDir, 'bundle.mjs');
      const contents = Array.from({ length: 20 }, (_, index) => `${index}`.repeat(50_000));

      await Promise.all(contents.map((content) => writeFileAtomic(filePath, content)));

      expect(contents).toContain(await fs.promises.readFile(filePath, 'utf8'));
      expect(await fs.promises.readdir(tempDir)).toEqual(['bundle.mjs']);
    });

    it('removes its temporary file and throws when the rename fails', async () => {
      const directoryInTheWay = path.join(tempDir, 'taken');
      await fs.promises.mkdir(directoryInTheWay);
      await fs.promises.writeFile(path.join(directoryInTheWay, 'child'), 'x');

      await expect(writeFileAtomic(directoryInTheWay, 'content')).rejects.toThrow();

      expect(await fs.promises.readdir(tempDir)).toEqual(['taken']);
    });
  });

  describe('mkdir', () => {
    it('should create directory', async () => {
      const dirPath = path.join(tempDir, 'new-dir');

      await mkdir(dirPath);

      expect(await fileExists(dirPath)).toBe(true);
    });

    it('should create nested directories with recursive option', async () => {
      const dirPath = path.join(tempDir, 'a', 'b', 'c');

      await mkdir(dirPath, { recursive: true });

      expect(await fileExists(dirPath)).toBe(true);
    });

    it('should create directory with mode option', async () => {
      const dirPath = path.join(tempDir, 'mode-dir');

      await mkdir(dirPath, { mode: 0o755 });

      const stats = await fs.promises.stat(dirPath);
      expect(stats.isDirectory()).toBe(true);
    });

    it('should throw for existing directory without recursive', async () => {
      const dirPath = tempDir;

      // This may vary by OS, some just silently succeed
      // The test is more about calling the function with options
      await expect(mkdir(dirPath)).rejects.toThrow();
    });
  });

  describe('rename', () => {
    it('should rename file', async () => {
      const oldPath = path.join(tempDir, 'old-name.txt');
      const newPath = path.join(tempDir, 'new-name.txt');
      await fs.promises.writeFile(oldPath, 'content');

      await rename(oldPath, newPath);

      expect(await fileExists(oldPath)).toBe(false);
      expect(await fileExists(newPath)).toBe(true);
    });

    it('should move file to different directory', async () => {
      const subDir = path.join(tempDir, 'subdir');
      await fs.promises.mkdir(subDir);
      const oldPath = path.join(tempDir, 'file.txt');
      const newPath = path.join(subDir, 'file.txt');
      await fs.promises.writeFile(oldPath, 'content');

      await rename(oldPath, newPath);

      expect(await fileExists(newPath)).toBe(true);
    });
  });

  describe('unlink', () => {
    it('should delete file', async () => {
      const filePath = path.join(tempDir, 'to-delete.txt');
      await fs.promises.writeFile(filePath, 'content');

      await unlink(filePath);

      expect(await fileExists(filePath)).toBe(false);
    });

    it('should throw for non-existing file', async () => {
      const filePath = path.join(tempDir, 'nonexistent.txt');
      await expect(unlink(filePath)).rejects.toThrow(/ENOENT/);
    });
  });

  describe('stat', () => {
    it('should return stats for file', async () => {
      const filePath = path.join(tempDir, 'stat-file.txt');
      await fs.promises.writeFile(filePath, 'content');

      const stats = await stat(filePath);

      expect(stats.isFile()).toBe(true);
      expect(stats.isDirectory()).toBe(false);
    });

    it('should return stats for directory', async () => {
      const stats = await stat(tempDir);

      expect(stats.isDirectory()).toBe(true);
      expect(stats.isFile()).toBe(false);
    });

    it('should throw for non-existing path', async () => {
      await expect(stat(path.join(tempDir, 'nonexistent'))).rejects.toThrow(/ENOENT/);
    });
  });

  describe('lstat', () => {
    const symlinkIt = process.platform === 'win32' ? it.skip : it;

    symlinkIt('describes a symlink itself, not its target, where creating one needs no elevated rights', async () => {
      const target = path.join(tempDir, 'target.txt');
      const link = path.join(tempDir, 'link.txt');
      await fs.promises.writeFile(target, 'content');
      await fs.promises.symlink(target, link);

      const stats = await lstat(link);

      expect(stats.isSymbolicLink()).toBe(true);
    });

    it('should throw for non-existing path', async () => {
      await expect(lstat(path.join(tempDir, 'nonexistent'))).rejects.toThrow(/ENOENT/);
    });
  });

  describe('chmod', () => {
    const posixIt = process.platform === 'win32' ? it.skip : it;

    it('resolves for an existing file', async () => {
      const filePath = path.join(tempDir, 'chmod-any.txt');
      await fs.promises.writeFile(filePath, 'content');

      await expect(chmod(filePath, 0o600)).resolves.toBeUndefined();
    });

    posixIt('sets the permission bits, which Windows cannot set apart for owner, group and others', async () => {
      const filePath = path.join(tempDir, 'chmod.txt');
      await fs.promises.writeFile(filePath, 'content');

      await chmod(filePath, 0o600);

      expect((await fs.promises.stat(filePath)).mode & 0o777).toBe(0o600);
    });

    it('should throw for non-existing path', async () => {
      await expect(chmod(path.join(tempDir, 'nonexistent'), 0o600)).rejects.toThrow(/ENOENT/);
    });
  });

  describe('copyFile', () => {
    it('should copy file', async () => {
      const srcPath = path.join(tempDir, 'src.txt');
      const destPath = path.join(tempDir, 'dest.txt');
      await fs.promises.writeFile(srcPath, 'content to copy');

      await copyFile(srcPath, destPath);

      const content = await fs.promises.readFile(destPath, 'utf8');
      expect(content).toBe('content to copy');
    });

    it('should overwrite existing destination', async () => {
      const srcPath = path.join(tempDir, 'src.txt');
      const destPath = path.join(tempDir, 'dest.txt');
      await fs.promises.writeFile(srcPath, 'new content');
      await fs.promises.writeFile(destPath, 'old content');

      await copyFile(srcPath, destPath);

      const content = await fs.promises.readFile(destPath, 'utf8');
      expect(content).toBe('new content');
    });
  });

  describe('cp', () => {
    it('should copy file', async () => {
      const srcPath = path.join(tempDir, 'cp-src.txt');
      const destPath = path.join(tempDir, 'cp-dest.txt');
      await fs.promises.writeFile(srcPath, 'cp content');

      await cp(srcPath, destPath);

      const content = await fs.promises.readFile(destPath, 'utf8');
      expect(content).toBe('cp content');
    });

    it('should copy directory recursively', async () => {
      const srcDir = path.join(tempDir, 'cp-src-dir');
      const destDir = path.join(tempDir, 'cp-dest-dir');
      await fs.promises.mkdir(srcDir);
      await fs.promises.writeFile(path.join(srcDir, 'file1.txt'), 'content1');
      await fs.promises.mkdir(path.join(srcDir, 'subdir'));
      await fs.promises.writeFile(path.join(srcDir, 'subdir', 'file2.txt'), 'content2');

      await cp(srcDir, destDir, { recursive: true });

      expect(await fileExists(path.join(destDir, 'file1.txt'))).toBe(true);
      expect(await fileExists(path.join(destDir, 'subdir', 'file2.txt'))).toBe(true);
    });

    it('copies symlinks as links by default and as the files they point to with dereference', async () => {
      const srcDir = path.join(tempDir, 'cp-link-src');
      await fs.promises.mkdir(srcDir);
      await fs.promises.writeFile(path.join(tempDir, 'cp-link-target.txt'), 'target content');
      await fs.promises.symlink(path.join(tempDir, 'cp-link-target.txt'), path.join(srcDir, 'link.txt'));

      await cp(srcDir, path.join(tempDir, 'cp-link-kept'), { recursive: true });
      await cp(srcDir, path.join(tempDir, 'cp-link-resolved'), { recursive: true, dereference: true });

      expect((await fs.promises.lstat(path.join(tempDir, 'cp-link-kept', 'link.txt'))).isSymbolicLink()).toBe(true);
      const resolved = path.join(tempDir, 'cp-link-resolved', 'link.txt');
      expect((await fs.promises.lstat(resolved)).isFile()).toBe(true);
      expect(await fs.promises.readFile(resolved, 'utf8')).toBe('target content');
    });

    it('leaves out the paths filter rejects, with the contents of a rejected folder', async () => {
      const srcDir = path.join(tempDir, 'cp-filter-src');
      await fs.promises.mkdir(path.join(srcDir, '.git'), { recursive: true });
      await fs.promises.writeFile(path.join(srcDir, '.git', 'config'), '[core]');
      await fs.promises.writeFile(path.join(srcDir, 'kept.txt'), 'kept');

      const destDir = path.join(tempDir, 'cp-filter-dest');
      await cp(srcDir, destDir, { recursive: true, filter: (source) => path.basename(source) !== '.git' });

      expect(await fileExists(path.join(destDir, 'kept.txt'))).toBe(true);
      expect(await fileExists(path.join(destDir, '.git'))).toBe(false);
    });
  });

  describe('readdir', () => {
    it('should list directory contents', async () => {
      await fs.promises.writeFile(path.join(tempDir, 'file1.txt'), 'content');
      await fs.promises.writeFile(path.join(tempDir, 'file2.txt'), 'content');
      await fs.promises.mkdir(path.join(tempDir, 'subdir'));

      const contents = await readdir(tempDir);

      expect(contents).toContain('file1.txt');
      expect(contents).toContain('file2.txt');
      expect(contents).toContain('subdir');
    });

    it('should return empty array for empty directory', async () => {
      const emptyDir = path.join(tempDir, 'empty');
      await fs.promises.mkdir(emptyDir);

      const contents = await readdir(emptyDir);

      expect(contents).toEqual([]);
    });
  });

  describe('rm', () => {
    it('should remove file', async () => {
      const filePath = path.join(tempDir, 'rm-file.txt');
      await fs.promises.writeFile(filePath, 'content');

      await rm(filePath);

      expect(await fileExists(filePath)).toBe(false);
    });

    it('should remove directory recursively', async () => {
      const dirPath = path.join(tempDir, 'rm-dir');
      await fs.promises.mkdir(dirPath);
      await fs.promises.writeFile(path.join(dirPath, 'file.txt'), 'content');

      await rm(dirPath, { recursive: true });

      expect(await fileExists(dirPath)).toBe(false);
    });

    it('should handle force option for non-existing path', async () => {
      const nonexistent = path.join(tempDir, 'nonexistent');

      await expect(rm(nonexistent, { force: true })).resolves.toBeUndefined();
    });
  });

  describe('mkdtemp', () => {
    it('should create temp directory with prefix', async () => {
      const prefix = path.join(tempDir, 'prefix-');

      const createdDir = await mkdtemp(prefix);

      expect(createdDir.startsWith(prefix)).toBe(true);
      expect(await fileExists(createdDir)).toBe(true);

      // Clean up
      await fs.promises.rm(createdDir, { recursive: true });
    });

    it('should create unique directories', async () => {
      const prefix = path.join(tempDir, 'unique-');

      const dir1 = await mkdtemp(prefix);
      const dir2 = await mkdtemp(prefix);

      expect(dir1).not.toBe(dir2);

      // Clean up
      await fs.promises.rm(dir1, { recursive: true });
      await fs.promises.rm(dir2, { recursive: true });
    });
  });

  describe('access', () => {
    it('should resolve for accessible file', async () => {
      const filePath = path.join(tempDir, 'accessible.txt');
      await fs.promises.writeFile(filePath, 'content');

      await expect(access(filePath)).resolves.toBeUndefined();
    });

    it('should resolve for accessible directory', async () => {
      await expect(access(tempDir)).resolves.toBeUndefined();
    });

    it('should throw for non-existing path', async () => {
      const nonexistent = path.join(tempDir, 'nonexistent');

      await expect(access(nonexistent)).rejects.toThrow(/ENOENT/);
    });

    it('should check specific access mode', async () => {
      const filePath = path.join(tempDir, 'mode-check.txt');
      await fs.promises.writeFile(filePath, 'content');

      // Check for read access (fs.constants.R_OK = 4)
      await expect(access(filePath, 4)).resolves.toBeUndefined();
    });
  });

  describe('isDirEmpty edge cases', () => {
    it('should throw for non-directory that throws non-ENOENT error', async () => {
      // Create a file (not directory)
      const filePath = path.join(tempDir, 'not-a-dir.txt');
      await fs.promises.writeFile(filePath, 'content');

      // Calling isDirEmpty on a file should throw ENOTDIR
      await expect(isDirEmpty(filePath)).rejects.toThrow();
    });
  });

  describe('watchFile', () => {
    it('returns a handle whose close() detaches the underlying watcher', () => {
      const handle = watchFile(tempDir, () => undefined);
      expect(typeof handle.close).toBe('function');
      expect(typeof handle.onError).toBe('function');
      expect(() => handle.close()).not.toThrow();
    });

    it('fires the listener when a file inside the watched directory changes', async () => {
      const filePath = path.join(tempDir, 'changes.txt');
      await fs.promises.writeFile(filePath, 'a');

      const events: Array<{ eventType: string; filename: string | null | undefined }> = [];
      const handle = watchFile(tempDir, (eventType, filename) => {
        events.push({ eventType, filename });
      });

      try {
        // Wait a tick to let the watcher attach, then mutate the file.
        await new Promise((r) => setTimeout(r, 10));
        await fs.promises.writeFile(filePath, 'b');
        // Give the watcher a few ms to deliver the event.
        await new Promise((r) => setTimeout(r, 100));
      } finally {
        handle.close();
      }

      // fs.watch can coalesce events but at least one must arrive for the
      // write above. Some platforms report `rename`, others `change` — we
      // care only that the listener fired.
      expect(events.length).toBeGreaterThanOrEqual(1);
    });

    it('forwards watcher errors via onError when registered', () => {
      // Watching a non-existent path on most platforms either throws
      // synchronously OR emits an error event. We accept either: the
      // contract is "the caller can observe the failure".
      //
      // Platform note: on macOS + Linux (the dev + CI platforms today)
      // `fs.watch` on a non-existent path raises ENOENT synchronously,
      // so `threwSync` is the path normally exercised. Windows can
      // sometimes attach the watcher and emit the error async via the
      // 'error' event — covered by the `errors.length > 0` branch.
      // If a future runtime silently succeeds on a non-existent path
      // this test would (correctly) fail — that's the deliberate
      // failure mode, not a flake.
      const errors: Error[] = [];
      let threwSync = false;
      try {
        const handle = watchFile(path.join(tempDir, 'no-such-dir'), () => undefined);
        handle.onError((err) => errors.push(err));
        handle.close();
      } catch (e) {
        threwSync = true;
        expect((e as Error).message).toMatch(/ENOENT|no such file/i);
      }
      // At least one observable failure path exercised. Errors emitted
      // async would land in `errors` if the platform allows attaching first.
      // `errors.length >= 0` is trivially true, so we assert `> 0` to make
      // the OR meaningful — the test only passes if SOME failure was
      // observed (sync throw OR async error event).
      expect(threwSync || errors.length > 0).toBe(true);
    });
  });

  describe('symlink', () => {
    it('creates a link that resolves to the target file', async () => {
      const target = path.join(tempDir, 'target.txt');
      const link = path.join(tempDir, 'link.txt');
      await fs.promises.writeFile(target, 'linked content');

      await symlink(target, link);

      expect(await fs.promises.readFile(link, 'utf-8')).toBe('linked content');
      expect((await fs.promises.lstat(link)).isSymbolicLink()).toBe(true);
    });

    it('forwards the link type, so Windows callers can request a junction', async () => {
      const targetDir = path.join(tempDir, 'target-dir');
      const link = path.join(tempDir, 'link-dir');
      await fs.promises.mkdir(targetDir);
      await fs.promises.writeFile(path.join(targetDir, 'inner.txt'), 'inside');

      // `junction` is the type that needs no elevation on Windows; on POSIX
      // Node ignores it and creates an ordinary directory symlink.
      await symlink(targetDir, link, process.platform === 'win32' ? 'junction' : 'dir');

      expect(await fs.promises.readFile(path.join(link, 'inner.txt'), 'utf-8')).toBe('inside');
      expect(await fs.promises.realpath(link)).toBe(await fs.promises.realpath(targetDir));
    });
  });

  describe('getSpawnFn', () => {
    it('returns the Node child_process.spawn function', () => {
      const spawn = getSpawnFn();
      expect(typeof spawn).toBe('function');
      // Sanity: invoking it produces a ChildProcess with a kill() method.
      const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
      expect(typeof child.kill).toBe('function');
      child.kill();
    });
  });
});
