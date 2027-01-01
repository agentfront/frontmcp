/**
 * The loader and the real programs for access control lists, on Linux: `setfacl` sets a list on a folder of this test, and
 * the loader asks `getfacl` for it.
 *
 * It needs both programs (package `acl`), a private group of the user, and a temporary folder whose file system keeps
 * lists. Where one of them is missing it is skipped, but on a Linux runner of GitHub Actions it fails and says which. A
 * failure shows what the programs answered.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { resolveConfig } from '../frontmcp-config.resolve';
import {
  ACCOUNT_FILES,
  ACL_READER,
  hasOtherAccounts,
  isPrivateGroup,
  pathsWithoutNamedEntries,
  type Accounts,
} from '../private-group';

/** The module itself, so that what the loader runs can be seen here. */
const childProcess = jest.requireActual<typeof import('node:child_process')>('node:child_process');

const ACL_WRITER = '/usr/bin/setfacl';
/** A number that no account needs to have. */
const SOMEBODY = 65534;

/** What a program answers, with its exit code. */
function run(program: string, args: string[]): { ok: boolean; report: string } {
  const { status, stdout, stderr, error } = childProcess.spawnSync(program, args, { encoding: 'utf8' });
  const answer = error ? error.message : `exit ${status}\nstdout: ${stdout}\nstderr: ${stderr}`;
  return { ok: status === 0, report: `$ ${program} ${JSON.stringify(args)}\n${answer}` };
}

const newFolder = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'frontmcp-lists-')));

