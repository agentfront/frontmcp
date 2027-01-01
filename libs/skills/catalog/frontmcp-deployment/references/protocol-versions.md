---
name: protocol-versions
description: Serve MCP protocol revision 2026-07-28 alongside every earlier revision, and connect to a 2026 server as a client
---

# MCP Protocol Versions

FrontMCP serves **every MCP revision from `2024-11-05` through `2026-07-28`** on
the same endpoint, over Streamable HTTP and over stdio. The revision is selected
per request — there is no configuration switch and no server-side flag to flip.

`initialize` answers with the requested revision when it is one of these (other
than `2026-07-28`, which has no `initialize`), and with `2025-11-25` otherwise, so
it never names a revision `server/discover`'s `supportedVersions` leaves out (the
`2024-10-07` draft included).

## When to Use This Skill

### Must Use

- A client reports `-32020`, `-32021`, or `-32022` against a FrontMCP server
- Building a tool that needs elicitation, sampling, or roots on a 2026 client
- Connecting FrontMCP to a remote MCP server that speaks `2026-07-28`
- Returning long-running work as a task handle under the tasks extension

### Recommended

- Auditing which revision a deployed server is actually serving to a client
- Adding `x-mcp-header` annotations so intermediaries can route on tool arguments
- Wiring OpenTelemetry trace context through MCP requests

### Skip When

- The client speaks `2025-11-25` or earlier — nothing changes for it
- You are configuring transports/ports (see `deploy-to-node`)

## How a revision is selected

A request is served as `2026-07-28` when ANY of these is true:

- `params._meta` carries `io.modelcontextprotocol/protocolVersion` (a key that
  exists only in this revision)
- the `MCP-Protocol-Version` header names a version the session pipeline does not
  know (an unknown/future version then gets `-32022`, not a session error)
- the method is `server/discover` or `subscriptions/listen`

Everything else — including every `initialize` and every request carrying
`Mcp-Session-Id` — takes the session pipeline unchanged.

## How a client cancels a request over HTTP

- On `2026-07-28`, by closing the request before its answer: `this.signal` of its tool, resource or prompt aborts, on Node
  and on web runtimes, for a JSON answer and a stream. A request closed after its answer cancels nothing. Work that must
  finish anyway doesn't use `this.signal`, or runs as a task.
- In a session (`2024-11-05` … `2025-11-25`), with `notifications/cancelled`. A connection a session loses cancels
  nothing: the call goes on, and the client can resume the stream.

## Over stdio

`FrontMcpInstance.runStdio()` and a `--stdio` / `FRONTMCP_STDIO=1` server serve
both eras on one connection, choosing per message by the same rules (stdio has no
headers, so `_meta` and the method decide):

- `initialize` makes the connection a session (`2024-11-05` … `2025-11-25`),
  exactly as before.
- A message declaring `2026-07-28` in `_meta`, `server/discover` or
  `subscriptions/listen` is served statelessly: `resultType`, `serverInfo`,
  cache hints, `-32021`, `-32022`, MRTR, request-scoped notifications and the
  tasks extension, as over HTTP. A session-era connection can send these too.
- The mirrored-header rules (`-32020`) and HTTP statuses do not apply.
- Request-scoped `notifications/message` and `notifications/progress` are
  written to stdout before the result, only when the request asked for them.
- `notifications/cancelled` naming a 2026-07-28 request aborts it (the tool's
  `this.signal`) and the server writes nothing more for it; for a
  `subscriptions/listen` request it ends the subscription.
- A connection that opened with a `2026-07-28` message gets no session
  broadcasts (`notifications/tools/list_changed`, channel events) outside a
  `subscriptions/listen` it opened.
- A server with channels enabled (`channels: { enabled: true }` and at least one
  channel, or an `@Event` with the `channel` option) declines `2026-07-28` over
  stdio: `server/discover` and every other
  request that would be served as `2026-07-28` get `-32022` with the earlier
  revisions in `data.supported`, a `2026-07-28` notification is ignored, and a
  client that speaks both eras falls back to `initialize`. Claude Code delivers
  channel events only to a session (see `frontmcp-channels`). Before 1.12 such a
  server served `2026-07-28` over stdio like any other.
- The stdio bridge of `runShared()` and of `frontmcp dev --stdio` without
  `--serve` declines `2026-07-28` the same way for a server with channels: it
  asks the HTTP server with a `server/discover` of its own, and answers the
  client's `2026-07-28` requests with `-32022`. For a server without channels it
  forwards them without the mirrored request headers, as before, and the server
  refuses them with `-32020`.

