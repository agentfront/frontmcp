---
name: shared-local-server
description: Serve every stdio session of a server on one machine from one shared local process with FrontMCP's FrontMcpInstance.runShared - one start per key, an owner-only Unix socket or loopback HTTP with a token, a server identity and version proof before the token is sent, a newer session replacing an older server under live sessions, the config's HTTP routes and people sign-in pages, detached jobs, a fallback to running in the session's own process with a spare booted while it attaches, a session that moves to another checkout's key, and exit when idle or when the checkout is removed
---

# Shared Local Server

An MCP client starts a stdio server per session: three Claude Code windows run three copies of your server, each
with its own caches, connections and background work. `FrontMcpInstance.runShared(config, { key })` makes each of
those processes a thin stdio session of **one** server process per key on the machine. The first session finds no
server and starts one; every later session attaches to it.

## When to Use This Skill

### Must Use

- Several stdio sessions of the same server should share one process: one warm cache, one database connection, one
  login, one set of background workers
- A stdio server is expensive to start, and sessions come and go

### Recommended

- Local tools that hold state across sessions (an index of the project, a browser, a device connection)

### Skip When

- One session per process is fine: use `runStdio()` (see `mcp-client-integration`)
- The server is deployed remotely, or several machines share it: run an HTTP server (see `deploy-to-node`)
- Live reload while you develop: use `frontmcp dev --stdio` (see `mcp-client-integration`)

> **Decision:** use `runShared()` when the same server runs as a stdio process in more than one session on one
> machine, and those sessions should see the same server.

## Setup

Keep the config in a module of its own (no decorated `@FrontMcp` class in the entry's import graph, as for
`runStdio()`), and give the shared entry a key:

```typescript
// src/shared.ts
import { FrontMcpInstance } from '@frontmcp/sdk';

import { serverConfig } from './server-config';

FrontMcpInstance.runShared(serverConfig, { key: 'my-server' }).catch((error) => {
  console.error(error);
  process.exit(1);
});
```

Point every MCP client at that entry, exactly like a stdio server:

```json
{
  "mcpServers": {
    "my-server": { "command": "node", "args": ["/abs/path/dist/shared.js"] }
  }
}
```

Starting the server takes the start lock in a SQLite file, so install `@frontmcp/storage-sqlite` next to
`@frontmcp/sdk`. A session that finds its server running doesn't open it. The lock opens with Node's built-in
`node:sqlite`, or with `better-sqlite3`, an optional peer of the package, when it is installed, so a CLI published to
npm needs no native build (see `setup-sqlite`, "The SQLite library").

## Options

