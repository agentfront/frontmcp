/**
 * The dev machine id file (`.frontmcp/machine-id`, or `MACHINE_ID_PATH`): read only when it is a regular file of
 * this user's, in a folder of this user's, that no other user can write; never read or written through a symbolic
 * link; created with mode 0600 and never opened when something is already at its path.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const POSIX = process.platform !== 'win32';
const posixIt = POSIX ? it : it.skip;
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

describe('machine id file', () => {
  const originalEnv = { ...process.env };
  let dir: string;
  let file: string;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.resetModules();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-id-'));
    fs.chmodSync(dir, 0o700);
    file = path.join(dir, '.frontmcp', 'machine-id');
    process.env = { ...originalEnv, MACHINE_ID_PATH: file, NODE_ENV: 'development' };
    delete process.env['MACHINE_ID'];
    delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    jest.restoreAllMocks();
    process.env = { ...originalEnv };
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /**
   * The machine id a fresh module resolves. `isBrowser()` is true on Node 19 and later, which have Web Crypto, and it
   * turns the file off; the file's rules are tested with it reporting a Node process.
   */
  async function machineId(): Promise<string> {
    jest.doMock('../../crypto/runtime', () => ({
      ...jest.requireActual('../../crypto/runtime'),
      isBrowser: () => false,
    }));
    const { getMachineId } = await import('../machine-id');
    return getMachineId();
  }

  /** Wait for the background write to settle (it is not awaited by getMachineId). */
  async function settled(): Promise<void> {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  function writeOwn(content: string, mode = 0o600): void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content, { mode });
    fs.chmodSync(file, mode);
  }

  it('reads the id from a file of this user that only this user can write', async () => {
    writeOwn(ID);

    await expect(machineId()).resolves.toBe(ID);
  });

  posixIt('creates the file with mode 0600 in a folder with mode 0700 when there is none', async () => {
    const id = await machineId();
    await settled();

    expect(fs.readFileSync(file, 'utf8')).toBe(id);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  posixIt('replaces a file of this user that holds no valid id', async () => {
    writeOwn('not an id');

    const id = await machineId();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(fs.readFileSync(file, 'utf8')).toBe(id);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  posixIt('does not read an id through a symbolic link', async () => {
    const elsewhere = path.join(dir, 'elsewhere');
    fs.writeFileSync(elsewhere, ID, { mode: 0o600 });
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.symlinkSync(elsewhere, file);

    await expect(machineId()).resolves.not.toBe(ID);
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe(ID);
  });

  posixIt('never writes through a symbolic link, to an existing file or to a dangling target', async () => {
    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'keep me', { mode: 0o600 });
    const missing = path.join(dir, 'created-through-link');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });

    fs.symlinkSync(victim, file);
    await machineId();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep me');

    fs.unlinkSync(file);
    fs.symlinkSync(missing, file);
    jest.resetModules();
    await machineId();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.existsSync(missing)).toBe(false);
  });

  posixIt('ignores a file that other users can write, and leaves it as it is', async () => {
    writeOwn(ID, 0o666);

    await expect(machineId()).resolves.not.toBe(ID);
    expect(fs.readFileSync(file, 'utf8')).toBe(ID);
  });

  posixIt('ignores a file in a folder that other users can write', async () => {
    writeOwn(ID);
    fs.chmodSync(path.dirname(file), 0o777);

    await expect(machineId()).resolves.not.toBe(ID);
  });

  posixIt('ignores a file that belongs to another user', async () => {
    writeOwn(ID);
    const uid = process.getuid?.() ?? 0;
    jest.spyOn(process, 'getuid').mockReturnValue(uid + 1);

    await expect(machineId()).resolves.not.toBe(ID);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('belongs to another user'));
  });

  posixIt('ignores a folder that is a symbolic link', async () => {
    const realFolder = path.join(dir, 'real');
    fs.mkdirSync(realFolder, { mode: 0o700 });
    fs.writeFileSync(path.join(realFolder, 'machine-id'), ID, { mode: 0o600 });
    fs.symlinkSync(realFolder, path.dirname(file));

    await expect(machineId()).resolves.not.toBe(ID);
  });

  it('reads no file in production', async () => {
    writeOwn(ID);
    process.env['NODE_ENV'] = 'production';

    await expect(machineId()).resolves.not.toBe(ID);
  });
});