Up to 1.10.3, stdio served only the `initialize` revisions: `server/discover`
answered `-32601`, and a `2026-07-28` request was answered as a 2025-era one.

## Default for unversioned requests

A bare JSON-RPC call naming no revision (no `initialize`, no `Mcp-Session-Id`,
no `MCP-Protocol-Version`) falls back to:

| Runtime                                | Default        |
| -------------------------------------- | -------------- |
| Cloudflare Workers / other V8 isolates | `'2026-07-28'` |
| Node, stdio and everything else        | `'legacy'`     |

Over stdio the option decides only until the connection sends `initialize`:
after it, a message naming no revision belongs to that session. `server/discover`
and `subscriptions/listen` exist only in `2026-07-28`, so they are served on that
revision even when they name none, also after `initialize`. A stdio server with
a channel declines `2026-07-28` with `-32022` whatever the option says, those two
methods included.

Override per server:

```ts
@FrontMcp({
  transport: { defaultProtocolVersion: '2026-07-28' }, // or 'legacy'
})
```

The Worker default is stateless on purpose: no session means no Durable Object
binding is needed to serve MCP.

The fallback also decides what a production server does without
`MCP_SESSION_SECRET`, which encrypts the session ids of clients before
2026-07-28. With `'legacy'`, `bootstrap()`, `createHandler()` and
`runUnixSocket()` refuse to start (`SESSION_SECRET_REQUIRED`). With
`'2026-07-28'` the server starts and logs a warning; a client that names an
older revision still gets `500 SESSION_SECRET_REQUIRED` on `initialize`, and
`/readyz` lists a `degraded` `session-secret` check (the server stays ready).

A server that keeps no sessions needs none for them, for clients of any revision:
a Node server on `transport.protocol: 'stateless-api'`, `createFetchHandler()`
(Next.js and other web frameworks) and a Cloudflare Worker without `sessions`.
stdio, `createDirect()` and `connect()` need none either. A Worker with `runs`, or in
production with `notifications`, needs it also without `sessions`, and does not
start without it. An anonymous caller of a server without sessions is a new one on
each request.

`MCP_SESSION_SECRET` is also the fallback for the secrets of what a server stores:
elicitations (`MCP_ELICITATION_SECRET`), events (`MCP_EVENTS_SECRET`), CodeCall
runs (`MCP_CODECALL_SECRET`) and Remember (`REMEMBER_SECRET`). A server that uses
one of them in a shared store needs that secret or this one.

When the SERVER defaults a request to 2026-07-28, the mirrored-header rules are
NOT enforced — the client never opted into SEP-2243. Headers that ARE present
are still validated. A client that declares the revision itself gets the full
contract.

## What 2026-07-28 changed

| Area          | Before                                     | 2026-07-28                                           |
| ------------- | ------------------------------------------ | ---------------------------------------------------- |
| Handshake     | `initialize` + `notifications/initialized` | none; `_meta` on every request                       |
| Sessions      | `Mcp-Session-Id`                           | removed (`GET`/`DELETE` → `405`)                     |
| Discovery     | `initialize` result                        | `server/discover`                                    |
| Notifications | standalone GET stream                      | `subscriptions/listen` (opt-in filter)               |
| Server→client | `elicitation/create` etc. as requests      | MRTR `InputRequiredResult`                           |
| Log level     | `logging/setLevel`                         | per-request `_meta` `logLevel`                       |
| Results       | bare result                                | `resultType` + `serverInfo` (+ `ttlMs`/`cacheScope`) |
| Tasks         | core protocol                              | `io.modelcontextprotocol/tasks` extension            |
| Not found     | `-32002`                                   | `-32602`                                             |

FrontMCP 2.0 runs on the MCP SDK v2, which answers a missing resource with `-32602` on every revision; FrontMCP keeps `-32002` on 2025-era sessions, as 1.x does.

`server/discover` returns the capabilities and `instructions` `initialize` would: `experimental['claude/channel']` when the server has channels, and the server's `instructions` with the channel hint and the skills line or catalog (`skillsConfig.injectInstructions`) for that caller. Up to 1.9.2 it sent neither the channel capability nor the hint and catalog.

A caller holds up to 500 `subscriptions/listen` streams open on one server: a signed-in user, or without one, a client
IP. One more is answered with `429` and `QUOTA_EXCEEDED`; close one, then retry.

## Mirrored request headers

Streamable HTTP only; stdio carries everything in the body. The server validates that headers agree with the body and rejects a mismatch
with `400` + `-32020`. Annotate an argument of a tool or an event to have it mirrored:

