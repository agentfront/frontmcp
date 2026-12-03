import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { generateCredentialStoreSource } from '../cli-runtime/credential-store';

describe('generateCredentialStoreSource', () => {
  it('should generate valid JavaScript source', () => {
    const source = generateCredentialStoreSource('my-app');
    expect(source).toContain("var APP_NAME = \"my-app\"");
    expect(source).toContain('function createCredentialStore');
    expect(source).toContain('module.exports');
  });

  it('should embed app name correctly', () => {
    const source = generateCredentialStoreSource('test-server');
    expect(source).toContain('"test-server"');
    expect(source).toContain("'frontmcp.' + APP_NAME");
  });

  it('should include KeychainStore implementation', () => {
    const source = generateCredentialStoreSource('my-app');
    expect(source).toContain('KeychainStore');
    expect(source).toContain('find-generic-password');
    expect(source).toContain('add-generic-password');
    expect(source).toContain('delete-generic-password');
  });

  it('should include FileStore implementation', () => {
    const source = generateCredentialStoreSource('my-app');
    expect(source).toContain('FileStore');
    expect(source).toContain('.enc');
    expect(source).toContain('0o600');
  });

  it('should include encryption functions', () => {
    const source = generateCredentialStoreSource('my-app');
    expect(source).toContain('function encryptBlob');
    expect(source).toContain('function decryptBlob');
    expect(source).toContain('aes-256-gcm');
  });

  it('should detect platform for store selection', () => {
    const source = generateCredentialStoreSource('my-app');
    expect(source).toContain("process.platform === 'darwin'");
    expect(source).toContain('return KeychainStore');
    expect(source).toContain('return FileStore');
  });

  it('should include credential directory path', () => {
    const source = generateCredentialStoreSource('my-app');
    expect(source).toContain('.frontmcp');
    expect(source).toContain('credentials');
  });

  it('should be evaluable JavaScript', () => {
    const source = generateCredentialStoreSource('test');
    expect(() => {
      new Function(source);
    }).not.toThrow();
  });

  it('should handle special characters in app name', () => {
    const source = generateCredentialStoreSource('my.app-v2');
    expect(source).toContain('"my.app-v2"');
  });
});

