import { execFileSync } from 'node:child_process';

import { fileExists, readFile } from '@frontmcp/utils';

/** The text of the files that name the users and the groups of the system. */
export interface Accounts {
  passwd: string;
  group: string;
  /** Of the file that says where else the system looks for them. */
  sources?: string;
}

/** Where {@link readAccounts} reads them. */
export const ACCOUNT_FILES: Required<Accounts> = {
  passwd: '/etc/passwd',
  group: '/etc/group',
  sources: '/etc/nsswitch.conf',
};

/** The sources of users and groups that are the account files, or hold none of a directory service. */
const LOCAL_SOURCES = new Set(['files', 'compat', 'systemd']);

/** The account files of the system, each empty where there is none. */
export async function readAccounts(): Promise<Accounts> {
  const read = async (file: string): Promise<string> => ((await fileExists(file)) ? await readFile(file) : '');
  return {
    passwd: await read(ACCOUNT_FILES.passwd),
    group: await read(ACCOUNT_FILES.group),
    sources: await read(ACCOUNT_FILES.sources),
  };
}

/**
 * Whether the system can have users and groups that the account files do not name: macOS keeps them in a directory of its
 * own, `/etc/nsswitch.conf` can name a source such as `sss`, `ldap` or `winbind`, and a line with a `+` adds those of NIS.
 */
export function hasOtherAccounts({ passwd, group, sources = '' }: Accounts, platform = process.platform): boolean {
  if (platform === 'darwin') return true;
  if ([passwd, group].some((text) => linesOf(text).some((line) => line.startsWith('+')))) return true;
  return fieldsOf(sources)
    .filter(([database]) => ['passwd', 'group', 'initgroups'].includes(database.trim()))
    .flatMap(([, list]) => sourcesIn(list))
    .some((name) => !LOCAL_SOURCES.has(name));
}

/** The names in a list such as `files [NOTFOUND=return] ldap # staff`, without what to do after a source. */
function sourcesIn(list: string): string[] {
  const [first, ...others] = list.split('#', 1)[0].split('[');
  const names = [first, ...others.map((part) => part.slice(part.indexOf(']') + 1))].join(' ');
  return names.split(/\s+/).filter(Boolean);
}

/**
 * Whether a group is the private group of a user, which the Linux distributions with a umask of `002` make for each one.
 * It has the number of the user, or in the account files the name of the user, and these files name nobody else in it:
 * no other member, and no other user whose main group it is. Users of a directory service (LDAP) are not in the files, so
 * a group with another number and another name is never one.
 *
 * @param isNumberEnough - Whether the number of the user tells it, or only the name that the files give it
 */
export function isPrivateGroup(gid: number, uid: number, { passwd, group }: Accounts, isNumberEnough = true): boolean {
  const users = fieldsOf(passwd).map(([name, , id, mainGroup]) => ({ name, uid: Number(id), gid: Number(mainGroup) }));
  const names = users.filter((user) => user.uid === uid).map(({ name }) => name);
  const groups = fieldsOf(group).filter(([, , id]) => Number(id) === gid);
  const isNamedAsUser = groups.length > 0 && groups.every(([name]) => names.includes(name));
  if (!isNamedAsUser && !(isNumberEnough && gid === uid)) return false;
  const members = groups.flatMap(([, , , listed = '']) => listed.split(',')).filter((name) => name.trim() !== '');
  return (
    members.every((name) => names.includes(name.trim())) && !users.some((user) => user.gid === gid && user.uid !== uid)
  );
}

/** The numbers that the account files give a group of this name. */
export function groupNumbers(name: string, { group }: Accounts): number[] {
  return fieldsOf(group)
    .filter(([listed]) => listed === name)
    .map(([, , id]) => Number(id));
}

/** What reads access control lists on Linux, from the package `acl`; not looked up in the folders of `PATH`. */
export const ACL_READER = '/usr/bin/getfacl';
/** An entry for a user or a group by its number, unlike those of the owner and the group of the file (`user::rwx`). */
const NAMED_ENTRY = /^(?:user|group):[^:]/m;

/**
 * The ones of `paths` whose group bits are the access of their group alone. With an access control list these bits are
 * the most that any of its entries allows, and another user can have such an entry. All lists are read by one command;
 * where it is missing or fails, no path is known to be one. On macOS a list is apart from the bits
 * ({@link pathsWithoutOtherWriters}).
 *
 * @param onUnread - Called when the lists could not be read
 */
export function pathsWithoutNamedEntries(paths: readonly string[], onUnread?: () => void): ReadonlySet<string> {
  if (process.platform === 'darwin') return new Set(paths);
  const withoutEntries = (answer: string): string[] | undefined => {
    // One list for each path, in their order, with an empty line after it
    const lists = answer.split('\n\n').filter((list) => list.trim() !== '');
    return lists.length === paths.length ? paths.filter((_path, at) => !NAMED_ENTRY.test(lists[at])) : undefined;
  };
  return pathsByLists(ACL_READER, ['-acnp', '--', ...paths], withoutEntries, onUnread);
}

/** What shows access control lists on macOS; not looked up in the folders of `PATH`. */
export const MAC_ACL_READER = '/bin/ls';
/** The line of a file, with a `+` where it has a list; it ends with the absolute path, and for a link the target. */
const MAC_FILE =
  /^([-dl])[-\w]{9}([+@]?) +\d+ (\S+(?: \S+)*) {2,}\S+(?: \S+)* {2,}\d+ [A-Z][a-z]{2} [ \d]\d [ \d:]{5} \//;
