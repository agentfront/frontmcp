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

/** What reads access control lists on Linux, from the package `acl`; not looked up in the folders of `PATH`. */
export const ACL_READER = '/usr/bin/getfacl';
/** An entry for a user or a group by its number, unlike those of the owner and the group of the file (`user::rwx`). */
const NAMED_ENTRY = /^(?:user|group):[^:]/m;

/**
 * The ones of `paths` whose group bits are the access of their group alone. With an access control list these bits are
 * the most that any of its entries allows, and another user can have such an entry. All lists are read by one command;
 * where it is missing or fails, no path is known to be one. On macOS a list is apart from the bits, which say nothing of
 * it for any file.
 *
 * @param onUnread - Called when the lists could not be read
 */
export function pathsWithoutNamedEntries(paths: readonly string[], onUnread?: () => void): ReadonlySet<string> {
  if (process.platform === 'darwin') return new Set(paths);
  try {
    const answer = execFileSync(ACL_READER, ['-acnp', '--', ...paths], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    });
    // One list for each path, in their order, with an empty line after it
    const lists = answer.split('\n\n').filter((list) => list.trim() !== '');
    if (lists.length === paths.length) return new Set(paths.filter((_path, at) => !NAMED_ENTRY.test(lists[at])));
  } catch {
    // The same as an answer that is not one list for each path
  }
  onUnread?.();
  return new Set();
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
