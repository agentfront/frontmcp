/**
 * The public database members are typed `SqliteDatabase`, declared in this package, so that its declarations resolve
 * without better-sqlite3, an optional peer (BC2-168). The type assertions below fail `nx typecheck storage-sqlite`
 * when better-sqlite3's types stop fitting the local ones; a cast narrows a database back to better-sqlite3's.
 */
import type Database from 'better-sqlite3';

import { loadBetterSqlite3, type BetterSqlite3Constructor } from '../better-sqlite3-loader';
import { openDatabase } from '../open-database';
import { acquireConnection } from '../sqlite-connection';
import type { SqliteDatabase } from '../sqlite-driver';
import { SqliteEventStore } from '../sqlite-event.store';
import { SqliteKvStore } from '../sqlite-kv.store';
import { SqliteTaskStore } from '../sqlite-task.store';

type AssertTrue<T extends true> = T;
type Assignable<From, To> = [From] extends [To] ? true : false;

type _DatabaseIsOne = AssertTrue<Assignable<Database.Database, SqliteDatabase>>;
type _ConstructorIsOne = AssertTrue<Assignable<typeof Database, BetterSqlite3Constructor>>;

const IN_MEMORY = { path: ':memory:', ttlCleanupIntervalMs: 0 };

describe('the public database members, typed SqliteDatabase', () => {
  it('openDatabase() returns a better-sqlite3 database, which a cast narrows back to', () => {
    const database = openDatabase(':memory:', 'Test') as Database.Database;

    expect(database.prepare('SELECT 1').pluck().get()).toBe(1);
    database.close();
  });

  it('SqliteConnection#db and loadBetterSqlite3() are better-sqlite3 ones', () => {
    const connection = acquireConnection(':memory:', 'Test');

    expect(connection.db).toBeInstanceOf(loadBetterSqlite3());
    expect([...(connection.db as Database.Database).prepare('SELECT 1 AS one').iterate()]).toEqual([{ one: 1 }]);
    connection.release();
  });

  it("the stores' getDatabase() returns a better-sqlite3 database", async () => {
    const kv = new SqliteKvStore(IN_MEMORY);
    const events = new SqliteEventStore(IN_MEMORY);
    const tasks = new SqliteTaskStore(IN_MEMORY);

    for (const store of [kv, events, tasks]) {
      const database = store.getDatabase() as Database.Database;
      expect(database.prepare('SELECT ?').pluck().bind(2).get()).toBe(2);
    }
    kv.close();
    events.close();
    await tasks.destroy();
  });
});
