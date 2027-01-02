/**
 * Access control lists of macOS, which `ls -led` shows: what is read from its recorded answers and what the loader does
 * with them, on every platform, and then the loader with lists that `chmod +a` sets, on macOS alone.
 */
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../frontmcp-config.resolve';
import { groupNumbers, pathsWithoutOtherWriters } from '../private-group';

/** The module itself, so that what the loader runs can be seen here. */
const childProcess = jest.requireActual<typeof import('node:child_process')>('node:child_process');

const answerWith = (answer: string) => jest.spyOn(childProcess, 'execFileSync').mockReturnValue(answer as never);

afterEach(() => {
  jest.restoreAllMocks();
});

describe('pathsWithoutOtherWriters', () => {
  /** The ones of `paths` that only their owners can change, or 'unread'. */
  function closedOf(answer: string, paths: string[], trustedGroup?: string): string[] | 'unread' {
    answerWith(answer);
    let isUnread = false;
    const closed = pathsWithoutOtherWriters(
      paths,
      (name) => name === trustedGroup,
      () => void (isUnread = true),
    );
    return isUnread ? 'unread' : [...closed];
  }

  const RECORDED = `drwxr-xr-x   23 root           wheel   736 Nov  6 07:22 /
drwxr-xr-x+   2 alice          wheel    64 Jan  1 18:49 /work/b c
 0: group:everyone allow list,add_file,add_subdirectory,delete_child,file_inherit,directory_inherit,limit_inherit
-rw-r--r--+   1 alice          wheel     2 Jan  1  2026 /work/cfg
 0: group:everyone deny delete
 1: user:alice allow write
 2: user:nobody allow write,delete,append,writeattr,writeextattr,writesecurity,chown
lrwxr-xr-x    1 alice          wheel     5 Jan  1 18:49 /work/lnk -> plain
drwxr-xr-x@   4 alice          wheel   128 Jan  1 18:49 /work/plain
drwxr-xr-x+   2 alice          wheel    64 Jan  1 18:49 /work/plain/sub
 0: user:nobody inherited allow add_file,file_inherit,directory_inherit
`;

  it('finds the list of each path in an answer with an order of its own', () => {
    const paths = ['/work/cfg', '/work/plain/sub', '/work/plain', '/work/lnk', '/work/b c', '/'];

    expect(closedOf(RECORDED, paths)).toEqual(['/work/plain', '/work/lnk', '/']);
  });

  const FILE = '-rw-r--r--+ 1 alice  staff  2 Jan  1 18:49 /work/cfg\n';

  it.each([
    'group:everyone allow write',
    'user:nobody inherited allow append',
    'user:nobody allow read,writeattr',
    'group:Domain Users allow delete',
    '6A1B7C52-7C1E-4B0E-9C3A-0A4A6F0C2D11 allow chown',
    'user:nobody allow a_right_of_later',
    'user:nobody allow add_file,file_inherit,only_inherit',
  ])('counts the entry "%s"', (entry) => {
    expect(closedOf(`${FILE} 0: ${entry}\n`, ['/work/cfg'])).toEqual([]);
  });

  it.each([
    'user:alice allow write',
    'user:root allow write',
    'group:alices allow write',
    'group:everyone deny write',
    'user:nobody allow read,execute,readattr,readextattr,readsecurity',
    'user:nobody allow list,search,file_inherit,directory_inherit',
    'user:nobody allow list,file_inherit,only_inherit',
  ])('does not count the entry "%s"', (entry) => {
    expect(closedOf(`${FILE} 0: ${entry}\n`, ['/work/cfg'], 'alices')).toEqual(['/work/cfg']);
  });

  it.each(['user:alice', 'user:root', 'group:alices'])(
    'tells an inherited entry of %s from one of a name that ends with "inherited"',
    (who) => {
      const number = 'F1CD33F0-B526-4D20-A4B3-3212982C6986';
      const closedWith = (byNumber: string) => {
        jest
          .spyOn(childProcess, 'execFileSync')
          .mockImplementation(
            ((_program: string, [flags]: string[]) =>
              `${FILE} 0: ${flags === '-ledn' ? byNumber : `${who} inherited`} allow write\n`) as never,
          );
        return [...pathsWithoutOtherWriters(['/work/cfg'], (name) => name === 'alices')];
      };

      expect(closedWith(`${number} inherited`)).toEqual(['/work/cfg']);
      expect(closedWith(number)).toEqual([]);
      expect(closedWith(`${who} inherited`)).toEqual([]);
    },
  );

  it('takes an answer for none when the one with ids has other entries', () => {
    const id = 'F1CD33F0-B526-4D20-A4B3-3212982C6986';
    const run = answerWith('');
    const isClosed = (byName: string, byId: string) => {
      run.mockReturnValueOnce(`${FILE}${byName}` as never).mockReturnValueOnce(`${FILE}${byId}` as never);
      return pathsWithoutOtherWriters(['/work/cfg'], () => false).has('/work/cfg');
    };
    const byName = ' 0: user:x deny read\n 1: user:root allow write\n';

    expect(isClosed(byName, ` 0: ${id} deny read\n 1: ${id} allow write\n`)).toBe(true);
    expect(isClosed(byName, ` 0: ${id} allow write\n`)).toBe(false);
    expect(isClosed(byName, ` 0: ${id} allow write\n 1: ${id} deny read\n`)).toBe(false);
  });

  it.each([
    ['is empty', '', ['/work/cfg']],
    ['leaves a path out', FILE, ['/work/cfg', '/work']],
    ['names a path twice', FILE + FILE, ['/work/cfg']],
    ['names a path nobody asked for', FILE, ['/work']],
    ['has an owner with two spaces in the name', FILE.replace('alice', 'alice  b'), ['/work/cfg']],
    ['announces a list and shows no entry', FILE, ['/work/cfg']],
    ['leaves the first entry out', `${FILE} 1: user:nobody deny write\n`, ['/work/cfg']],
    ['leaves an entry out', `${FILE} 0: user:x deny write\n 2: user:x deny write\n`, ['/work/cfg']],
    ['starts with an entry', ` 0: user:nobody deny write\n${FILE}`, ['/work/cfg']],
    ['has an entry of another form', `${FILE} 0: user:nobody may write\n`, ['/work/cfg']],
    ['has a path with a line break', `${FILE} 0: user:x deny write\n`, ['/work/cfg\n 0: user:x deny write']],
    [
      'has a link that two paths fit',
      'lrwxr-xr-x 1 alice  staff  5 Jan  1 18:49 /a -> b -> c\n-rw-r--r-- 1 alice  staff  5 Jan  1 18:49 /a\n',
      ['/a', '/a -> b'],
    ],
  ])('takes an answer for none when it %s', (_what, answer, paths) => {
    expect(closedOf(answer, paths)).toBe('unread');
  });
});