describe('the generated credential store', () => {
  interface Ran {
    command: string;
    args: string[];
    input: string;
  }

  interface Store {
    get(session: string): Promise<unknown>;
    set(session: string, blob: unknown): Promise<void>;
    delete(session: string): Promise<boolean>;
    list(): Promise<string[]>;
  }

  const credential = { token: 'access', refreshToken: 'refresh', metadata: { scope: 'read' } };
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-store-'));
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  /** A `security` that keeps generic passwords in a map and records each run with its stdin. */
  function keychain(ran: Ran[], items = new Map<string, string>()) {
    const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
    return {
      spawn(command: string, args: string[]) {
        const run: Ran = { command, args: [...args], input: '' };
        ran.push(run);
        const proc = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          stdin: { write: (text: string) => void (run.input += text), end: () => respond() },
        });
        const respond = () =>
          setImmediate(() => {
            const line = args[0] === '-i' ? (run.input.match(/"[^"]*"/g) ?? []).map((part) => part.slice(1, -1)) : [];
            if (line.length === 3) items.set(`${line[0]}/${line[1]}`, line[2]);
            const item = items.get(`${value(args, '-s')}/${value(args, '-a')}`);
            if (args[0] === 'find-generic-password' && item) proc.stdout.emit('data', item);
            if (args[0] === 'delete-generic-password') items.delete(`${value(args, '-s')}/${value(args, '-a')}`);
            const found = args[0] === '-i' || (args[0] === 'find-generic-password' ? !!item : true);
            proc.emit('close', found ? 0 : 44);
          });
        if (args[0] !== '-i') respond();
        return proc;
      },
    };
  }

  function storeOn(platform: NodeJS.Platform, childProcess: unknown = { spawn: () => undefined }): Store {
    const modules: Record<string, unknown> = {
      crypto,
      fs,
      path,
      os: { ...os, homedir: () => home },
      child_process: childProcess,
    };
    const standIn = (name: string) => modules[name];
    const built = { exports: {} as { createCredentialStore(): Store } };
    new Function('require', 'module', 'process', generateCredentialStoreSource('acme-cli'))(standIn, built, { platform });
    return built.exports.createCredentialStore();
  }

  const appDir = () => path.join(home, '.frontmcp', 'apps', 'acme-cli');

  function legacyBlob(data: unknown): string {
    const key = crypto.createHash('sha256').update(`acme-cli:${os.hostname()}`).digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
  }

  it('refuses a blob whose authentication tag was cut short, and reads a full one', () => {
    const built = { exports: {} as { decryptBlob(encoded: string, key: Buffer): unknown } };
    const modules: Record<string, unknown> = { crypto, fs, path, os: { ...os, homedir: () => home } };
    new Function('require', 'module', 'process', generateCredentialStoreSource('acme-cli'))(
      (name: string) => modules[name],
      built,
      { platform: 'linux' },
    );
    const key = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(credential), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    expect(built.exports.decryptBlob(Buffer.concat([iv, tag, encrypted]).toString('base64'), key)).toEqual(credential);

    // The blob layout is iv | tag | data, so a blob cut inside the tag reads as a short tag over no data.
    const empty = crypto.createCipheriv('aes-256-gcm', key, iv);
    empty.final();
    const emptyTag = empty.getAuthTag();
    for (const length of [4, 8, 12, 15]) {
      const truncated = Buffer.concat([iv, emptyTag.subarray(0, length)]).toString('base64');
      expect(() => built.exports.decryptBlob(truncated, key)).toThrow(/authentication tag/i);
    }
  });

  it('keeps a credential in an owner-only file, under a random key in an owner-only file of its own', async () => {
    const store = storeOn('linux');

    await store.set('default', credential);

    expect(await store.get('default')).toEqual(credential);
    expect(await store.list()).toEqual(['default']);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(appDir(), 'credentials')).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(appDir(), 'credentials', 'default.enc')).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.join(appDir(), 'credential.key')).mode & 0o777).toBe(0o600);
    }
    expect(await store.delete('default')).toBe(true);
    expect(await store.get('default')).toBeNull();
  });

  it('reads a credential an earlier version wrote, and writes it again under the random key', async () => {
    fs.mkdirSync(path.join(appDir(), 'credentials'), { recursive: true });
    const file = path.join(appDir(), 'credentials', 'default.enc');
    fs.writeFileSync(file, legacyBlob(credential), { mode: 0o600 });

    expect(await storeOn('linux').get('default')).toEqual(credential);
    expect(fs.readFileSync(file, 'utf8')).not.toBe(legacyBlob(credential));
    expect(await storeOn('linux').get('default')).toEqual(credential);
  });

  it('on macOS keeps the random key in the Keychain, handed to security on stdin', async () => {
    const ran: Ran[] = [];
    const items = new Map<string, string>();
    const store = storeOn('darwin', keychain(ran, items));

    await store.set('default', credential);

    const [key] = [...items.values()];
    expect([...items.keys()]).toEqual(['frontmcp.acme-cli.credential-key/acme-cli']);
    expect(ran.flatMap((run) => run.args).some((arg) => arg.includes(key))).toBe(false);
    expect(ran.find((run) => run.args[0] === '-i')?.input).toContain(key);
    expect(await storeOn('darwin', keychain([], items)).get('default')).toEqual(credential);
  });

  it('on macOS moves a credential an earlier version kept in the Keychain to its file', async () => {
    const items = new Map([['frontmcp.acme-cli/default', legacyBlob(credential)]]);

    expect(await storeOn('darwin', keychain([], items)).get('default')).toEqual(credential);
    expect(items.has('frontmcp.acme-cli/default')).toBe(false);
    expect(fs.existsSync(path.join(appDir(), 'credentials', 'default.enc'))).toBe(true);
  });
});