```ts
const inputSchema = {
  region: z.string().describe('Region to query').meta({ 'x-mcp-header': 'Region' }),
  query: z.string(),
};
```

A conforming client then sends `Mcp-Param-Region: us-west1` alongside
`MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name`. Non-ASCII values travel as
`=?base64?…?=`. A number travels in decimal, as JSON writes it (`42`, `42.0`, `4.2e1`).

Only annotate an argument of the type string, integer or boolean that is reached through `properties` alone, not within
an array, a union or a shared definition: clients leave out a tool or event with any other annotation. The value is
visible to every proxy on the way, so do not annotate an argument that may hold a secret or personal data.

## Multi Round-Trip Requests (MRTR)

`this.elicit()`, `this.sample()`, and `this.listRoots()` no longer round-trip
inline. The server answers the ORIGINAL request with:

```json
{
  "resultType": "input_required",
  "inputRequests": { "elicitation-1": { "method": "elicitation/create", "params": { "message": "Proceed?" } } },
  "requestState": "<opaque, signed>"
}
```

The client gathers the input and re-issues the same request with a NEW id plus
`inputResponses` + the echoed `requestState`.

**Write tools to be replay-safe.** The tool runs again from the top on the
retry; recorded answers resolve inline. Do not perform irreversible side effects
before the first `elicit()`/`sample()`/`listRoots()` call.

`requestState` is HMAC-signed and bound to the caller, the originating request,
and a 10-minute expiry — a tampered or replayed blob is discarded and the
exchange restarts.

**Multi-instance: set `VAULT_SECRET`.** The signing key is `VAULT_SECRET`, else
a `JWT_SECRET` of 32 bytes or more, else a random per-process key. With the
per-process key, a round that lands on another instance (or arrives after a
restart) fails verification and the tool asks its first question again. Set
`VAULT_SECRET` (or such a `JWT_SECRET`) to the same value on every instance. A
`JWT_SECRET` under 32 bytes is not used as a key for it, which a warning at
startup says (BC2-486). In production, `redis` or
`transport.persistence` without either secret logs a startup warning; each
rejection logs `mcp-20260728: rejected requestState` with `reason: 'bad-signature'`
and a `hint` naming `VAULT_SECRET`.

The client MUST declare the matching capability, or the server answers `-32021`. (An unversioned call the server only defaulted to 2026-07-28 comes from a client that never declared it; `elicit()` answers that one with `ElicitationNotSupportedError`, as for a legacy client without a session.)

```json
"io.modelcontextprotocol/clientCapabilities": { "elicitation": { "form": {} } }
```

## Request-scoped logging and progress

A client opts in per request:

```json
"_meta": { "io.modelcontextprotocol/logLevel": "info", "progressToken": "tok-1" }
```

`this.notify()` and `this.progress()` then stream on that request's own SSE
response (over stdio, as lines before the result), terminated by the final result. Omit `logLevel` and the server emits
no `notifications/message` at all.

Before 2026-07-28 they also go on the response stream of the request that ran the tool or agent, after the
session's `logging/setLevel` for log messages. Up to 1.11.2 they went to the session's `GET` stream instead, so a
client could get them after the call's result.

## Tasks extension

```json
"io.modelcontextprotocol/clientCapabilities": {
  "extensions": { "io.modelcontextprotocol/tasks": {} }
}
```

A tool with `execution: { taskSupport: 'optional' }` then returns
`{ "resultType": "task", "taskId", "status", "createdAt", "lastUpdatedAt", "ttlMs", "pollIntervalMs" }`:
the task's fields are the result's own, as SEP-2663 says (a release candidate of 2.0 and 1.x put
them in a `task` field, BC2-386). Poll `tasks/get`; answer `input_required` with
`tasks/update`, which takes the answers to what the task asks now. An answer to
anything else, such as an update sent once more, is acknowledged and changes
nothing. `tasks/cancel`
still works, through the same hookable `tasks:cancel` flow a 2025-11-25 cancel
runs: it aborts an in-process task and sends a CLI-runner worker `SIGTERM`. A
worker records the host it runs on, and only that host signals it or checks
whether it died; a cancel that lands on another host still marks the task
`cancelled`. `tasks/list` and `tasks/result` were removed. The `Mcp-Name` header of `tasks/get`, `tasks/update` and
`tasks/cancel` repeats `params.taskId`; without it, or with another id, the answer is HTTP 400 `-32020` (BC2-490).
A tool with
`taskSupport: 'required'` called by a client that did not declare the tasks
extension is answered `-32021` with HTTP 400 and
`data.requiredCapabilities: { extensions: { "io.modelcontextprotocol/tasks": {} } }`,
as the spec requires for a missing client capability (up to 1.15 it was `-32602`).
A `MissingClientCapabilityError` inside a task is stored as `-32021` too.

