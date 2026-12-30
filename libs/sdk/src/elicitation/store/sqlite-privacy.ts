import { dirname, lstat, realpath, stat } from '@frontmcp/utils';

import { findReplaceableDirectory } from '../../server/security/replaceable-directory';

const GROUP_OR_OTHER_ACCESS = 0o077;
const GROUP_OR_OTHER_WRITE = 0o022;
const MEMORY_PATH = ':memory:';

export interface SqliteFile {
  path?: string;
  encryption?: { secret: string };
}

/** Why a file is not one that only this process's user can read; undefined when it is. */
export async function otherUsersAccessTo(file: string): Promise<string | undefined> {
  const stats = await lstat(file);
  if (!stats.isFile()) return 'it is not a regular file';
  if (stats.uid !== process.getuid?.()) return `it belongs to another user (uid ${stats.uid})`;
  return stats.mode & GROUP_OR_OTHER_ACCESS ? 'the group or others can read it' : undefined;
}

/** Whether a SQLite store encrypts its values with a secret of its own. */
export function encryptsItself(sqlite: SqliteFile): boolean {
  return !!sqlite.encryption?.secret.trim();
}

/** Whether another user can create a file here, such as the `-wal` file that SQLite writes beside its own. */
async function takesFilesOfOthers(directory: string): Promise<boolean> {
  const { mode } = await stat(directory);
  return (mode & GROUP_OR_OTHER_WRITE) !== 0;
}

/** Whether only this process's user can read or replace an opened SQLite file. Windows has no modes that tell. */
export async function isOwnerOnlySqlite({ path }: SqliteFile): Promise<boolean> {
  if (!path) return false;
  if (path === MEMORY_PATH) return true;
  try {
    if (process.platform === 'win32' || (await otherUsersAccessTo(path))) return false;
    for (const directory of new Set([dirname(path), dirname(await realpath(path))])) {
      if ((await takesFilesOfOthers(directory)) || (await findReplaceableDirectory(directory))) return false;
    }
    return true;
  } catch {
    return false;
  }
}
