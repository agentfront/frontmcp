/**
 * A server started in a directory that holds a `.frontmcp/machine-id` it did not write, in a real process: a
 * symbolic link there is neither read nor written through, and a file other users can write does not set the
 * machine id (the key of its dev sessions). File modes are not checked on Windows.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const fixture = path.join(__dirname, 'fixtures', 'server-machine-id.cjs');
const workspace = path.resolve(__dirname, '../../../..');
const PLANTED = '0f8fad5b-d9cb-469f-a165-70867728950e';
const posixIt = process.platform === 'win32' ? it.skip : it;

describe('a .frontmcp/machine-id the server did not write', () => {
  let project: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-id-e2e-'));
    fs.mkdirSync(path.join(project, '.frontmcp'), { mode: 0o700 });
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  async function machineIdOfServerIn(cwd: string): Promise<string> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'development',
      NODE_PATH: path.join(workspace, 'node_modules'),
    };
    delete env['MACHINE_ID'];
    delete env['MACHINE_ID_PATH'];
    delete env['FRONTMCP_DEPLOYMENT_MODE'];
    const { stdout } = await run(process.execPath, [fixture], { cwd, env });
    return (JSON.parse(stdout) as { machineId: string }).machineId;
  }

  posixIt('is not written through when it is a link to another file', async () => {
    const victim = path.join(project, 'notes.txt');
    fs.writeFileSync(victim, 'the user notes', { mode: 0o600 });
    fs.symlinkSync(victim, path.join(project, '.frontmcp', 'machine-id'));

    const machineId = await machineIdOfServerIn(project);

    expect(fs.readFileSync(victim, 'utf8')).toBe('the user notes');
    expect(machineId).not.toBe('the user notes');
  });

  posixIt('is not created through a dangling link', async () => {
    const target = path.join(project, 'created-through-the-link');
    fs.symlinkSync(target, path.join(project, '.frontmcp', 'machine-id'));

    await machineIdOfServerIn(project);

    expect(fs.existsSync(target)).toBe(false);
  });

  posixIt('does not set the machine id when it is a link to an id', async () => {
    const elsewhere = path.join(project, 'id');
    fs.writeFileSync(elsewhere, PLANTED, { mode: 0o600 });
    fs.symlinkSync(elsewhere, path.join(project, '.frontmcp', 'machine-id'));

    expect(await machineIdOfServerIn(project)).not.toBe(PLANTED);
  });

  posixIt('does not set the machine id when other users can write it', async () => {
    const file = path.join(project, '.frontmcp', 'machine-id');
    fs.writeFileSync(file, PLANTED);
    fs.chmodSync(file, 0o666);

    expect(await machineIdOfServerIn(project)).not.toBe(PLANTED);
  });
});