The server decides alone what runs as a task: a `task` parameter, which 2025-11-25 clients send, asks for nothing here
(BC2-281).

A task's outcome is exactly what the same call returns inline. A tool that throws
or calls `this.fail()` ends its task with the inline `isError` result: the public
message and `_meta.code` of a `PublicMcpError`, or, in production, `Internal
FrontMCP error … error ID` for anything else (the real error only in the server
log). Under 2026-07-28 that task is **`completed`**, its `result` the `isError`
`CallToolResult`, because in this revision `failed` means a JSON-RPC error
(`error` carries it). Check `result.isError`, not `status === 'failed'`, to tell
a tool error. Up to 1.9.4 such a task was `failed` with an `error` whose message
was the tool's raw error. Under 2025-11-25 the same task is still `failed` and
`tasks/result` replays that `isError` result.

Instead of polling, a client can name its tasks in `subscriptions/listen`: `{ "notifications": { "taskIds": ["…"] } }`,
at most 100. The server acknowledges the ids that `tasks/get` would answer this caller for, and sends
`notifications/tasks` with the whole state of each: once at the start, then after each change, until the task ends.

While the task works, `statusMessage` tells the latest `this.progress(5, 30, 'reading page 5')` of its tool as
`5 of 30: reading page 5`, written every 2 seconds at most; the client needs no progress token.

A task that runs in the server's process says every 10 seconds that its process lives. When the process stops, whoever
reads the task ends it as `failed` (`The server that ran the task stopped before it finished. The task is not run
again.`), 90 seconds after the last sign of life. A task that waits in `input_required` is not lost. A tool that
computes for longer than that without waiting for anything gives no sign of life: run such work with `this.offload()`.
On Vercel the task goes on after the answer of its call, until the function's `maxDuration`. On another serverless
platform, pass its `waitUntil` to the fetch handler, or the platform stops the task there (see `mount-in-web-frameworks`).

Tasks require an **authenticated** caller: without protocol sessions an anonymous task cannot be scoped to its creator.
For a caller without sign-in, a tool with `taskSupport: 'optional'` runs within the call, and a `'required'` one is
refused with `-32602`.
Over stdio the connection identifies the caller (only the process that spawned
the server can reach it), so its tasks belong to that connection.

A caller may have at most `tasks.maxConcurrentPerSession` (default 16) tasks
unfinished (`working` or `input_required`) at once: counted per authenticated
subject (`sub`) under this revision, and per session under earlier ones. A task
over the cap is refused with an `isError`
result whose `_meta.code` is `TASK_CONCURRENCY_LIMIT`; the count drops as tasks
complete, fail or are cancelled, and when one in `input_required` expires. A `ttl` doesn't stop a task: since 2.0 one
that runs longer is kept and counted until it ends, so the client still finds it in `tasks/get` and can cancel it, and
reads how it ended for a minute more. Give a tool that may hang a `timeout`. The count is atomic across instances
sharing a Redis, Upstash or SQLite task store. The option accepts at most 1000:
with a Redis or Upstash store, each capped task creation reads one slot key per
allowed task in a single `MGET`.

## Connecting as a client

FrontMCP's `McpStatelessClient` speaks this revision, including FrontMCP's tasks and events extensions:

```ts
import { McpStatelessClient, TASKS_CLIENT_CAPABILITY } from '@frontmcp/sdk';

const client = new McpStatelessClient({
  url: 'https://example.com/mcp',
  capabilities: { ...TASKS_CLIENT_CAPABILITY, elicitation: { form: {} } },
  handlers: { onElicit: async () => ({ action: 'accept', content: { confirmed: true } }) },
});

await client.listTools();
await client.callTool('confirm', { action: 'deploy' });
```

The MRTR retry loop and task polling are handled internally, so `callTool`
resolves with the final result either way. The server may run a call as a task only when the client declares
`TASKS_CLIENT_CAPABILITY`; any other kind of result the client did not ask for is refused (`RemoteTaskProtocolError`).

A long call can be left and taken up again, also in another process:

```ts
const call = client.callTool('export', { year: 2026 }, { maxWaitMs: 30_000, signal, listen: true });
// `listen` hears of the task over subscriptions/listen where the server grants it, and polls less

try {
  return await call;
} catch (error) {
  if (error instanceof RemoteTaskWaitError) await save(error.task); // { v, taskId, server }: no credentials
  throw error;
}

const result = await client.resumeTask(await load()).wait(); // the tool does not run again
```

