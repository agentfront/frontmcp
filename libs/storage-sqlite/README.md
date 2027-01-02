# @frontmcp/storage-sqlite

SQLite storage for FrontMCP: sessions, background tasks, pending elicitations and stream events in a local file, so they survive a restart without running Redis. Install it next to `@frontmcp/sdk` and set `@FrontMcp({ sqlite })`; the SDK loads it. Use it on one machine: local development, a single VM or container with a volume, a CLI or desktop server, or the `cli` task runner, whose worker processes share the file. When several machines must see the same state, use Redis instead: a SQLite file can't be shared across machines.

[![npm](https://img.shields.io/npm/v/@frontmcp/storage-sqlite.svg)](https://www.npmjs.com/package/@frontmcp/storage-sqlite) [![License](https://img.shields.io/npm/l/@frontmcp/storage-sqlite.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Install

```bash
npm install @frontmcp/storage-sqlite
```

Requires Node.js 24 or later. The stores run on Node's built-in `node:sqlite`, so the install builds no native module. `better-sqlite3` is an optional peer dependency: install it next to the package to run the stores on it instead (see [The SQLite library](#the-sqlite-library)):

```bash
npm install @frontmcp/storage-sqlite better-sqlite3
```

`better-sqlite3` is a native module that downloads or compiles its binary at install time, so install it on the platform the server runs on (in a Docker image, run `npm ci` inside the image). Up to 1.13 it came with the package: a regular dependency up to 1.13.1, and an optional dependency in 1.13.2, which every install still tried to build. The peer dependency `@frontmcp/lazy-zod` comes with `@frontmcp/sdk`.

`@frontmcp/sdk` loads this package only when a `sqlite` option is set, so importing the SDK never loads `better-sqlite3`. On Cloudflare Workers the stores run in a Durable Object, on its own SQLite database: see [In a Cloudflare Durable Object](#in-a-cloudflare-durable-object). Other V8-isolate runtimes have no SQLite; use Redis or Upstash there.

## Usage

Most servers never import this package. Point FrontMCP at a file and the SDK builds the stores:

```ts
import { App, FrontMcp } from '@frontmcp/sdk';

@App({ id: 'help-desk', name: 'Help Desk', tools: [] })
class HelpDeskApp {}

@FrontMcp({
  info: { name: 'help-desk', version: '1.0.0' },
  apps: [HelpDeskApp],
  sqlite: { path: './data/desk.sqlite' },
})
export default class Server {}
```

The top-level `sqlite` block backs sessions, background tasks and pending elicitations. Without `path`, the file is `<project>/dist/sessions.sqlite` outside production and `~/.<info.name>/sessions.sqlite` in production. `FRONTMCP_SQLITE_PATH` overrides both, and `path` too.

To give one subsystem its own file, set it there instead:

```ts
import { App, FrontMcp } from '@frontmcp/sdk';

@App({ id: 'help-desk', name: 'Help Desk', tools: [] })
class HelpDeskApp {}

@FrontMcp({
  info: { name: 'help-desk', version: '1.0.0' },
  apps: [HelpDeskApp],
  transport: { persistence: { sqlite: { path: './data/sessions.sqlite' } } },
  tasks: { enabled: true, runner: 'cli', sqlite: { path: './data/tasks.sqlite' } },
})
export default class Server {}
```

The `cli` task runner starts detached worker processes, so it needs a store they share: `tasks.sqlite`, a top-level `sqlite`, or `tasks.redis`. Its tasks count in the tools' `rateLimit` and `concurrency` and in the server's `throttle`, as inline calls do.

### Using a store directly

```ts
import { SqliteSessionStore } from '@frontmcp/storage-sqlite';

const store = new SqliteSessionStore({ path: './data/sessions.sqlite', defaultTtlMs: 3_600_000 });
await store.set('session-id', { userId: 'u1' }, 60 * 60_000); // TTL in milliseconds
const session = await store.get('session-id');
store.close();
```

## Stores

| Export                   | Backs                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `SqliteSessionStore`     | MCP transport sessions (`keyPrefix`, default `'mcp:session:'`; `defaultTtlMs`, default 1 hour)        |
| `SqliteTaskStore`        | Background tasks: status, outcome and cancellation                                                    |
| `SqliteElicitationStore` | Pending elicitation requests (`keyPrefix`, default `'mcp:elicit:'`)                                   |
| `SqliteEventStore`       | Stream events for Streamable HTTP resumption (`maxEvents`, default 10000; `ttlMs`, default 5 minutes) |
| `SqliteKvStore`          | A synchronous key/value store with TTL, which the stores above are built on                           |
| `SqliteStorageAdapter`   | The async `StorageAdapter` interface of `@frontmcp/utils` over the same file (no publish/subscribe)   |

`SqliteStorageAdapter.keys(pattern)` and `SqliteKvStore.keys(pattern)` match letter case, as the memory and Redis storages do: `keys('session:*')` does not return `Session:1`. Up to 1.12.0 they ignored ASCII case, because they searched with SQL `LIKE`, and an adapter pattern lost its backslashes. In an adapter pattern a backslash makes the next character literal, as in the other storages, so `escapeGlob()` output finds the same keys everywhere; in 1.12.1 a backslash was matched as itself.

The package also exports `openDatabase` and `withBusyRetry` (helpers for opening a file and retrying on `SQLITE_BUSY`), `useSqliteDriver`, `nodeSqlite` and `durableObjectSqlite` (a SQLite other than `better-sqlite3`, [below](#the-sqlite-library)), `deriveEncryptionKey`, `encryptValue`, `decryptValue` and `SqliteDecryptionError`, and `sqliteStorageOptionsSchema`, the Zod schema for the options below.

## Options

Every store takes these options, and so do `@FrontMcp`'s `sqlite`, `transport.persistence.sqlite` and `tasks.sqlite`:

| Option                 | Default  | Notes                                                                                                                          |
| ---------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `path`                 | required | The database file. Its folder is created if it's missing. Optional in `@FrontMcp({ sqlite })`, as above                        |
| `encryption`           | none     | `{ secret, earlierValues }`: encrypt every stored value with AES-256-GCM, with a key derived from `secret`. Keys stay readable |
| `walMode`              | `true`   | SQLite's write-ahead log, for readers that don't wait for writers                                                              |
| `ttlCleanupIntervalMs` | `60000`  | How often expired entries are deleted                                                                                          |
| `busyTimeoutMs`        | `5000`   | How long a write waits for a lock another process holds before it fails with `SQLITE_BUSY`                                     |

A lost `encryption.secret` loses the data, and a changed one makes stored values unreadable (`SqliteDecryptionError`).

An encrypted value opens only in the row it was written to. A version before 2.0.0 did not bind values to their rows, so
a value it wrote does not open (`SqliteEarlierValueError`). To keep such values, start once with
`encryption: { secret, earlierValues: 'rewrite' }`: each store binds its values when it opens the file and logs how many.
Then remove the option, since it accepts a value of the earlier form in whatever row it finds it.

## Operational notes

- **Back up the file.** It's an ordinary SQLite database: copy it, or use `sqlite3 .backup`.
- **Write-ahead logging adds two files** next to it, `-wal` and `-shm`. Copy all three, or checkpoint first.
- **One writer at a time.** Several processes can read the file; writes wait for each other, up to `busyTimeoutMs`.

## File permissions

A store creates the folders of its database with mode 0700 and the database file with mode 0600 before the library opens it, and SQLite gives the WAL, SHM and journal files the database's mode, so other accounts of the machine can't read them. An existing database (or WAL, SHM or journal file) the process's user owns loses the access of its group and of others when a store opens it; a file another user owns, a symbolic link and an existing folder are left as they are. Up to 1.13 they were created with the process umask (usually 0755 and 0644).

## The SQLite library

The stores open their files with Node's built-in `node:sqlite`, unless `better-sqlite3` is installed: then they open them with it. Both write the same SQLite file, so the runs, leases and sessions in it stay where they are. Every store uses the library this picks: the sessions, tasks, elicitations and events of `@FrontMcp({ sqlite })`, `jobs.store.sqlite`, the duty and worker leases in `~/.frontmcp/duties.sqlite`, and the start lock of `runShared()`. To pick one yourself:

- **`better-sqlite3` is loaded only from the application's own install**: the `node_modules` folder this package is installed in, or a folder no other user owns or can write to, up to the filesystem root. A copy Node finds elsewhere above the application is not loaded: the stores use `node:sqlite` with one warning, and `FRONTMCP_SQLITE_DRIVER=better-sqlite3` fails to open a store.
- **`FRONTMCP_SQLITE_DRIVER=node:sqlite`** opens every file with `node:sqlite`, even with `better-sqlite3` installed, in this process and in the processes it starts (job and task workers inherit it). `FRONTMCP_SQLITE_DRIVER=better-sqlite3` requires `better-sqlite3`, with no fallback: without it, opening a store fails with an error that says to install it. Any other value fails with an error that names both.
- **`useSqliteDriver(nodeSqlite())`**, before the server is created, does the same in code. Job and task workers run the server's entry again, so they call it too.

```ts
import { nodeSqlite, useSqliteDriver } from '@frontmcp/storage-sqlite';

useSqliteDriver(nodeSqlite());
```

So a CLI published to npm installs and runs without a native build: it depends on `@frontmcp/storage-sqlite` alone and its stores use `node:sqlite`. A server that wants `better-sqlite3` lists it in its own dependencies. `frontmcp install` installs it next to the app's bundle when the project lists it in `dependencies` (or `optionalDependencies`, as optional) or the build lists it in `build.dependencies.nativeAddons`, so the installed app keeps running on it; otherwise the installed app runs on `node:sqlite`.

- **Processes can use different libraries on one file**: one server on `better-sqlite3` and a CLI on `node:sqlite` wait for each other's locks. In one process, open a file with one library only: two SQLite libraries in one process don't see each other's locks.
- **`getDatabase()` and `openDatabase()` are typed `SqliteDatabase`**, so the package's types need no `better-sqlite3` (BC2-168). On `better-sqlite3` the database is its `Database`, which a cast reaches (`store.getDatabase() as Database.Database`); on `node:sqlite` it has the members of `SqliteDatabase` only (no `pluck()`, `iterate()`, `backup()` or `function()`). Its errors carry `code: 'ERR_SQLITE_ERROR'` and SQLite's extended result code in `errcode`, where `better-sqlite3`'s carry `code: 'SQLITE_BUSY'` and the like; `isBusyError()` reads both.

## In a Cloudflare Durable Object

A Durable Object with SQLite storage has its own database, and the stores can run on it instead of `better-sqlite3`, which is a native module and doesn't load on Workers. Import this package in the Worker, hand it to the SDK, and set the driver in the Durable Object's constructor, before the server is created:

```ts
import { DurableObject } from 'cloudflare:workers';

import { FrontMcpInstance, registerOptionalModule } from '@frontmcp/sdk';
import * as storageSqlite from '@frontmcp/storage-sqlite';

registerOptionalModule('@frontmcp/storage-sqlite', storageSqlite);

export class HelpDeskServer extends DurableObject {
  private readonly handler: ReturnType<typeof FrontMcpInstance.createFetchHandler>;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    storageSqlite.useSqliteDriver(storageSqlite.durableObjectSqlite(ctx.storage));
    this.handler = FrontMcpInstance.createFetchHandler({
      info: { name: 'help-desk', version: '1.0.0' },
      apps: [HelpDeskApp],
      auth: { mode: 'public' }, // open to anyone
      events: { store: { sqlite: { path: 'help-desk.sqlite' } } },
    });
  }

  async fetch(request: Request): Promise<Response> {
    return (await this.handler)(request, this.ctx, this.env);
  }
}
```

- **`registerOptionalModule()`** gives the SDK the package from the Worker's bundle: on Workers, `require()` can't reach a bundled module.
- **`useSqliteDriver(durableObjectSqlite(ctx.storage))`** makes every store open the Durable Object's database. `createFetchHandler()` builds the server on its first request, so the constructor is early enough. Each instance of the Durable Object sets its own driver, and a store never gets a connection that an earlier instance opened.
- **One instance per isolate.** The driver is set for the whole isolate, so use it in a Durable Object class that has one instance (one id, as `idFromName('main')`). Instances with different ids can share an isolate, and each server opens its stores on its first request: the storage set last then opens every instance's stores, Cloudflare refuses the I/O (`Cannot perform I/O on behalf of a different Durable Object`), and the other instances' servers don't start.
- **Every `path` is the same database**, the Durable Object's one. The option only names it, and no file or folder is created.
- **Writes run in `ctx.storage.transactionSync()`**, and `walMode` and `busyTimeoutMs` do nothing: a Durable Object has one connection and refuses both pragmas.

`useSqliteDriver()` takes any function from a path to a database with the part of `better-sqlite3`'s `Database` the stores call (the `SqliteDriver` and `SqliteDatabase` types), and `useSqliteDriver(undefined)` goes back to the default: `better-sqlite3`, or `node:sqlite` without it. `currentSqliteDriver()` returns the driver that is set, if any; on an edge runtime the SDK opens a `sqlite` store only when one is.

## Docs

- [SQLite](https://frontmcp.dev/reference/deployment/sqlite): the `sqlite` option, where the file goes, what's stored, locking and encryption
- [Redis](https://frontmcp.dev/reference/deployment/redis): the store to use when several machines share state
- [Background tasks](https://frontmcp.dev/reference/server/tasks): task runners and their stores

## Related packages

- [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk): the framework that loads this package for its `sqlite` options
- [`@frontmcp/utils`](https://www.npmjs.com/package/@frontmcp/utils): the `StorageAdapter` interface `SqliteStorageAdapter` implements, and the other storage backends

## Contributing

Source: [`libs/storage-sqlite`](https://github.com/agentfront/frontmcp/tree/main/libs/storage-sqlite). Issues and pull requests are welcome; see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