| Option           | Type                    | Default                        | Meaning                                                                                                                                                                                                                   |
| ---------------- | ----------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `key`            | `string` / function     | required                       | Names the server: sessions with the same key and `info.name` on this machine share one process. A function is read at the start, and again on `rereadKey` (see [Moving to another checkout](#moving-to-another-checkout)) |
| `transport`      | `'unix'` / `'http'`     | `'unix'` (`'http'` on Windows) | An owner-only Unix socket, or loopback HTTP on `127.0.0.1` with a token                                                                                                                                                   |
| `attachBudgetMs` | `number`                | `15000`                        | How long a session tries to reach, start or replace the server before it runs the server in its own process                                                                                                               |
| `replaceOlder`   | `boolean`               | `true`                         | A session that finds a server older than its `info.version` replaces it; `false` runs the server in its process                                                                                                           |
| `idleTimeoutMs`  | `number` / `false`      | `600000`                       | The server exits after this long without a request or an attached session; `false` keeps it running                                                                                                                       |
| `checkout`       | `string` / `false`      | the entry file's folder        | The server exits once this folder is removed (a deleted checkout or worktree); `false` never; relative to the cwd                                                                                                         |
| `spare`          | `boolean`               | `false`                        | Boot the server in the session's process while it attaches, so a session that falls back serves at once                                                                                                                   |
| `rereadKey`      | `{ file, intervalMs? }` | none                           | With a function `key`: read it again each time `file` (an absolute path) changes, checked every `intervalMs` (`1000`)                                                                                                     |
| `entries`        | `Record<key, path>`     | `{}`                           | With a function `key`: the entry file (an absolute path) that starts the server of each key the session may move to                                                                                                       |

The default `checkout` is the folder of the file the process runs, as the client started it (`process.argv[1]`): for
a package bin that is the folder of the bin link (`node_modules/.bin`, or the global bin folder), so removing an `npx`
cache takes the server with it, and a global bin folder never goes. Only a folder that is gone counts as removed; one
that can't be checked (no access, a network file system timing out) does not.

Give every session of a key the same `transport`. A session attaches only to a server of its own transport, so one
that finds the key's server running over the other transport starts a second server, which takes the record over;
the first keeps running, with its background work, until you stop it.

`key` is 1 to 64 lowercase letters, digits, `.`, `_` or `-`, starting and ending with a letter or digit, and not a
device name Windows reserves (`con`, `prn`, `aux`, `nul`, `com0`-`com9`, `lpt0`-`lpt9`, with or without an extension):
on a case-insensitive file system (macOS, Windows) `My-Server` and `my-server` would share one folder, and Windows
drops a trailing dot. Use the package name of the server, or another name no other server on the machine uses.
Invalid options reject with `InvalidSharedServerOptionsError` (`INVALID_SHARED_SERVER_OPTIONS`) before anything
starts, for example
`runShared() options are invalid: key: key must be 1 to 64 lowercase letters, digits, ".", "_" or "-", starting and ending with a letter or digit`,
`runShared() options are invalid: key: key can't be a device name Windows reserves (con, prn, aux, nul, com0-9 and lpt0-9)`,
`runShared() options are invalid: transport: transport must be 'unix' or 'http'`,
`runShared() options are invalid: attachBudgetMs: attachBudgetMs must be a whole number of milliseconds from 1 to 600000`,
`runShared() options are invalid: replaceOlder: replaceOlder must be true or false`,
`runShared() options are invalid: idleTimeoutMs: idleTimeoutMs must be a whole number of milliseconds from 1 to 604800000, or false`,
`runShared() options are invalid: checkout: checkout must be the path of a folder, or false`,
`runShared() options are invalid: spare: spare must be true or false`,
`runShared() options are invalid: rereadKey: rereadKey needs a function key, which the session reads again` (and the
same for `entries`),
`runShared() options are invalid: rereadKey.file: rereadKey.file must be an absolute path, not one relative to the folder the MCP client starts the session in`,
`runShared() options are invalid: entries.<key>: entries must map keys to absolute paths, not one relative to the folder the MCP client starts the session in`,
`runShared() options are invalid: key: the key function failed (<message>)` or
`runShared() options are invalid: key: the key function answered <value>, and key must be ...` (when the session starts),
`runShared() options are invalid: checkout: <path> is not a folder` (it must exist when the session starts),
`runShared() options are invalid: info.version: a shared server states its version, which must be 1 to 256 printable ASCII characters`
(the config's `info.version` is the version sessions compare), or, on Windows,
`runShared() options are invalid: transport: a Unix socket can't be kept owner-only on Windows; use transport 'http'`.
With the Unix socket, a socket path longer than a socket address holds (103 bytes) is refused the same way:
`runShared() options are invalid: transport: the socket path <path> is longer than 103 bytes; use a shorter key or FRONTMCP_HOME, or transport 'http'`.

## How it works

1. **Attach.** A session reads the server's record, `~/.frontmcp/shared/<key>/server.json` (under `FRONTMCP_HOME`
   when set), and challenges the endpoint it names with a fresh random nonce. The server answers with its version
   (the config's `info.version`) and an HMAC of the nonce, its endpoint (the socket path, or `http://127.0.0.1:<port>`)
   and that version, keyed by a key derived from the secret in the record. Only when the proof verifies (compared in
   constant time) does the session trust the version and send the token, also derived from that secret, as
   `Authorization: Bearer` on every MCP request. Over loopback HTTP it challenges the server again before each request
   and sends the request on the connection that answered; when that connection closed in between, the request fails
   unsent (`SHARED_SERVER_IDENTITY_REFUSED`), so a process that takes the port of a server that stopped gets none (up to
   1.12.2 the request could go on another connection). An answer to a challenge that doesn't state its length, or is
   longer than 1 KiB, is refused unread.
2. **Versions.** A session attaches only to a server of its own `info.name` (the server records it in `server.json`):
   one that finds its key taken by a running server of another name never attaches to it nor replaces it, and runs the
   server in its own process (`its key is taken by a server of another info.name; give each server a key of its own`).
   It never attaches to a server older than its own `info.version`. Versions are compared as semver; equal strings
   are the same version; two versions that aren't both semver can't be ordered, and the session then runs the server
   in its own process rather than replacing one it can't compare. A session of an older version attaches to a newer
   server.
3. **Upgrade.** With `replaceOlder` (the default), a session that finds an older server takes the start lock and asks it
   to drain: `POST /.well-known/frontmcp-shared-server/drain` with the token and its own version, which the server
   accepts (`202`) only from a newer version (`409` otherwise, so an older session never downgrades a newer server). The
   draining server removes its record, answers every new request `503` with `x-frontmcp-shared-server: exiting`, lets
   the requests in flight finish (up to 5 s), and exits; the session waits until it has let go of its endpoint, starts
   its own server and attaches. A draining server still answers an identity challenge with its proof, beside the
   `exiting` mark; over loopback HTTP the session waits only for an `exiting` answer that carries that proof, so a
   process that takes the drained server's port can't hold the new server back (up to 1.13 any `exiting` answer did,
   until the session's `attachBudgetMs` was spent). The sessions of the older server move to the new one, at their
   next request, or by themselves about 8 s after the older server cut their notification stream (see Notifications): they replay the
   client's `initialize` (its original capabilities, with `experimental['claude/channel']` declared), then send the
   client `notifications/tools/list_changed` (and the resources and prompts ones the server advertises). A request no
   server took (refused as `exiting`, the endpoint gone, a `401` from the new server on the socket) is sent again to the
   next server; one that may have reached the old server before it went away is answered `dev_server_unreachable`. A
   server that goes away while a session replays the `initialize` on it is replaced by the next one the same way.
4. **Start.** When no server proves its identity, the session takes the key's start lock (a lease in
   `~/.frontmcp/shared/<key>/start-lock.sqlite`, set only when absent, with a 10 s TTL it renews while it waits), checks
   once more, and runs its own entry again, detached, as the server (the process gets `FRONTMCP_SHARED_SERVE=<key>` and
   `FRONTMCP_SHARED_START_LOCK=<holder>`). The server keeps renewing that lock until it has written its record, so a
   session that dies while its server is slow to start doesn't let another session start a second one. Sessions started
   together wait for that one server; when both a launcher and its server die, the lock lapses and another session takes
   it over. A server that finds the lock taken by another session stops without writing its record
   (`did not start: another session is starting it`), and the session that started it waits for the other one's server.
5. **Fallback.** When a session hasn't attached within `attachBudgetMs` (the server is wedged or unreachable), when the
   server it started exits, when it may not replace an older one, or when its key is taken by a server of another
   `info.name`, it runs the server in its own process: the same config with the same flows and hooks, static-token
   auth for a fresh token, and a listener of its own that no other session finds (it writes no record): a socket
   `s-<random>.sock` in the key's folder, or a loopback port with transport `'http'`. The session opens its notification
   stream there, as on the shared server, so its client gets `list_changed`, log lines and channel events. Only when
   that socket path would be longer than a socket address holds (a key folder of 88 to 91 bytes, where `server.sock`
   still fits) is the server served per request, with no stream: use a shorter `FRONTMCP_HOME` or key, or `'http'`. Its
   duties take the same leases as the shared server's, so one that still runs doesn't run them twice. It says so once
   on stderr: `[frontmcp shared] warn running the shared server "<key>" in this process: <reason>`, and stays that way
   for the rest of the session.
   With `spare: true`, the session boots that server (its providers, `onBootstrap()` included) while it first attaches.
   It serves nothing, and no `onReady()`, duty or worker runs in it, until the session falls back to it; a session that
   attached shuts it down. So the fallback costs no boot: lower `attachBudgetMs` below the time your client waits for
   `initialize` (often 10 s), and a session whose server is slow or wedged still answers in time. The spare boots once
   per session, at its first attach: a session that moves to the next server later boots none.
6. **Serve.** The server generates a fresh secret, listens, and only then writes the record. It serves the config
   through the normal HTTP flows (`http:request`, `session:verify`, the MCP handlers, every hook), with `auth` replaced
   by static-token auth for that token. Of `http` it keeps `entryPath` (the MCP path, which the record carries),
   `routes`, `auth` (people sign-in, see [Pages and HTTP routes](#pages-and-http-routes)), `bodyLimit`,
   `urlencodedLimit`, `headersTimeout`, `requestTimeout`, `maxConnections` (each session holds one for its notification
   stream), `maxPendingBodies`, `securityHeaders`, `forwardHeaders` and `landingPage`; where it listens, its CORS (none) and its Host and Origin
   checks are the shared server's own, so `port`, `socketPath`, `cors`, `security`, `hostFactory` and `userContent` do
   not apply to it. A detached job runs as on any server started from its entry (see
   [Detached jobs](#detached-jobs)). An app with `auth` of its own (an `@App({ auth })` that gets an
   endpoint of its own, with `splitByApp` or `standalone`) would keep that auth and answer without the token, so the
   server refuses to start (and so does a session running it in its own process):
   `The shared server "<key>" did not start: app "<id>" has auth of its own (mode <mode>), which the shared server's token would not guard; remove auth from its @App, or serve it without runShared()`.
   The identity challenge and the drain are flows of their own, `shared:identify`
   (`POST /.well-known/frontmcp-shared-server`) and `shared:drain`, hookable like any other.
7. **Exit.** The server exits once it had no request carrying the token, no request to one of its routes that the
   route's auth admitted (the token, or a signed-in person; a public route, a refused request and an identity
   challenge are no activity), and no session holding its notification stream, for `idleTimeoutMs`, once its
   `checkout` folder is removed, when a newer session drains it, or on `SIGTERM` / `SIGINT`. Each way, it refuses new requests as `exiting` (and closes their
   connection), cuts off the notification streams its sessions hold, removes its record and its socket, lets the
   requests in flight finish, and logs `The shared server "<key>" exits: <reason>` to its log file. A session that
   is just attaching sends its request to the next server (starting one when none runs, once an exiting server let
   go of the socket), so it never fails for it. The start lock file stays: it is the key's coordination point, and
   no lease is left held in it.
8. **Bridge.** The session is the same stdio bridge `frontmcp dev --stdio` uses: newline-delimited JSON-RPC on
   stdin/stdout, frames buffered while the session attaches, the server's `mcp-session-id` reused on every request.
   When stdin ends or the client goes away, the session ends its MCP session on the server and exits; the server keeps
   running for the other sessions.
9. **Notifications.** After `initialize` the session opens its notification stream on the server (`GET` with the
   `mcp-session-id`) and writes every message on it to stdout: `list_changed`, log lines, resource updates, a Claude
   Code channel event. It sends its next request once the server answered the stream, or after 2 s. A stream that
   drops is opened again (after 250 ms at first, up to 4 s later, given up after five opens in a row failed, or
   once the server no longer knows the session); a session that moved to the next server opens a new one there. A session that gave its stream up reads the key's
   record every second, and moves to the server the record names once that is another process, of the session's
   transport and `info.name`: a newer server that replaced its own, for one. While it waits it starts no server,
   and runs none itself.
10. **Channels.** A server with a channel, or an `@Event` with the `channel` option, reaches Claude Code through
    the session (see `channel-claude-code` in `frontmcp-channels`). The session answers the client's MCP
    `2026-07-28` requests with `-32022` and the server's earlier revisions, so Claude Code falls back to
    `initialize`, and it declares `experimental['claude/channel']` on the `initialize` it forwards. An event reaches
    every session of the server.

## Pages and HTTP routes

The shared server serves the config's `http.routes` and its apps' `@HttpRoute` pages beside MCP, and `http.auth.people`
signs people in to them (see `create-http-route` in `frontmcp-development`). Give MCP a path of its own when a page
takes `/`:

```typescript
import { FrontMcpInstance, type FrontMcpConfigInput } from '@frontmcp/sdk';

export const serverConfig: FrontMcpConfigInput = {
  info: { name: 'my-server', version: '1.4.0' },
  apps: [DashboardApp],
  http: { entryPath: '/mcp', auth: { people: 'loopback-token' } },
};

FrontMcpInstance.runShared(serverConfig, { key: 'my-server', transport: 'http' });
```

- A browser reaches only loopback HTTP: pages for people need `transport: 'http'`. Over the Unix socket a route answers
  local processes that speak HTTP on the socket (`curl --unix-socket`).
- The port is new at each start of the server, so hand people a link rather than an address to keep. A tool can make
  one: `this.get(LoopbackTokenAuth).createCode()` gives the code of `/_frontmcp/people/login?code=…`, and
  `this.context.metadata.serverUrl` is the server's address as the session's request reached it
  (`http://127.0.0.1:<port>`). The link is a credential, as every code is (see `create-http-route`): whoever holds it
  signs in. So send it to the person by a way the MCP client does not read, such as a message your app sends them,
  and never return it in the tool's result, which the agent reads and could open itself. A code made with
  `createCode({ subject })` opens only that caller's `auth: 'subject'` routes, as the question inbox link does. A
  shared server, and the server a session runs in its own process, print no sign-in token (`startupToken` is `'off'`
  there): their stderr is nothing, or the pipe of the MCP client. Use codes.
- A shared server keeps its people sessions in its own memory, whatever `store` the config names: a cookie it set is
  refused by the next shared server of the key and by the server a session runs itself, so people sign in again, with
  a new link, after the server restarts.
- The server refuses every request whose `Origin` is another origin; its own (`http://127.0.0.1:<port>`, and
  `http://localhost:<port>` while it also holds `[::1]` at its port) is taken, so its pages post back to it, as the
  people sign-in page does. MCP still needs the token.
- A request to a route that its auth admitted is activity, as a session's is: the server does not exit idle while a
  route answers one, an event stream included. A request to a public route is not, and an idle server exits while one
  runs. An exiting server refuses new route requests as `exiting` and waits for those in flight (up to 5 s), public
  ones included, until the route's handler settled even when its client went away.
- A session that runs the server in its own process serves the same routes on its own listener (see Fallback), which
  people don't find: hand them a link there too, the same way.

## Detached jobs

A `@Job({ runner: 'detached' })` runs on the shared server, and on the server a session runs in its own process, as
on any server started from its entry (see `create-job` in `frontmcp-development`, Runners): the job runs in a process
of its own, which runs the shared entry again with `FRONTMCP_RUN_JOB_ID` set; `runShared()` hands that process over to
its run instead of starting a session. Give the jobs a store other processes share (`jobs.store.sqlite`, a top-level
`sqlite`, or Redis). The run outlives the shared server, which may exit idle while it runs; any server on the store
reads and cancels it.

## Moving to another checkout

A session can follow the checkout its user works in (since 1.14). Give `runShared()` a function `key`, and a file whose
change makes the session read it again: when the key it answers differs, the session moves to that key's server.

```typescript
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';

FrontMcpInstance.runShared(serverConfig, {
  // The checkout the dashboard marks active, as a key: 'lens-main', 'lens-feature-a', ...
  key: async () => (await readFile(ACTIVE_CHECKOUT_FILE, 'utf8')).trim(),
  rereadKey: { file: ACTIVE_CHECKOUT_FILE, intervalMs: 1_000 },
  entries: {
    'lens-main': path.join(MAIN_CHECKOUT, 'dist/shared.js'),
    'lens-feature-a': path.join(WORKTREES, 'feature-a/dist/shared.js'),
  },
});
```

- **Only the session decides.** The session reads its own `key` function when `rereadKey.file` changes (it appears,
  goes, or its size or modification time changes), checked every `intervalMs`. A server never tells a session to move.
- **The move.** The session attaches to the new key's server as it attaches at the start: the record, the identity
  challenge and its proof, the `info.name` and version checks, the token. It replays the client's `initialize` there,
  sends the client `notifications/tools/list_changed` (and the resources and prompts ones the server advertises),
  and sends every request from then on to the new server, whose notification stream, channel events included, it
  relays. The requests in flight finish on the old server, which then gets the session's `DELETE`. A client's
  `notifications/cancelled` for one of them goes to the old server, which stops it, and the `DELETE` no longer waits
  for it; up to 1.14 the cancel went to the new server, which knew no such request, and the old one ran it to the end.
- **Answers go to the server that asked.** A request a server sends the client (a question for the person, a sampling
  request) reaches the client under an id of the session's own (`frontmcp-shared:<n>`), so two servers that number
  their requests alike never collide. The client's answer goes back to the server that sent the request, under that
  server's id, also once the session moved on: an answer to the old server's question reaches the old server, never
  the new one. An answer for a server the session left, or for a request no server sent, is dropped with a warning on
  stderr. A server takes an answer only under the id of its own pending question (since 1.14, on every server).
- The client keeps its stdio connection, and stderr says `[frontmcp shared] warn moved to the shared server "<key>"`.
- **What it starts.** For its first key the session starts its own entry, as before. For another key it starts only
  the entry `entries` names for that key: that file, with the session's Node flags and no arguments, from the file's
  folder. It never starts a path or a command it read from a file or got from a server: the key a function answers is
  only a name, which must be a valid `key`. When the new key's server doesn't run and `entries` names no entry for it,
  the session waits up to `attachBudgetMs` for one to prove itself, starts none, and stays where it is. Nor does it replace an older server of such a key. It doesn't run that key's server in its own process either.
  A session drains an older server only for its first key, whose replacement is its own entry and runs its own
  version: an older server of a key it moves to is left running, since the entry `entries` names may run an older
  version too, and the session stays where it is (`... and the entry that would replace it may run an older one, so it
is left running`).
- **When it stays.** A key function that throws, or answers something that is not a key, keeps the current key:
  `[frontmcp shared] warn keeping the shared server key "<key>": the key function failed (<message>)`. A new server
  that can't be reached, or doesn't prove itself, keeps the current server:
  `[frontmcp shared] warn staying on the shared server "<key>": the server of key "<new key>" can't be reached (<reason>)`.
  The next change of the file tries again.
- **When the session starts**, it reads the function once; one that fails rejects `runShared()` with
  `InvalidSharedServerOptionsError`. The server process a session starts serves the key the session named, without
  reading the function.
- A session whose server goes away after a move reaches the next server of its current key by the same rules. When
  none can be reached or started (from `entries`), it moves back to its first key, logging
  `[frontmcp shared] warn moving back to the shared server "<first key>": the server of key "<key>" can't be reached (<reason>)`:
  to that key's server, or, as at the start, the server it runs in its own process (see Fallback). Only the first key
  runs in the session's own process, since that is the key its config is.
- Server-side state of the session (subscriptions, session memory) stays on the old server, as when a server is
  replaced.

## Files and security

| Path (under `~/.frontmcp/shared/<key>/`) | Mode   | Holds                                                       |
| ---------------------------------------- | ------ | ----------------------------------------------------------- |
| the folder                               | `0700` | created owner-only                                          |
| `server.json`                            | `0600` | `info.name`, transport, port, MCP path, pid, and the secret |
| `server.sock`                            | `0600` | the Unix socket (transport `'unix'`)                        |
| `s-<random>.sock`                        | `0600` | the socket of a session running the server itself           |
| `start-lock.sqlite`                      | `0600` | the start lock                                              |

- A folder that the group or others can write to, or that belongs to another user, or one above it that does (unless
  sticky, like `/tmp`), is refused with `UnsafeSharedServerDirectoryError` (`UNSAFE_SHARED_SERVER_DIRECTORY`):
  `Refusing to keep the shared server's files under <path> (mode <mode>): <reason>. Set FRONTMCP_HOME to a folder only you can write to.`
  A `server.json` that is a link, belongs to another user, or that the group or others can read is refused the same
  way.
- **Other users** can't reach the Unix socket at all. On loopback HTTP they can connect, but every MCP request needs
  the token; a process that takes the port of a server that stopped, before a session attaches or while sessions are
  attached, gets challenges it can't answer, and is not sent a request or the token, except in the instant described
  below. A proof replayed from an earlier challenge, made with an earlier server's key, bound to another endpoint, or
  claiming another version is refused, so a squatter can't pass for a newer server either. Only a holder of the token
  can make a server drain, and only for a newer version.
- **Web pages** can't reach the socket. On loopback HTTP the server accepts only the loopback names as `Host` (DNS
  rebinding) and refuses every request that carries an `Origin` other than its own (up to 1.13, its own too).
- **People pages** are not kept from other users of the machine: a browser sends a loopback people cookie to every
  port of `127.0.0.1`, so a process another user runs on a port the person's browser opens receives it while the
  server runs. A shared server's session dies with the server (see Pages and HTTP routes).
- **Start paths** never depend on the folder the MCP client starts the session in: `entries` and `rereadKey.file` must
  be absolute paths, and on Windows name their drive or UNC share (`\work\b.js` would take the session's drive).
- The record is what a session trusts: a server proves it holds the record's secret, not that it is yours. That is
  why the folder checks above matter, and why `FRONTMCP_HOME` must be a folder only you can write to.
- Endpoints that need no token on any FrontMCP server still answer other users on loopback HTTP: the health routes
  (`/health`, `/healthz`, `/readyz`: the server's name, version and counts) and routes a plugin adds.
- A process that takes the port in the instant between a challenge and the request it guards could receive that one
  request, its payload included; the token it carries is useless, since it dies with the server.
- **Same-user processes** can read the record, as they can read everything else of yours: the shared server trusts
  them like any stdio server does. One that holds the token can make a server drain by claiming a newer version, as it
  could stop its pid.
- **Two servers on one key** are told apart by `info.name`, so a project that picks a key another one uses never takes
  over that project's server nor its sessions. Two checkouts of one project (the same `info.name`) do share a server.
- **A stale socket** a crashed server left is removed by the next server that starts; a live one that doesn't prove
  its identity is never replaced.
- The secret and the token are never logged, put in an argument or passed in the environment.
- On Windows the files are kept private by your profile folder's permissions; modes aren't checked there, so keep
  `FRONTMCP_HOME` (if you set it) inside your profile.

## Errors

| Error                              | Code                             | When                                                                                   |
| ---------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------- |
| `InvalidSharedServerOptionsError`  | `INVALID_SHARED_SERVER_OPTIONS`  | an option, or `info.version`, is invalid                                               |
| `UnsafeSharedServerDirectoryError` | `UNSAFE_SHARED_SERVER_DIRECTORY` | another user could replace or read the server's files                                  |
| `SharedServerStartError`           | `SHARED_SERVER_START_FAILED`     | `The shared server "<key>" did not start: <reason>` (it exited, or none proved itself) |
| `SharedServerIdentityError`        | `SHARED_SERVER_IDENTITY_REFUSED` | `The process at <endpoint> did not prove it is the shared server` (loopback HTTP)      |

A session that can't attach runs the server in its own process instead (see Fallback); only when that fails too does
it answer the requests it holds with `dev_reload_deadline` (`-32097`), carrying the reason in `error.data.error`, write
`[frontmcp shared] error attach-failed …` to stderr, and `runShared()` rejects. A request that may have reached a
server that then went away is answered with `dev_server_unreachable` (`-32099`); the session's next requests go to the
next server.

## Limits

- A browser has no shared local server: in a page, `runShared()` rejects with `BrowserEntryPointUnavailableError`
  (`BROWSER_ENTRY_POINT_UNAVAILABLE`), and the browser builds leave the server's code out.
- Idle means no request and no attached session: a session holds its notification stream open, so the server stays
  up while one is attached, and exits `idleTimeoutMs` after the last one left. Before 1.12 a session that stayed
  quiet past `idleTimeoutMs` found the server gone. A `@Worker` or a `@Duty` does not count as activity: the server
  exits idle while they run, once no session is attached. Pass `idleTimeoutMs: false` to `runShared()` for a server
  that must keep one running (see `create-worker`, Keeping a Worker Alive).
- A session whose server went away follows a server that took its key over (see Notifications), about 8 s after
  its stream was cut. A server that was stopped, or whose checkout was removed, leaves none to follow, and its
  sessions start none by themselves: such a session moves at its next request, with the `initialize` replayed, and
  gets no notification until then. A session that follows a server older than its own `info.version` replaces it,
  or runs the server itself, as it does at a request. Server-side state of that session (subscriptions, session
  memory) isn't carried over, nor is work the server runs in the background after a call returned.
- A session that runs the server in its own process (see Fallback) gets a notification stream since 1.14. Only one
  whose socket path of its own would be longer than a socket address holds is served per request, and its client then
  gets the answers to its requests, and no `list_changed`, log line or channel event the server sends on its own.
- A session with a string `key` stays on its key. One with a function `key` moves only when `rereadKey.file` changes
  (see [Moving to another checkout](#moving-to-another-checkout)).
- The version compared is `info.version`: a code change that doesn't bump it is not an upgrade. A session that runs the
  server in its own process stays that way until its client restarts it.
- The server runs with the environment, working folder and Node flags of the session that started it, but for the
  flags that open an inspector (`--inspect`, `--inspect-brk`, `--inspect-wait`, in its flags or `NODE_OPTIONS`): the
  server outlives the session being debugged, and would keep its inspector port open after it (up to 1.13 it got them
  too). To debug the server, run its entry by hand with `FRONTMCP_SHARED_SERVE=<key>` and the flag. A later
  session's own environment isn't applied: two client configs that pass different credentials in `env` need different
  keys.
- Sessions speak to the server over streamable HTTP like `frontmcp dev --stdio` without `--serve`, so a client on MCP
  `2026-07-28` isn't served yet. For a server with channels the session says so with `-32022`, and a client that
  speaks both eras falls back to `initialize`; for any other server a `2026-07-28` request is answered
  `dev_server_unreachable` (`-32099`), as before.
- A key names one server per user on the machine: give each server its own key. Sessions of one key and `info.name`
  share a server whatever folder they run from, two checkouts or worktrees of one project included (the newer version
  replacing the older): give each checkout a key of its own to keep them apart.

## New in 1.14

- `http.routes`, `http.auth` (people sign-in), `entryPath`, the body limits, `securityHeaders` and `forwardHeaders`
  are served by the shared server, and a page it serves may post back to it. Up to 1.13 the shared server replaced
  `http` whole, so its routes were not served, a people page failed the start, and MCP was at `/`.
- Detached jobs run on the shared server: up to 1.13 they were refused with `JOB_RUNNER_UNAVAILABLE`.
- A session that runs the server in its own process listens on a socket or port of its own and gets a notification
  stream; up to 1.13 it was served per request, with none.
- `spare: true` boots that server while the session attaches.
- A function `key`, read again when `rereadKey.file` changes, moves a live session to another key's server, which it
  starts only from the entry `entries` names (see [Moving to another checkout](#moving-to-another-checkout)). Both
  paths are absolute.
- A server's request to the client is answered on that server, also after a move; a server takes an answer only under
  the id of its own pending question.
- People sessions of a shared server stay in its memory, and it prints no sign-in token; only a request a credential
  admitted keeps it from exiting idle; an `exiting` answer holds a session back only with the drained server's proof;
  the server it starts gets no inspector flag.

## Troubleshooting

| Problem                                                  | Fix                                                                                                                                    |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `did not start: it exited with code 1`                   | Run the entry with `FRONTMCP_SHARED_SERVE=<key>` in a terminal to see why the server can't start; its log is under `~/.frontmcp/logs/` |
| `entries must map keys to absolute paths`                | Build the paths with `path.join(...)` from an absolute folder, such as the entry's own                                                 |
| A browser can't open the server's pages                  | Pages need `transport: 'http'`, and a link a tool makes (`createCode()` and `this.context.metadata.serverUrl`): the port changes       |
| `running the shared server "<key>" in this process: …`   | The reason follows: a wedged server (stop the pid in `server.json`), an older server with `replaceOlder: false`, or a start failure    |
| `which can't be ordered against this session's …`        | Use semver `info.version`s, or the same version, in every checkout that shares the key                                                 |
| `app "<id>" has auth of its own`                         | Remove `auth` from that `@App`: on a shared server the token guards every app                                                          |
| `its key is taken by a server of another info.name`      | Another server runs under the same key: give each server a key of its own, such as its package name                                    |
| `checkout: <path> is not a folder`                       | Point `checkout` at a folder that exists, or set it to `false`                                                                         |
| `did not start: another session is starting it`          | Seen when running the server by hand while another session starts one; a session whose server stops this way waits for the other's     |
| `the sqlite type needs @frontmcp/storage-sqlite`         | Install `@frontmcp/storage-sqlite`: the start lock lives in SQLite                                                                     |
| `Unix socket … is already in use by a running server`    | A process that is not the server listens on the socket: stop it (the pid of the real server is in `server.json`)                       |
| `the process at … did not prove it is the shared server` | Something else answers on the recorded endpoint; the session sent it nothing and starts a server of its own. Check what listens there  |
| `Refusing to keep the shared server's files under …`     | Make the folder (and those above it) writable by you only, or set `FRONTMCP_HOME` to such a folder                                     |

## Reference

- [MCP clients](https://frontmcp.dev/reference/deployment/mcp-clients)
- Related: `mcp-client-integration`, `deploy-to-node`