`startTool()` returns `{ kind: 'task', task }` without waiting (or `{ kind: 'result', result }`); a task has `get()`,
`wait()`, `update()`, `cancel()` and `reference`. Leaving a wait never cancels the task. A question of a task is asked
and answered once; one that no handler takes ends the wait with `RemoteTaskWaitError`. `RemoteTaskFailedError` has the
code and data of the server's error, `RemoteTaskCancelledError` says that the task was cancelled.

The client writes the MCP headers of each request itself: the protocol version, the method, in `Mcp-Name` the tool,
prompt, resource, event type or task, and the arguments marked with `x-mcp-header`. It learns the marks from
`listTools()` and `listEvents()`, or from `registerInputSchema('tools' | 'events', name, inputSchema)`, and leaves out a
tool or event type whose marks break the rules above, with a warning. `headers` is for your own, such as
`Authorization`: `Accept`, `Content-Type` and every `Mcp-*` header in it are refused. Keys you put in `_meta`, such as
`progressToken` or `traceparent`, are kept.

The client reads at most `maxResponseBytes` (default 16 MiB) of one JSON answer, or of one event of an
event stream, and rejects the request with an `McpStatelessError` past it; a stream of many events is read
for as long as each event fits. Since 1.14; up to 1.13 it read an answer of any size.

For a remote app, negotiate per remote:

```ts
App.remote('https://example.com/mcp', {
  transportOptions: {
    protocolVersion: 'auto', // 'legacy' (default) | '2026-07-28' | 'auto'
  },
});
```

A remote on this revision may run a tool as a background task: the call waits for it, up to `client.maxWaitMs`
(BC2-491, see `multi-app-composition`).

`'auto'` probes `server/discover` and falls back to the session transports; `'2026-07-28'` always uses the stateless client and requires a URL remote (other transports are refused at connect time).

## Deprecated in this revision

Still functional; do not adopt in new servers:

- **Roots** → pass directories via tool parameters or server config
- **Sampling** → integrate an LLM provider API directly
- **Logging** → `stderr` or OpenTelemetry
- **HTTP+SSE transport** → Streamable HTTP
- **DCR** → Client ID Metadata Documents

## Cloudflare Workers

A Worker serves 2026-07-28 natively and defaults to it. `server/discover`,
stateless `tools/call`, `subscriptions/listen`, and the mirrored-header rules
all work through the same `fetch` handler; `initialize` clients keep working on
the same endpoint.

Skills over MCP (`skill://` resources plus `frontmcp/skills/search` / `frontmcp/skills/load` /
`skills/list`) share the same handler set, so they are available under
2026-07-28 with no extra configuration. The first two are FrontMCP's own; up to
1.x they were `skills/search` and `skills/load`, which 2.x still answers.

`SkillsExtensionClient` reads the skills of any server of the extension, and checks each file against its entry:

```ts
import { McpStatelessClient, SkillsExtensionClient } from '@frontmcp/sdk';

const client = new McpStatelessClient({ url: 'https://example.com/mcp' });
const { capabilities } = await client.discover();
const skills = new SkillsExtensionClient(
  {
    request: (method, params, options) => client.request(method, params, options),
    capabilities: () => capabilities as { extensions?: Record<string, unknown> },
  },
  { skipInvalid: true }, // else one invalid entry refuses the listing
);
const { skills: entries, invalid } = await skills.list();
const { body } = await skills.read(entries[0]); // SKILL.md; or read(entry, 'references/limits.md')
```

A file that fails a check throws a `SkillVerificationError` with a `reason`; do not load it, and for a `SKILL.md` not the
skill. A skill above 512 files or 16 MiB is refused unless `limits` allows it. On an edge runtime a file whose answer is
larger than 24 MiB is refused; set `maxResponseBytes` for another limit.

## Common Mistakes

❌ Reusing the JSON-RPC id on an MRTR retry — it MUST be a new id
❌ Inspecting or rewriting `requestState` — it is opaque and integrity-protected
❌ Performing side effects before the first `elicit()` — the tool is replayed
❌ Expecting `Mcp-Session-Id` to be echoed — sessions are gone
❌ Calling `tasks/list` or `tasks/result` — both removed (`404` + `-32601`)
❌ Omitting `Mcp-Method`/`Mcp-Name` headers once you declare 2026 over HTTP — `-32020`
❌ Assuming a Worker still mints `Mcp-Session-Id` — it defaults to stateless

## Related

- Docs: https://frontmcp.dev/reference/server/protocol-versions
- Spec: https://modelcontextprotocol.io/specification/2026-07-28/changelog