describe('groupNumbers', () => {
  it('gives every number of a name, and none for a name that is not in the files', () => {
    const accounts = { passwd: '', group: '# groups\nalice:x:1000:\nalice:x:1002:bob\nteam:x:1005:\n' };

    expect(groupNumbers('alice', accounts)).toEqual([1000, 1002]);
    expect(groupNumbers('everyone', accounts)).toEqual([]);
  });
});

(process.getuid ? describe : describe.skip)('a config in a parent folder on macOS', () => {
  let base: string;
  let workspace: string;
  let config: string;
  let nested: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'frontmcp-mac-lists-')));
    workspace = join(base, 'workspace');
    config = join(workspace, 'frontmcp.config.json');
    nested = join(workspace, 'apps', 'billing');
    mkdirSync(nested, { recursive: true });
    writeFileSync(config, JSON.stringify({ name: 'demo', deployments: [{ target: 'node' }] }));
    chmodSync(workspace, 0o755);
    chmodSync(config, 0o644);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const load = () => resolveConfig({ cwd: nested, mode: 'dev', env: {} });
  const places = { 'the config': () => config, 'its folder': () => workspace, 'a folder above': () => base };
  type Place = keyof typeof places;
  const PLACES = Object.keys(places) as Place[];
  const reasonFor = (place: Place): string => {
    const what = place === 'the config' ? 'it' : `the folder ${places[place]()}`;
    return `an access control list lets somebody else change ${what} (ls -led shows it, chmod -N takes it away), so`;
  };

  describe('with the answer of ls given', () => {
    const systemPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    beforeEach(() => Object.defineProperty(process, 'platform', { ...systemPlatform, value: 'darwin' }));
    afterEach(() => Object.defineProperty(process, 'platform', systemPlatform));

    const withEntries = (entries: Record<string, string>) =>
      jest.spyOn(childProcess, 'execFileSync').mockImplementation(((_program: string, args: string[]) => {
        const lines = args.slice(2).map((path) => {
          const isLink = lstatSync(path).isSymbolicLink();
          const shown = isLink ? `${path} -> ${readlinkSync(path)}` : path;
          return `${isLink ? 'l' : 'd'}rwxr-xr-x${entries[path] ? '+' : ''} 2 alice  staff  64 Jan  1 18:49 ${shown}\n${entries[path] ?? ''}`;
        });
        return lines.join('');
      }) as never);

    it('is loaded without an entry for somebody else, after one call', async () => {
      const asked = withEntries({ [workspace]: ' 0: group:everyone deny delete\n' });

      await expect(load()).resolves.toMatchObject({ configDir: workspace, config: { name: 'demo' } });
      expect(asked).toHaveBeenCalledTimes(1);
      expect(asked).toHaveBeenCalledWith(
        '/bin/ls',
        ['-led', '--', ...new Set([config, workspace, base, ...(asked.mock.calls[0][1] ?? []).slice(5)])],
        expect.objectContaining({ env: { LC_ALL: 'C' }, timeout: 5_000 }),
      );
    });

    it.each(PLACES)('is not loaded with one in the list of %s', async (place) => {
      withEntries({ [places[place]()]: ' 0: user:nobody allow write\n' });

      await expect(load()).rejects.toThrow(reasonFor(place));
    });

    it('is not loaded when ls fails, with the program named', async () => {
      jest.spyOn(childProcess, 'execFileSync').mockImplementation(() => {
        throw new Error('spawn /bin/ls ENOENT');
      });

      await expect(load()).rejects.toThrow('/bin/ls gave no clear answer on who else can write to it');
    });

    it('is refused for its mode without a call', async () => {
      const asked = withEntries({});
      chmodSync(config, 0o666);

      await expect(load()).rejects.toThrow('the group or others can write to it');
      expect(asked).not.toHaveBeenCalled();
    });
  });

  (process.platform === 'darwin' ? describe : describe.skip)('with real lists (macOS alone)', () => {
    afterEach(() => void childProcess.execFileSync('/bin/chmod', ['-RN', base]));

    const setList = (entry: string, path: string) => childProcess.execFileSync('/bin/chmod', ['+a', entry, path]);

    it.each(
      PLACES.flatMap((place) =>
        ['nobody allow write', 'everyone allow delete'].map((entry) => [place, entry] as const),
      ),
    )('is not loaded when the list of %s has the entry "%s", and is once the list is gone', async (place, entry) => {
      setList(entry, places[place]());
      await expect(load()).rejects.toThrow(reasonFor(place));

      childProcess.execFileSync('/bin/chmod', ['-N', places[place]()]);
      await expect(load()).resolves.toMatchObject({ configDir: workspace });
    });

    it.each(PLACES)('is loaded when the list of %s denies, allows to read, or names the owner', async (place) => {
      for (const entry of ['everyone deny delete', 'nobody allow read', `user:${userInfo().username} allow write`]) {
        setList(entry, places[place]());
      }

      await expect(load()).resolves.toMatchObject({ configDir: workspace });
    });

    it('is loaded through a link, and not when the real folder has an entry', async () => {
      const link = join(base, 'a link -> there');
      symlinkSync(workspace, link);
      const loadByLink = () => resolveConfig({ cwd: join(link, 'apps'), mode: 'dev', env: {} });
      await expect(loadByLink()).resolves.toMatchObject({ configDir: link });

      setList('nobody allow add_file', workspace);
      await expect(loadByLink()).rejects.toThrow(reasonFor('its folder'));
    });
  });
});
