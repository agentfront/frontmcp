---
name: setup-sqlite
description: Configure SQLite for local deployments, shared by the processes on one machine, with WAL mode and optional encryption
---

# Configure SQLite for Local and Single-Instance Deployments

## When to Use This Skill

### Must Use

- Your FrontMCP server runs on one machine with local persistent storage (CLI tools, unix-socket daemons)
- Several processes on one machine (a server per agent or terminal) share state, counters or locks
- You need session or key-value storage for local development without running external services
- Your deployment target is a single-process Node.js server on a machine with a local filesystem

### Recommended

- You are building a CLI tool or local-only MCP server that will never be horizontally scaled
- Local development when running a Redis container is unnecessary overhead
- Projects that store session data, credentials, or counters on a single host

### Skip When

- Deploying to serverless (Vercel, Lambda) where there is no persistent local filesystem -- use `setup-redis` instead. On Cloudflare Workers the stores run in a Durable Object: see [In a Cloudflare Durable Object](#in-a-cloudflare-durable-object)
- Running server instances on more than one machine (behind a load balancer) -- use `setup-redis` instead
- You need pub/sub for resource subscriptions or real-time event distribution -- use `setup-redis` instead

> **Decision:** Use SQLite for storage on one machine, including several processes sharing a file; switch to `setup-redis` for several machines or serverless deployments. In a Cloudflare Durable Object the stores run on the object's own SQLite database.

## Step 1 -- Install the Package

```bash
yarn add @frontmcp/storage-sqlite
```

The stores run on Node's built-in `node:sqlite` (Node 24), so the install builds no native module. `better-sqlite3` is an optional peer dependency of `@frontmcp/storage-sqlite`: add it to run the stores on it instead (see [The SQLite library](#the-sqlite-library)):

```bash
yarn add @frontmcp/storage-sqlite better-sqlite3
```

It is a native module that downloads or compiles its binary during installation. Up to 1.13 it came with `@frontmcp/storage-sqlite` (an optional dependency in 1.13.2, a regular one before), so every install built it; see [Upgrading to 1.14](#upgrading-to-114). Add `@types/better-sqlite3` to `devDependencies` only if your code calls `better-sqlite3` itself.

If you add `better-sqlite3` and its build fails:

- **macOS**: Install Xcode Command Line Tools: `xcode-select --install`
- **Linux (Debian/Ubuntu)**: `sudo apt-get install build-essential python3`
- **Linux (Alpine)**: `apk add build-base python3`
- **Windows**: Install Visual Studio Build Tools with the "Desktop development with C++" workload

Verify the native module opens a database, if you want it (loading the package alone does not load its binary):

```bash
node -e "new (require('better-sqlite3'))(':memory:').close()"
```

No output means success. `Cannot find module 'better-sqlite3'` means it is not installed, and the stores use `node:sqlite`, the default. Any other error means `better-sqlite3` is installed but its native binary is missing or broken (built for another Node version, for example): the stores do not fall back then, and opening the database fails. Repair the install (`npm rebuild better-sqlite3`), or set `FRONTMCP_SQLITE_DRIVER=node:sqlite`, which opens every file with `node:sqlite` without loading `better-sqlite3`.

## Step 2 -- Configure the FrontMCP Server

The `sqlite` field in the `@FrontMcp` decorator accepts a `SqliteOptionsInput` object with the following shape:

```typescript
interface SqliteOptionsInput {
  /**
   * Path to the .sqlite database file. **Optional** — when omitted the SDK
   * picks a sensible default at startup:
   *   - dev + node + non-CLI → `<projectRoot>/dist/sessions.sqlite`
   *   - prod OR CLI mode    → `~/.{info.name}/sessions.sqlite`
   * Set this to override either default (e.g. `./.data/sessions.sqlite`).
   */
  path?: string;

  /** Enable WAL mode for better read concurrency (default: true) */
  walMode?: boolean;

  /** At-rest encryption of the values (optional). Keys are stored as written. */
  encryption?: {
    /** Secret key material for AES-256-GCM encryption via HKDF-SHA256 */
    secret: string;
  };

  /** Interval in ms for purging expired keys (default: 60000) */
  ttlCleanupIntervalMs?: number;

  /** Ms to wait for a lock held by another process before SQLITE_BUSY (default: 5000) */
  busyTimeoutMs?: number;
}
```

### Default-path policy (issue #401)

If you set `sqlite: {}` without a `path`, the SDK resolves it as follows:

| Environment                                              | Resolved path                        |
| -------------------------------------------------------- | ------------------------------------ |
| `frontmcp dev` (NODE_ENV=development, node, no CLI mode) | `<projectRoot>/dist/sessions.sqlite` |
| Built CLI binary (`cliMode`)                             | `~/.{info.name}/sessions.sqlite`     |
| Production node server (`NODE_ENV=production`)           | `~/.{info.name}/sessions.sqlite`     |

The home-directory namespace is **derived from your `info.name`**, so two
frontmcp apps from different projects never share the same database
(e.g. `my-server` → `~/.my-server/sessions.sqlite`,
`other-app` → `~/.other-app/sessions.sqlite`). If `info.name` is unset or
sanitization strips it to empty, the fallback is `~/.frontmcp/`.

The SDK also `mkdir -p`'s the parent directory at startup, so you don't
need to pre-create it. The folders it creates are the owner's only (0700),
and the stores create the database file the same way (0600), so its WAL and
SHM files are too; see [File permissions](#file-permissions). The resolved
path is logged at INFO level:

```text
[FrontMcp] No `sqlite.path` set — using default { path: '/Users/you/.my-server/sessions.sqlite' }
```

### Basic SQLite setup

Update the `@FrontMcp` decorator in `src/main.ts`:

```typescript
import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'my-cli-server', version: '0.1.0' },
  apps: [/* ... */],
  sqlite: {
    path: '~/.frontmcp/data/sessions.sqlite',
    walMode: true,
  },
})
export default class Server {}
```

Configuration reference:

| Option                 | Type                 | Default     | Description                                                                                                                                                                      |
| ---------------------- | -------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`                 | `string`             | (optional)  | Absolute or `~`-prefixed path to the `.sqlite` file. Auto-resolved when omitted — see the default-path policy below.                                                             |
| `walMode`              | `boolean`            | `true`      | Enable WAL mode for better read concurrency                                                                                                                                      |
| `busyTimeoutMs`        | `number`             | `5000`      | How long a connection waits on a lock held by another process before `SQLITE_BUSY`. Set before WAL and table creation, so two processes starting on one file wait for each other |
| `encryption`           | `{ secret: string }` | `undefined` | AES-256-GCM encryption of the values at rest; the keys are stored as written                                                                                                     |
| `ttlCleanupIntervalMs` | `number`             | `60000`     | Interval for purging expired keys (milliseconds)                                                                                                                                 |

### With at-rest encryption

Encryption seals each value. The keys, the names of the rows, are stored as written, since a lookup needs them: whoever can read the file (a backup, a copy of the home folder) can list them. FrontMCP's auth stores keep no code or token in a key: `auth.tokenStorage` names the rows of authorization codes, pending authorizations and refresh tokens by a keyed hash of the value (see `configure-auth`), and keeps no code or refresh token in their values either, so the rows 1.14 writes hold none; up to 1.13 it named them by the code or token itself and kept it in the value (see [Upgrading to 1.14](#upgrading-to-114)). The upgrade does not scrub a file 1.13 wrote, or its backups: its rows stay until their TTL ends and the cleanup purges them, and even then their bytes can remain in free pages of the file until SQLite reuses them (`VACUUM` rewrites the file without them). Keys your own code writes to the file are stored as you write them: don't put a secret in one.

To encrypt the values of a database that holds session data, tokens or credentials:

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '0.1.0' },
  apps: [/* ... */],
  sqlite: {
    path: '~/.frontmcp/data/sessions.sqlite',
    walMode: true,
    encryption: {
      secret: process.env['SQLITE_ENCRYPTION_SECRET']!,
    },
  },
})
export default class Server {}
```

Reading a value written under a different secret throws `SqliteDecryptionError` (code `SQLITE_DECRYPTION_FAILED`) whose message names the secret as the likely cause; restore the original secret or delete the database file.

The encryption uses HKDF-SHA256 for key derivation and AES-256-GCM for value encryption. Each value is bound to its row (the key and the expiry), so a value that was copied to another row, or whose expiry was changed outside the store, throws the same error. Values written by 1.x are still read, and are bound by their next write. Update every process that shares the file together: 1.x does not read what 2.0 writes. The secret should be at least 32 characters. Store it in environment variables, never in source code. In `auth.tokenStorage: { sqlite: { encryption } }`, the same secret also keys the hash the authorization rows are named by, so keep it for as long as the file is in use.

### For a unix-socket daemon

```typescript
@FrontMcp({
  info: { name: 'frontmcp-daemon', version: '0.1.0' },
  apps: [/* ... */],
  sqlite: {
    path: '/var/lib/frontmcp/daemon.sqlite',
    walMode: true,
  },
  transport: {
    protocol: 'modern', // 'modern' preset enables streamable HTTP + strict sessions
  },
  http: {
    unixSocket: '/tmp/frontmcp.sock',
  },
})
export default class Server {}
```

### With custom TTL cleanup interval

For high-throughput servers with many short-lived sessions, reduce the cleanup interval:

```typescript
sqlite: {
  path: '~/.frontmcp/data/sessions.sqlite',
  walMode: true,
  ttlCleanupIntervalMs: 15000,  // purge expired keys every 15 seconds
},
```

## Step 3 -- Journal Mode, Busy Timeout and Several Processes

WAL (Write-Ahead Logging) mode is enabled by default (`walMode: true`) and is strongly recommended. It provides:

- Concurrent readers do not block writers
- Writers do not block readers
- Better performance for read-heavy workloads (typical for MCP session lookups)

WAL mode creates two additional files alongside the database:

```text
sessions.sqlite       # main database
sessions.sqlite-wal   # write-ahead log
sessions.sqlite-shm   # shared memory index
```

All three files must be on the same filesystem. Do not place the database on a network mount (NFS, SMB) when using WAL mode.

To disable WAL mode (only if you have a specific reason, such as a filesystem that does not support shared memory):

```typescript
sqlite: {
  path: '~/.frontmcp/data/sessions.sqlite',
  walMode: false,
},
```

### Choosing a journal mode

| Mode                                | Readers and the writer                                                                   | Files                                                                                                  | Use it for                                                                |
| ----------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| WAL (`walMode: true`, default)      | Readers never wait for the writer, and the writer never waits for readers                | `-wal` and `-shm` beside the database while it is open; back it up with `VACUUM INTO`, not a file copy | Almost everything, and any file several processes write to                |
| Rollback journal (`walMode: false`) | The writer waits for readers to finish before it commits; readers wait during the commit | A `-journal` file only while a write commits                                                           | Mostly-read files with rare writes, or a filesystem without shared memory |

WAL needs a local filesystem: never put a WAL database on NFS, SMB or another network mount. A file once switched to WAL stays in WAL for every process that opens it, so `walMode: false` on one process does not switch it back.

### Several processes on one file

Any number of processes on one machine can open the same file. SQLite lets one process write at a time; FrontMCP keeps that cheap:

- **One connection per file per process.** The stores a process opens on one file (sessions, tasks, elicitation, events, job runs, and your own SQLite storage) share a single connection, so a process never waits on its own lock. With a driver set by `useSqliteDriver()`, a connection is shared only among the stores that driver opened.
- **Short, atomic writes.** Each write is one short `BEGIN IMMEDIATE` transaction. A conditional set (`ifNotExists`/`ifExists`), `incr`, `deleteIfEquals`, `expireIfEquals`, `setIfEquals` (compare-and-set) and `setIfAbsent` (insert-if-absent, resolving to whether it stored) read and write in that one transaction, so counters stay exact and an NX lock has one holder across processes. `setIfEquals(key, expected, value, { ttlSeconds })` (`CompareAndSetOptions`) sets the new value's expiry in the same step; without `ttlSeconds` the key keeps no expiry afterwards, like a plain `set`, on every store that has it.
- **Hearing the other processes.** SQLite has no pub/sub: `createChangeFeed(storage)` from `@frontmcp/utils` checks `PRAGMA data_version` (`storage.root.dataVersion()`) every `pollIntervalMs` (250) and reads its topics' counters only when another process wrote the file. A topic that ends (one per persistent question, say) is published with `feed.publish(topic, { ttlSeconds })`, so its counter expires instead of staying in the file. Materialized resources (`resourceStore()` on SQLite, see `create-resource`) use it to send `notifications/resources/updated` when another process writes.
- **Waiting without blocking.** Operations through `createStorage({ type: 'sqlite' })`, `sqliteStorageProvider()` or `SqliteStorageAdapter` run one at a time per process and wait for another process's lock on a timer, so the event loop keeps running; `disconnect()` lets the operations already called finish first. The periodic sweeps of expired keys and events wait the same way. The built-in session, task, elicitation and event stores' own reads and writes still wait synchronously, for at most `busyTimeoutMs`.

### Busy timeout

`busyTimeoutMs` (default `5000`) is how long an operation waits for another process's write lock before it fails with `SQLITE_BUSY`. The wait counts from the call, so while the lock stays held every queued operation fails within `busyTimeoutMs` of its call, not one timeout after another; it restarts each time an earlier operation in the queue gets the lock. Writes hold the lock for one short transaction, so the default covers many writer processes. Raise it when processes hold the lock longer (bulk imports, long transactions) or when dozens of processes write at once; lower it for an interactive tool that should fail fast. When several stores in one process open a file with different values, the longest applies.

## Step 4 -- How the SDK Builds the SQLite Session Store

You do not call any factory yourself. The SDK constructs the SQLite session store internally from the `sqlite` field on the `@FrontMcp` decorator. The framework handles:

- Lazy-loading `@frontmcp/storage-sqlite` to avoid bundling native modules when not used
- WAL mode pragma configuration
- TTL cleanup interval setup for automatic key expiration
- Creating the database file and parent directories if they do not exist

### How the wiring works (issue #401)

Top-level `sqlite` is treated by the SDK as the **default SQLite backend** for
these subsystems, unless a top-level `redis` comes first:

| Subsystem                     | Default source     | Override                           | Keep it in memory                                    |
| ----------------------------- | ------------------ | ---------------------------------- | ---------------------------------------------------- |
| Transport session persistence | top-level `sqlite` | `transport.persistence.sqlite`     | `transport.persistence: false`                       |
| Background task store         | top-level `sqlite` | `tasks.sqlite` or `tasks.redis`    | `tasks.store: false`                                 |
| Elicitation store             | top-level `sqlite` | `elicitation.redis`                | `elicitation.store: false`                           |
| Persistent questions          | top-level `sqlite` | `elicitation.persistent.storage`   | `elicitation.persistent.storage: { type: 'memory' }` |
| Job runs                      | top-level `sqlite` | `jobs.store` (any of its stores)   | `jobs.store: false`                                  |
| Accepted signed requests      | top-level `sqlite` | `jobs.store` (`sqlite` or `redis`) | --                                                   |
| Used DPoP proofs              | top-level `sqlite` | `jobs.store` (`sqlite` or `redis`) | --                                                   |

If you want different files per subsystem, set the subsystem's own backend — it
takes precedence over the top-level one. To keep one subsystem in memory while
the others use the file, set its switch from the last column; `store: false`
takes no `redis` or `sqlite` of its own beside it, and any other value than
`false` stops startup. To disable a subsystem, set its `enabled: false`.
Accepted signed requests are those to webhook workflows, webhook channels with
`auth: { type: 'hmac' }` and the events publish endpoint. They go to an
`events.store` or `auth.tokenStorage` on Redis, when the server has one, before
any SQLite file: several machines share it. The SQLite of `events.store` holds
them when neither `jobs.store` nor the top level has one. Used DPoP proofs
(`auth.dpop`) go to the same store, or to the `auth.tokenStorage` of `local` and
`remote` mode when it is not in memory: one write for each request that brings one.

The generated CLI (`frontmcp build --target cli`) reads the `tasks` options too,
and runs tasks only on a store its invocations share: with `tasks.store: false`
it runs none. Up to 1.10 it ignored every `tasks` option: it ran tasks only
with a top-level `sqlite` or `redis`, and kept them there. It validates the
top-level `sqlite` and `jobs` as the server does; up to 1.10 it took an empty
`sqlite.path` in a config object for the default path, and kept its tasks
unencrypted on a missing `encryption.secret`.

In the browser build (`create()` in a page), every subsystem or plugin store
that would open SQLite or Redis, its own or the top-level one, stops startup
with one `BrowserStoreUnavailableError` (`BROWSER_STORE_UNAVAILABLE`), which
names each store's switch: a browser has no file system and no TCP socket.
Leave `sqlite` and `redis` out of the browser build's config, or set the
switches. `sqliteStorageProvider()` is refused when its provider is built, with
the same error inside the provider's `ProviderConstructionError`. A build
(`frontmcp build`) reads the server without opening it, so the build writes no
file; up to 1.10 it did.

If you set the top-level `sqlite` block but disable every consuming subsystem,
the SDK emits a WARN at startup so the no-op doesn't go silent:

```text
[FrontMcp] Top-level `sqlite` config was provided but no subsystem consumes it ...
```

`createSqliteSessionStore` lives in
`libs/sdk/src/auth/session/index.ts` for the framework's own wiring, but
it is **not** re-exported from `@frontmcp/sdk`'s public entrypoint and
there is no `@frontmcp/sdk/auth/session` subpath export. End-user code
should rely on the decorator path (top-level `sqlite: {...}` on
`@FrontMcp`) — same guidance as
[`configure-session`](../../frontmcp-config/references/configure-session.md):
the SDK constructs the session store; user code does not.

If you need to share the same SQLite config in another part of your code, declare it once and reuse it:

```typescript
import 'reflect-metadata';

import { FrontMcp, type SqliteOptionsInput } from '@frontmcp/sdk';

const sqlite: SqliteOptionsInput = {
  path: '~/.frontmcp/data/sessions.sqlite',
  walMode: true,
  encryption: { secret: process.env['SQLITE_ENCRYPTION_SECRET']! },
};

@FrontMcp({
  info: { name: 'my-server', version: '0.1.0' },
  apps: [/* ... */],
  sqlite,
})
export default class Server {}
```

An encrypted value opens only in the row it was written to. Values that a version before 2.0.0 wrote are bound to no row
and do not open: sessions start again, and connected credentials, refresh tokens, jobs or remembered entries are refused
with an error that names the option. To keep them, start once with
`encryption: { secret, earlierValues: 'rewrite' }`, see `rewrote <n> values` in the log, then remove `earlierValues`.

## Step 5 -- SQLite Storage in Your Own Code

The same file can hold your own keys, counters and locks. Install `@frontmcp/storage-sqlite`, then either register a provider and read it in tools:

```typescript
import { FrontMcp, sqliteStorageProvider, SqliteStorageToken, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'count_visit', description: 'Count a visit across every process on this machine', inputSchema: {} })
class CountVisitTool extends ToolContext {
  async execute() {
    const storage = this.get(SqliteStorageToken);
    return { visits: await storage.incr('visits') };
  }
}

@FrontMcp({
  info: { name: 'my-server', version: '0.1.0' },
  apps: [/* ... */],
  providers: [sqliteStorageProvider({ path: '/var/lib/my-server/app.sqlite', prefix: 'app:' })],
})
export default class Server {}
```

or create the storage yourself:

```typescript
import { createStorage } from '@frontmcp/utils';

const storage = await createStorage({
  type: 'sqlite',
  sqlite: { path: '/var/lib/my-server/app.sqlite' },
  fallback: 'error', // a lock in process memory would not be shared
});
await storage.set('lock:reindex', process.pid.toString(), { ifNotExists: true, ttlSeconds: 60 });
```

| Option (`sqliteStorageProvider` / `createStorage`'s `sqlite`) | Default              | Description                                                       |
| ------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------- |
| `path`                                                        | (required)           | The database file; its directory is created if missing            |
| `walMode`                                                     | `true`               | See [Choosing a journal mode](#choosing-a-journal-mode)           |
| `busyTimeoutMs`                                               | `5000`               | See [Busy timeout](#busy-timeout)                                 |
| `ttlCleanupIntervalMs`                                        | `60000`              | How often expired keys are purged; `0` turns the sweep off        |
| `encryption`                                                  | `undefined`          | `{ secret }` encrypts values at rest (AES-256-GCM), not keys      |
| `prefix` (provider only)                                      | `''`                 | Prefix for every key the storage reads and writes                 |
| `provide` (provider only)                                     | `SqliteStorageToken` | Register under another token to hold more than one SQLite storage |

`storage.keys(pattern)` matches letter case, as the memory and Redis storages do: `keys('session:*')` does not return `Session:1`. Up to 1.12.0 the SQLite storage ignored ASCII case there, because it searched with SQL `LIKE`; a caller that relied on it has to search for each spelling. A backslash in the pattern makes the next character literal, as in the other storages, so `escapeGlob()` output finds the same keys in SQLite as in memory or Redis.

The provider opens the file at boot, fails the boot on an invalid option or a missing `@frontmcp/storage-sqlite` (it never falls back to memory), and disconnects at shutdown; it works in `createContainer()` scripts too. `createStorage` throws `StorageConfigError` for an invalid `sqlite` block whatever its `fallback`; with `fallback: 'memory'` (the default outside production) a missing package falls back to memory with a warning, as the other backends do. The same `{ type: 'sqlite', sqlite: { path } }` works for `throttle.storage` and for plugins that take a `StorageConfig`. SQLite storage has no pub/sub.

## Step 6 -- Environment Variables

Add to your `.env` file:

```env
# SQLite storage
SQLITE_DB_PATH=~/.frontmcp/data/sessions.sqlite

# Encryption (optional, at least 32 characters)
# SQLITE_ENCRYPTION_SECRET=your-secret-key-at-least-32-chars-long
```

Confirm `.env` is in `.gitignore`. Never commit credentials.

## Step 7 -- Verify the Setup

Start the server:

```bash
frontmcp dev
```

Check the logs for SQLite initialization:

```text
[SessionStoreFactory] Creating SQLite session store
```

Verify the database file was created:

```bash
ls -la ~/.frontmcp/data/sessions.sqlite
```

If WAL mode is enabled, you should also see:

```bash
ls -la ~/.frontmcp/data/sessions.sqlite-wal
ls -la ~/.frontmcp/data/sessions.sqlite-shm
```

Inspect the database contents (after at least one session is created):

```bash
sqlite3 ~/.frontmcp/data/sessions.sqlite ".tables"
sqlite3 ~/.frontmcp/data/sessions.sqlite "SELECT key FROM kv LIMIT 5;"
```

## File permissions

The database holds session records, the messages kept for stream resumption, task inputs and results, job runs and tokens, so other accounts of the machine get no access to it. Every SQLite store, the job store (`jobs.store.sqlite`) and `frontmcp install`'s data folder (`~/.frontmcp/data/<app>`) create the folders they need with mode 0700 and the database file with mode 0600 before the library opens it; SQLite gives the WAL, SHM and journal files the mode of the database. An existing database, WAL, SHM or journal file that the server's user owns loses the access of its group and of others when a store opens it; one another user owns, or a symbolic link, is left as it is. A folder that already exists keeps its mode. Up to 1.13 the folders and the file were created with the process umask, usually 0755 and 0644.

A tool that reads the database as another user (a backup job, a dashboard) runs as the server's user, or is given access again after the store opened it. To keep values unreadable even to whoever can read the file, set `encryption.secret` (see [With at-rest encryption](#with-at-rest-encryption)).

## The SQLite library

The stores open their files with Node's built-in `node:sqlite`, unless `better-sqlite3` is installed: then they open them with it. Both write the same SQLite file, so nothing in it is lost when the library changes. Every SQLite store uses the library this picks: the sessions, tasks, elicitations and events of `sqlite`, `jobs.store.sqlite`, the duty and worker leases in `~/.frontmcp/duties.sqlite`, and the start lock of `runShared()`.

- **`better-sqlite3` is loaded only from the application's own install**: the `node_modules` folder `@frontmcp/storage-sqlite` is installed in, or a folder that no other user owns or can write to, from the module up to the filesystem root. Node looks for a module in the `node_modules` of every folder above the package, so a copy found elsewhere (in a shared folder above the application, or `C:\node_modules` on Windows) is not loaded: the stores use `node:sqlite` and print one warning (`BETTER_SQLITE3_UNTRUSTED_LOCATION`), and with `FRONTMCP_SQLITE_DRIVER=better-sqlite3` opening a store fails. Install `better-sqlite3` in the application to use it.
- **`FRONTMCP_SQLITE_DRIVER=node:sqlite`** opens every file with `node:sqlite`, even with `better-sqlite3` installed; job and task workers inherit it. `FRONTMCP_SQLITE_DRIVER=better-sqlite3` requires `better-sqlite3`, with no fallback: without it, opening a store fails with an error that says to install it. Any other value fails with an error naming both.
- **`useSqliteDriver(nodeSqlite())`** from `@frontmcp/storage-sqlite`, before the server is created, does the same in code. It creates missing folders as `better-sqlite3` does.

```typescript
import { nodeSqlite, useSqliteDriver } from '@frontmcp/storage-sqlite';

useSqliteDriver(nodeSqlite());
```

- **A CLI published to npm** installs and runs without a native build: it depends on `@frontmcp/storage-sqlite` alone, and its stores use `node:sqlite`. `frontmcp install` installs `better-sqlite3` next to an app's bundle when the project lists it in `dependencies` (or `optionalDependencies`, as optional) or the build lists it in `build.dependencies.nativeAddons`; otherwise the installed app runs on `node:sqlite`.
- **Processes on different libraries share a file safely**, a server on `better-sqlite3` and a CLI on `node:sqlite` wait for each other's locks. In one process, open a file with one library only: two SQLite libraries in one process don't see each other's locks.
- **A store's `getDatabase()` and `openDatabase()` are typed `SqliteDatabase`** (2.0, BC2-168): on `better-sqlite3` the database is its `Database`, which a cast reaches (`as Database.Database`); on `node:sqlite` it has the members of `SqliteDatabase` only. Its errors carry `code: 'ERR_SQLITE_ERROR'` and an `errcode` (5 for `SQLITE_BUSY`); `isBusyError()` reads both forms.

## In a Cloudflare Durable Object

A Durable Object with SQLite storage has its own database, and the stores run on it without `better-sqlite3`, a native module that does not load on Workers. Up to 1.12.0 they could not. Import `@frontmcp/storage-sqlite` in the Worker, hand it to the SDK, and set the driver in the Durable Object's constructor, before the server is created:

```typescript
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
      auth: { mode: 'public' }, // open to anyone; see configure-auth-modes for the others
      events: { store: { sqlite: { path: 'help-desk.sqlite' } } },
    });
  }

  async fetch(request: Request): Promise<Response> {
    return (await this.handler)(request, this.ctx, this.env);
  }
}
```

- **`registerOptionalModule()`** gives the SDK the package from the Worker's bundle: on Workers `require()` cannot reach a bundled module.
- **`useSqliteDriver(durableObjectSqlite(ctx.storage))`** makes every store open the Durable Object's database. `createFetchHandler()` builds the server on its first request, so the constructor is early enough. Each instance of the Durable Object sets its own driver, and a store never gets a connection that an earlier instance opened: after an eviction, the next instance starts in the same isolate with its own storage.
- **One instance per isolate.** The driver is set for the whole isolate, so use it in a Durable Object class that has one instance (one id, as `idFromName('main')`). Instances with different ids can share an isolate, and each server opens its stores on its first request: the storage set last then opens every instance's stores, Cloudflare refuses the I/O (`Cannot perform I/O on behalf of a different Durable Object`), and the other instances' servers do not start.
- **Every `path` is the same database**, the Durable Object's one. The option only names it, and no file or folder is created.
- **Writes run in `ctx.storage.transactionSync()`**, and `walMode` and `busyTimeoutMs` do nothing: a Durable Object has one connection and refuses both pragmas.
- **Which stores.** Every store that takes a `sqlite` option: sessions, `auth.tokenStorage`, `events.store`, tasks, elicitation, and your own `createStorage({ type: 'sqlite' })`. On an edge runtime the task and elicitation stores open `sqlite` only when a driver is set, and refuse it otherwise. Persistent questions (`elicitation.persistent`) need their own `persistent.storage` of type `sqlite` there: one that would inherit the server's top-level `sqlite` is still refused.
- **`frontmcp build --target cloudflare`** writes Durable Objects for sessions, the auth store and the `cloudflare-durable-object` store, but none that runs these SQLite stores: write the Worker entry and the Durable Object class yourself.

`useSqliteDriver()` takes any function from a path to a database with the part of `better-sqlite3`'s `Database` the stores call (the `SqliteDriver` and `SqliteDatabase` types), and `useSqliteDriver(undefined)` goes back to the default: `node:sqlite`, or `better-sqlite3` when it is installed.

## Migrating from SQLite to Redis

When your project outgrows single-instance deployment, migrate to Redis:

1. Run the `setup-redis` skill to configure Redis.
2. Replace the `sqlite` block with a `redis` block in the `@FrontMcp` decorator.
3. Remove `@frontmcp/storage-sqlite` (and `better-sqlite3`, if you added it) from dependencies.
4. Active sessions will not transfer -- users will need to re-authenticate.

The change in `src/main.ts`:

```typescript
// Before (SQLite)
@FrontMcp({
  info: { name: 'my-server', version: '0.1.0' },
  apps: [/* ... */],
  sqlite: {
    path: '~/.frontmcp/data/sessions.sqlite',
    walMode: true,
  },
})

// After (Redis)
@FrontMcp({
  info: { name: 'my-server', version: '0.1.0' },
  apps: [/* ... */],
  redis: {
    provider: 'redis',
    host: 'localhost',
    port: 6379,
    keyPrefix: 'mcp:',
  },
})
```

## Common Patterns

| Pattern                  | Correct                                            | Incorrect                                  | Why                                                                                                                                   |
| ------------------------ | -------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Database path            | `path: '~/.frontmcp/data/sessions.sqlite'`         | `path: './sessions.sqlite'`                | Tilde-prefixed or absolute paths are stable across working directories; relative paths break when CWD changes                         |
| Encryption secret source | `secret: process.env['SQLITE_ENCRYPTION_SECRET']!` | `secret: 'hardcoded-secret-value'`         | Secrets must come from environment variables, never committed to source code                                                          |
| WAL mode default         | `walMode: true` (or omit, defaults to `true`)      | `walMode: false` without a specific reason | WAL provides better read concurrency with no downside on local filesystems                                                            |
| Package installation     | `yarn add @frontmcp/storage-sqlite`                | `yarn add better-sqlite3` alone            | The storage package holds the FrontMCP stores and runs them on `node:sqlite`; `better-sqlite3` is an optional peer you add next to it |
| TTL cleanup interval     | `ttlCleanupIntervalMs: 60000` (default)            | `ttlCleanupIntervalMs: 500`                | Overly aggressive cleanup wastes CPU; the default 60s is appropriate for most workloads                                               |

## Verification Checklist

### Dependencies

- [ ] `@frontmcp/storage-sqlite` is in `dependencies`
- [ ] Either `better-sqlite3` is not installed (or `FRONTMCP_SQLITE_DRIVER=node:sqlite` is set) and the server runs on `node:sqlite` (Node 24), or it is installed and `node -e "new (require('better-sqlite3'))(':memory:').close()"` runs without errors

### Configuration

- [ ] The `sqlite` block is present in the `@FrontMcp` decorator config with a valid `path` string
- [ ] The database path parent directory exists and is writable
- [ ] WAL mode is enabled (default) unless there is a specific filesystem limitation

### Environment and Security

- [ ] Environment variables are in `.env` and `.env` is gitignored
- [ ] If encryption is enabled: `SQLITE_ENCRYPTION_SECRET` is set and is at least 32 characters
- [ ] No secrets are hardcoded in source files
- [ ] The database file is readable by the server's user only (`ls -l` shows `-rw-------`)

### Runtime

- [ ] The server starts without SQLite errors (`frontmcp dev`)
- [ ] The database file is created at the configured path
- [ ] If WAL mode is enabled: `.sqlite-wal` and `.sqlite-shm` files appear alongside the database

## Troubleshooting

| Problem                                 | Cause                                                                                                                | Solution                                                                                                                      |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `Cannot find module 'better-sqlite3'`   | `FRONTMCP_SQLITE_DRIVER=better-sqlite3` is set, or the runtime has no `node:sqlite`, and the module is not installed | Run `yarn add better-sqlite3`, or unset `FRONTMCP_SQLITE_DRIVER` to use `node:sqlite`                                         |
| `Could not locate the bindings file`    | Native compilation failed                                                                                            | Ensure build tools are installed (Xcode CLI on macOS, `build-essential` on Linux), delete `node_modules` and reinstall        |
| `SQLITE_BUSY` errors                    | Another process held the write lock longer than `busyTimeoutMs`                                                      | Keep WAL mode on (`walMode: true`), keep transactions short, and raise `busyTimeoutMs` (default 5000)                         |
| `Failed to persist session to SQLite`   | A session write waited longer than `busyTimeoutMs` for the lock                                                      | Raise `busyTimeoutMs`, or use Redis for many writer processes                                                                 |
| `SQLITE_READONLY`                       | Insufficient file permissions                                                                                        | Check write permissions on the database file and its parent directory                                                         |
| WAL errors on network mount             | WAL mode requires a local filesystem with shared-memory support                                                      | Move the database to a local disk; `walMode: false` only keeps a new file out of WAL, it does not switch an existing one back |
| Encrypted data unreadable after restart | Encryption secret changed or missing                                                                                 | The secret must be identical across restarts; if the original secret is lost, delete the database and let it be recreated     |

## Examples

| Example                                                                            | Level        | Description                                                                                       |
| ---------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------- |
| [`basic-sqlite-setup`](../examples/setup-sqlite/basic-sqlite-setup.md)             | Basic        | Configure a FrontMCP server with SQLite for local session storage with WAL mode enabled.          |
| [`encrypted-sqlite-storage`](../examples/setup-sqlite/encrypted-sqlite-storage.md) | Intermediate | Enable AES-256-GCM at-rest encryption of the values stored in SQLite.                             |
| [`unix-socket-daemon`](../examples/setup-sqlite/unix-socket-daemon.md)             | Advanced     | Configure a FrontMCP daemon that listens on a unix socket and uses SQLite for persistent storage. |
| [`multi-process-storage`](../examples/setup-sqlite/multi-process-storage.md)       | Intermediate | Share counters and a lock between several local processes through one SQLite file.                |

> See all examples in [`examples/setup-sqlite/`](../examples/setup-sqlite/)

## Upgrading to 1.14

- **`better-sqlite3` is an optional peer dependency** of `@frontmcp/storage-sqlite`, no longer an optional dependency, so installing the package builds no native module, and the stores run on `node:sqlite` by default. Up to 1.13 every install tried to build `better-sqlite3` and the stores used it. To keep it, add it to your own dependencies (`yarn add better-sqlite3`): an installed `better-sqlite3` is selected, as before, and `FRONTMCP_SQLITE_DRIVER` still picks either. Both libraries write the same file, so nothing moves. A store opened with `node:sqlite` returns a database with the members of `SqliteDatabase` only from `getDatabase()` and `openDatabase()`, so code that calls `better-sqlite3`-only methods there (`pluck()`, `iterate()`, `backup()`) needs `better-sqlite3` installed. `frontmcp install` installs `better-sqlite3` next to an installed app when the project lists it in `dependencies` or `optionalDependencies`, or the build lists it in `build.dependencies.nativeAddons`, so such an app keeps running on it; up to 1.13 it came with `@frontmcp/storage-sqlite`.
- **The database and its folders are created owner-only** (0600 and 0700), and an existing database the server's user owns loses the access of its group and of others when a store opens it; see [File permissions](#file-permissions). Up to 1.13 they were created with the process umask.
- **`better-sqlite3` found outside the application is not loaded**; see [The SQLite library](#the-sqlite-library).
- **A failed job or workflow run keeps the name and message of its error, not the stack trace**, in its record.
- `auth.tokenStorage: { sqlite }` names the rows of authorization codes, pending authorizations and refresh tokens by a keyed hash of the value (`oauth:refresh:<HMAC-SHA256(k, token)>`), with `k` derived from `encryption.secret`, else `JWT_SECRET`. Up to 1.13 the rows were named by the code or token itself, which their values held too; since 1.14 no value holds one. Rows written by 1.13 are not read, so each MCP client signs in again once after the upgrade, and the old rows, which do hold their codes and tokens, expire on their own TTL (at most 30 days, for a refresh token). The upgrade does not remove them from the file or its backups, and an expired row's bytes can stay in the file's free pages: run `VACUUM` once they have expired, and replace backups taken before, where the file must hold no token; see `configure-auth` for the details.

## Reference

- **Docs:** [SQLite Setup Guide](https://frontmcp.dev/reference/deployment/sqlite)
- **Related skills:** `setup-redis`, `setup-project`, `nx-workflow`