/** An entry of the list of the file above it, such as ` 0: group:everyone inherited deny delete`. */
const MAC_ENTRY = /^ (\d+): (.+) ((allow|deny) ([a-z_,]*))$/;
/** What follows the name in an inherited entry; a name can end with it too, an id (`ls -n`) cannot. */
const INHERITED = / inherited$/;
const INHERITED_BY_ID = /^[\dA-F-]{36} inherited$/;
/** The rights of `man chmod` that change nothing, and the words that say which new files inherit an entry. */
const MAC_READ_RIGHTS = new Set([
  ...['read', 'readattr', 'readextattr', 'readsecurity', 'list', 'search', 'execute'],
  ...['file_inherit', 'directory_inherit', 'limit_inherit', 'only_inherit'],
]);

interface MacEntry {
  /** The name or the id, with ` inherited` after that of an inherited entry. */
  who: string;
  /** Such as `allow write,append`. */
  access: string;
  /** Whether it allows more than to read. */
  isWriter: boolean;
}

interface MacList {
  owner: string;
  hasList: boolean;
  entries: MacEntry[];
}

/**
 * The ones of `paths` that no access control list of macOS lets somebody change beside root, the owners of `paths`, and a
 * trusted group. All lists are read by one command, and where an entry allows more than to read by a second one, which
 * shows ids for names: a name can hold the text of an entry. Where one fails, does not tell one list for each path, or
 * they differ in more than the names, no path is known to be one.
 *
 * @param isTrustedGroup - Whether nobody beside the owners is in the group of this name
 * @param onUnread - Called when the lists could not be read
 */
export function pathsWithoutOtherWriters(
  paths: readonly string[],
  isTrustedGroup: (name: string) => boolean,
  onUnread?: () => void,
): ReadonlySet<string> {
  const withoutWriters = (answer: string): string[] | undefined => {
    const byName = macLists(answer, paths);
    if (!byName) return undefined;
    const lists = [...byName.values()];
    if (!lists.some(({ entries }) => entries.some(({ isWriter }) => isWriter))) return [...paths];
    const byId = macLists(answerOf(MAC_ACL_READER, ['-ledn', '--', ...paths]), paths);
    if (!byId || withoutNames(byId) !== withoutNames(byName)) return undefined;
    const owners = new Set(['user:root', ...lists.map(({ owner }) => `user:${owner}`)]);
    const isTrusted = (name: string): boolean =>
      owners.has(name) || (name.startsWith('group:') && isTrustedGroup(name.slice('group:'.length)));
    return paths.filter((path) => {
      const ids = byId.get(path)?.entries ?? [];
      return byName.get(path)?.entries.every(({ who, isWriter }, at) => {
        const name = INHERITED_BY_ID.test(ids[at].who) ? who.replace(INHERITED, '') : who;
        return !isWriter || isTrusted(name);
      });
    });
  };
  return pathsByLists(MAC_ACL_READER, ['-led', '--', ...paths], withoutWriters, onUnread);
}

/** The paths in their order, each with what its entries allow and deny. */
function withoutNames(lists: ReadonlyMap<string, MacList>): string {
  return JSON.stringify([...lists].map(([path, { entries }]) => [path, entries.map(({ access }) => access)]));
}

/** The list of each of `paths` in what `ls -led` prints, in an order of its own; undefined when a line is unclear. */
function macLists(answer: string, paths: readonly string[]): Map<string, MacList> | undefined {
  const lists = new Map<string, MacList>();
  let current: MacList | undefined;
  for (const line of answer.replace(/\n$/, '').split('\n')) {
    const entry = MAC_ENTRY.exec(line);
    if (entry && current) {
      const [, at, who, access, effect, rights] = entry;
      if (Number(at) !== current.entries.length) return undefined;
      const isWriter = effect === 'allow' && rights.split(',').some((right) => !MAC_READ_RIGHTS.has(right));
      current.entries.push({ who, access, isWriter });
      continue;
    }
    const [, kind, sign, owner] = MAC_FILE.exec(line) ?? [];
    if (!owner) return undefined;
    const shown = line.slice(line.indexOf(' /') + 1);
    const named = paths.filter((path) => (kind === 'l' ? shown.startsWith(`${path} -> `) : shown === path));
    if (named.length !== 1 || lists.has(named[0])) return undefined;
    current = { owner, hasList: sign === '+', entries: [] };
    lists.set(named[0], current);
  }
  const isListHidden = [...lists.values()].some(({ hasList, entries }) => hasList && entries.length === 0);
  return lists.size === paths.length && !isListHidden ? lists : undefined;
}

/** The paths that `read` finds in the answer of a program for access control lists; none where it gives no clear one. */
function pathsByLists(
  program: string,
  args: string[],
  read: (answer: string) => string[] | undefined,
  onUnread?: () => void,
): ReadonlySet<string> {
  let found: string[] | undefined;
  try {
    found = read(answerOf(program, args));
  } catch {
    found = undefined;
  }
  if (!found) onUnread?.();
  return new Set(found);
}

function answerOf(program: string, args: string[]): string {
  return execFileSync(program, args, {
    encoding: 'utf8',
    // Variables of the caller, such as CLICOLOR_FORCE and POSIXLY_CORRECT, change what these programs print
    env: { LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5_000,
  });
}

/** The fields of each line that names an account. */
function fieldsOf(text: string): string[][] {
  return linesOf(text)
    .filter((line) => line.includes(':') && !line.startsWith('#'))
    .map((line) => line.split(':'));
}

function linesOf(text: string): string[] {
  return text.split('\n').map((line) => line.trim());
}
