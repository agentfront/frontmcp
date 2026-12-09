/**
 * E2E: the dev-mode `.frontmcp/machine-id` file a process reads from its working directory.
 *
 * Run in a real child process with the built `@frontmcp/utils`: a file of the current user is read and
 * a missing one is created with mode 0600, while a symbolic link, or a file other users can write, is
 * ignored and never written through.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const fixture = path.join(__dirname, 'fixtures', 'dev-machine-id-file.cjs');
const PLANTED = '11111111-2222-3333-4444-555555555555';
const posixOnly = process.platform === 'win32' ? it.skip : it;

describe('dev-mode machine-id file', () => {
  let cwd: string;
  let file: string;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-machine-id-'));
    file = path.join(cwd, '.frontmcp', 'machine-id');
    fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  });

  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  async function machineIdIn(directory: string): Promise<{ machineId: string; stderr: string }> {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'development' };
    delete env['MACHINE_ID'];
    delete env['MACHINE_ID_PATH'];
    delete env['FRONTMCP_DEPLOYMENT_MODE'];
    const { stdout, stderr } = await run(process.execPath, [fixture], {
      cwd: directory,
      // The temporary working directory has no node_modules: resolve @frontmcp/utils from this checkout
      env: { ...env, NODE_PATH: path.join(process.cwd(), 'node_modules') },
    });
    return { machineId: (JSON.parse(stdout) as { machineId: string }).machineId, stderr };
  }

  it('reads the id of a file the current user owns', async () => {
    fs.writeFileSync(file, PLANTED, { mode: 0o600 });

    expect((await machineIdIn(cwd)).machineId).toBe(PLANTED);
  });

  it('creates a missing file with mode 0600, and the next process reads it', async () => {
    const { machineId } = await machineIdIn(cwd);

    expect(fs.readFileSync(file, 'utf8')).toBe(machineId);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect((await machineIdIn(cwd)).machineId).toBe(machineId);
  });

  posixOnly('ignores a symbolic link and does not write through it', async () => {
    const target = path.join(cwd, 'someone-elses-file');
    fs.writeFileSync(target, 'precious content', { mode: 0o600 });
    fs.symlinkSync(target, file);

    const { stderr } = await machineIdIn(cwd);

    expect(fs.readFileSync(target, 'utf8')).toBe('precious content');
    expect(stderr).toContain('it is a symbolic link');
  });

  posixOnly('does not create the target of a dangling symbolic link', async () => {
    const target = path.join(cwd, 'not-there-yet');
    fs.symlinkSync(target, file);

    await machineIdIn(cwd);

    expect(fs.existsSync(target)).toBe(false);
  });

  posixOnly('ignores a file that other users can write', async () => {
    fs.writeFileSync(file, PLANTED);
    fs.chmodSync(file, 0o666);

    const { machineId, stderr } = await machineIdIn(cwd);

    expect(machineId).not.toBe(PLANTED);
    expect(stderr).toContain('users other than its owner can write it');
  });
});