/** What this machine is missing for these tests; undefined when it has all. */
function missingHere(): string | undefined {
  const programs = [ACL_READER, ACL_WRITER].filter((program) => !existsSync(program));
  if (programs.length > 0) return `${programs.join(' and ')} (package acl) not found`;

  const folder = newFolder();
  try {
    const set = run(ACL_WRITER, ['-m', `u:${SOMEBODY}:rwx`, folder]);
    if (!set.ok) return `The file system of ${folder} takes no access control list\n${set.report}`;

    const textOf = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '');
    const accounts: Accounts = {
      passwd: textOf(ACCOUNT_FILES.passwd),
      group: textOf(ACCOUNT_FILES.group),
      sources: textOf(ACCOUNT_FILES.sources),
    };
    const [uid, gid] = [process.getuid?.() ?? -1, process.getgid?.() ?? -1];
    const isPrivate = isPrivateGroup(gid, uid, accounts, uid !== 0 || !hasOtherAccounts(accounts));
    if (isPrivate && statSync(folder).gid === gid) return undefined;
    const lines = `${accounts.passwd}\n${accounts.group}`
      .split('\n')
      .filter((line) => line.split(':').includes(`${gid}`));
    return (
      `The group ${gid} of the user ${uid} is not private, or not the one of a new folder (${statSync(folder).gid})\n` +
      `${run('/usr/bin/id', []).report}\naccounts with that number:\n${lines.join('\n')}`
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const isLinux = process.platform === 'linux';
const missing = isLinux ? missingHere() : 'Linux';
const isRun = isLinux && (missing === undefined || process.env['GITHUB_ACTIONS'] === 'true');

(isRun ? describe : describe.skip)('a config in a parent folder that a private group can write to', () => {
  let base: string;
  let above: string;
  let workspace: string;
  let config: string;
  let nested: string;
  let asked: jest.SpyInstance;

  beforeAll(() => {
    if (missing !== undefined) throw new Error(`These tests cannot run on this machine: ${missing}`);
  });

  beforeEach(() => {
    base = newFolder();
    above = join(base, 'above');
    workspace = join(above, 'workspace');
    config = join(workspace, 'frontmcp.config.json');
    nested = join(workspace, 'apps', 'billing');
    mkdirSync(nested, { recursive: true });
    writeFileSync(config, JSON.stringify({ name: 'demo', deployments: [{ target: 'node' }] }));
    for (const folder of [above, workspace]) chmodSync(folder, 0o775);
    chmodSync(config, 0o664);
    asked = jest.spyOn(childProcess, 'execFileSync');
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (base) rmSync(base, { recursive: true, force: true });
  });

  const places = { 'the config': () => config, 'its folder': () => workspace, 'a folder above': () => above };
  type Place = keyof typeof places;
  const PLACES = Object.keys(places) as Place[];

  function setList(...args: string[]): void {
    const { ok, report } = run(ACL_WRITER, args);
    if (!ok) throw new Error(report);
  }

  /** What there is to know of a failure: what the loader was answered, and what the program says of each path now. */
  function evidence(paths: string[]): string {
    const answers = asked.mock.results.map(({ type, value }, call) => {
      const [program, args] = asked.mock.calls[call];
      return `${type} by ${program} ${JSON.stringify(args)}:\n${type === 'return' ? JSON.stringify(value) : String(value)}`;
    });
    const modes = paths.map((path) => {
      const { mode, uid, gid } = statSync(path);
      return `${(mode & 0o7777).toString(8)} ${uid}:${gid} ${path}`;
    });
    return [
      `the loader asked ${answers.length} time(s)`,
      ...answers,
      'modes',
      ...modes,
      run(ACL_READER, ['-acnp', '--', ...paths]).report,
      run(ACL_READER, ['--version']).report,
      run('/usr/bin/id', []).report,
    ].join('\n');
  }

  /** What becomes of the config for a command in the folder below. */
  async function outcome(): Promise<string> {
    try {
      const { configDir, config: loaded } = await resolveConfig({ cwd: nested, mode: 'dev', env: {} });
      return `${loaded?.name} loaded from ${configDir}`;
    } catch (error) {
      return String(error);
    }
  }

  async function expectOutcome(expected: string): Promise<void> {
    const actual = await outcome();
    if (actual.includes(expected) && asked.mock.calls.length === 1) return;
    const paths = [config];
    for (let folder = workspace; ; folder = dirname(folder)) {
      paths.push(folder);
      if (dirname(folder) === folder) break;
    }
    throw new Error(`expected: ${expected}\nactual: ${actual}\n${evidence(paths)}`);
  }
  const expectLoaded = () => expectOutcome(`demo loaded from ${workspace}`);

  it('is loaded from a folder below', async () => {
    await expectLoaded();
  });

  it.each(
    PLACES.flatMap((place) =>
      [`u:${SOMEBODY}:rwx`, `g:${SOMEBODY}:rw`, `u:${SOMEBODY}:r`].map((entry) => [place, entry] as const),
    ),
  )('is not loaded when the list of %s has the entry %s', async (place, entry) => {
    const path = places[place]();
    setList('-m', entry, path);

    const what = place === 'the config' ? 'it' : `the folder ${path}`;
    await expectOutcome(`the group or others can write to ${what} (chmod go-w takes that away), so it was not loaded`);
  });

  it.each(PLACES)('is loaded once the entry is removed from the list of %s', async (place) => {
    setList('-m', `u:${SOMEBODY}:rwx`, places[place]());
    setList('-x', `u:${SOMEBODY}`, places[place]());

    await expectLoaded();
  });

  it('is loaded when its folder only has a default list, for files made later', async () => {
    setList('-d', '-m', `u:${SOMEBODY}:rwx`, workspace);

    await expectLoaded();
  });

  it('reads one list for each path, in their order, whatever the name of the path', () => {
    const odd = join(base, 'a folder #1');
    mkdirSync(odd);
    const link = join(base, 'link');
    symlinkSync(workspace, link);
    const paths = [config, workspace, link, odd, '/'];

    const expectWithout = (listed: string[]): void => {
      const without = [...pathsWithoutNamedEntries(paths)];
      const answer = asked.mock.results.at(-1)?.value;
      const lists = typeof answer === 'string' ? (answer.match(/^user::.*(?:\n.+)*\n\n/gm)?.length ?? 0) : 0;
      const expected = paths.filter((path) => !listed.includes(path));
      if (lists === paths.length && JSON.stringify(without) === JSON.stringify(expected)) return;
      throw new Error(
        `expected without an entry: ${JSON.stringify(expected)}\nactual: ${JSON.stringify(without)}\n` +
          `lists: ${lists} for ${paths.length} paths\n${evidence(paths)}`,
      );
    };

    expectWithout([]);
    setList('-m', `u:${SOMEBODY}:rwx`, workspace);
    expectWithout([workspace, link]);
    setList('-m', `g:${SOMEBODY}:rw`, odd);
    expectWithout([workspace, link, odd]);
    setList('-b', workspace);
    expectWithout([odd]);
  });
});
