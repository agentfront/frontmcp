// A project's code that uses @frontmcp/storage-sqlite on node:sqlite, without better-sqlite3 (BC2-168).
import {
  loadBetterSqlite3,
  nodeSqlite,
  openDatabase,
  SqliteKvStore,
  type SqliteDatabase,
} from '@frontmcp/storage-sqlite';

export const used = [loadBetterSqlite3, nodeSqlite, openDatabase, SqliteKvStore];

export type Used = SqliteDatabase;
