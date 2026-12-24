/**
 * Machine ID — the dev-mode `.frontmcp/machine-id` file (standalone, NODE_ENV not production).
 *
 * The file is read only when it is a regular file of the current user that no other user can write;
 * a symbolic link, or a file another user owns or can write, is ignored with a warning and never
 * written through. A new file is created exclusively, with mode 0600.
 *
 * `isBrowser()` is true on Node versions with a global Web Crypto, which turns the file off; it is
 * mocked to false here so the file path runs, as it does where that global is missing.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLANTED = '11111111-2222-3333-4444-555555555555';
const posixOnly = process.platform === 'win32' ? it.skip : it;

describe('machine-id file in dev mode', () => {
  const originalEnv = { ...process.env };
  let dir: string;
  let file: string;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.resetModules();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-id-'));
    file = path.join(dir, '.frontmcp', 'machine-id');
    fs.mkdirSync(path.dirname(file), { mode: 0o700 });
    delete process.env['MACHINE_ID'];
    delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
    process.env['NODE_ENV'] = 'test';
    process.env['MACHINE_ID_PATH'] = file;
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.doMock('../../crypto/runtime', () => ({
      ...jest.requireActual('../../crypto/runtime'),
      isBrowser: () => false,
    }));
  });

  afterEach(() => {
    jest.dontMock('../../crypto/runtime');
    warn.mockRestore();
    process.env = { ...originalEnv };
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function machineId(): Promise<string> {
    const { getMachineId } = await import('../machine-id');
    return getMachineId();
  }

  /** Wait until the background save, which `getMachineId()` does not await, has written `id`. */
  async function saved(id: string): Promise<void> {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === id) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** Leave time for a background save, where none may come. */
  const timeToSave = () => new Promise((resolve) => setTimeout(resolve, 50));

  const warnings = () => warn.mock.calls.map(([message]) => String(message));

  it('reads an id from a file of the current user', async () => {
    fs.writeFileSync(file, PLANTED, { mode: 0o600 });

    expect(await machineId()).toBe(PLANTED);
  });

  it('creates a missing file with mode 0600 and reads the same id back', async () => {
    const first = await machineId();
    await saved(first);

    expect(first).toMatch(UUID);
    expect(fs.readFileSync(file, 'utf8')).toBe(first);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    jest.resetModules();
    expect(await machineId()).toBe(first);
  });

  it('replaces a file of the current user that holds no id', async () => {
    fs.writeFileSync(file, 'not an id', { mode: 0o600 });

    const id = await machineId();
    await saved(id);

    expect(id).toMatch(UUID);
    expect(fs.readFileSync(file, 'utf8')).toBe(id);
  });

  posixOnly('ignores a symbolic link to a file that holds an id, and leaves the target alone', async () => {
    const target = path.join(dir, 'elsewhere');
    fs.writeFileSync(target, PLANTED, { mode: 0o600 });
    fs.symlinkSync(target, file);

    const id = await machineId();
    await timeToSave();

    expect(id).not.toBe(PLANTED);
    expect(fs.readFileSync(target, 'utf8')).toBe(PLANTED);
    expect(warnings().some((message) => message.includes('it is a symbolic link'))).toBe(true);
  });

  posixOnly('does not write through a symbolic link to a file that holds no id', async () => {
    const target = path.join(dir, 'someone-elses-file');
    fs.writeFileSync(target, 'precious content', { mode: 0o600 });
    fs.symlinkSync(target, file);

    await machineId();
    await timeToSave();

    expect(fs.readFileSync(target, 'utf8')).toBe('precious content');
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
  });

  posixOnly('does not create the target of a dangling symbolic link', async () => {
    const target = path.join(dir, 'not-there-yet');
    fs.symlinkSync(target, file);

    await machineId();
    await timeToSave();

    expect(fs.existsSync(target)).toBe(false);
  });

  posixOnly('ignores a file that other users can write', async () => {
    fs.writeFileSync(file, PLANTED);
    fs.chmodSync(file, 0o666);

    const id = await machineId();
    await timeToSave();

    expect(id).not.toBe(PLANTED);
    expect(fs.readFileSync(file, 'utf8')).toBe(PLANTED);
    expect(warnings().some((message) => message.includes('users other than its owner can write it'))).toBe(true);
  });

  posixOnly('ignores a file owned by another user', async () => {
    fs.writeFileSync(file, PLANTED, { mode: 0o600 });
    const getuid = jest.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 0) + 1);
    try {
      const id = await machineId();

      expect(id).not.toBe(PLANTED);
      expect(warnings().some((message) => message.includes('it is owned by another user'))).toBe(true);
    } finally {
      getuid.mockRestore();
    }
  });

  it('neither reads nor writes the file when NODE_ENV is production', async () => {
    process.env['NODE_ENV'] = 'production';
    fs.writeFileSync(file, PLANTED, { mode: 0o600 });

    expect(await machineId()).not.toBe(PLANTED);
  });
});
