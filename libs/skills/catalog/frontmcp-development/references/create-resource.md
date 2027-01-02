---
name: create-resource
description: Expose data to AI clients via URI-based static resources and parameterized templates
---

# Creating MCP Resources

Resources expose data to AI clients through URI-based access following the MCP protocol. FrontMCP supports two kinds: **static resources** with fixed URIs (`@Resource`) and **resource templates** with parameterized URI patterns (`@ResourceTemplate`).

## When to Use This Skill

### Must Use

- Exposing data to AI clients through URI-based access following the MCP protocol
- Serving dynamic or static content that clients read on demand (config, status, files)
- Creating parameterized URI patterns for families of related data (user profiles, repo files)

### Recommended

- Providing binary assets (images, PDFs) to AI clients via base64 blob encoding
- Serving state that other code or other processes keep up to date (a board, a status, a reducer's output), with `resources/updated` sent to subscribers on every change (`from`, see [Materialized Resources](#materialized-resources))
- Centralizing read-only data sources that multiple tools or prompts reference
- Replacing ad-hoc tool responses with structured, cacheable resource URIs

### Skip When

- The client needs to perform an action, not read data (see `create-tool`)
- You are building a reusable conversation template (see `create-prompt`)
- The data requires autonomous multi-step reasoning to produce (see `create-agent`)

> **Decision:** Use this skill when you need to expose readable data at a URI -- choose `@Resource` for a fixed URI or `@ResourceTemplate` for parameterized URI patterns.

## Static Resources with @Resource

### Decorator Options

The `@Resource` decorator accepts:

- `name` (required) -- unique resource name
- `title` (optional) -- human-readable display title for UIs (if omitted, `name` is used)
- `uri` (required) -- static URI with a valid scheme per RFC 3986
- `description` (optional) -- human-readable description
- `mimeType` (optional) -- MIME type of the resource content
- `icons` (optional) -- array of Icon objects for UI representation (per MCP spec)
- `from` (optional) -- a resource store key, `resourceStore().key(name)`, whose value the resource serves; FrontMCP sends `notifications/resources/updated` to its subscribers after the value's revision changes, from a write in any process that shares the store (writes close together may be announced once: read the latest value). See [Materialized Resources](#materialized-resources). On `@ResourceTemplate`, `from` is a key family, `resourceStore().family(name)`, and a URI serves the key of its parameters: see [Computed values and templates](#computed-values-and-templates). Up to 1.13.1 a `@ResourceTemplate` with `from` failed at the decorator.
- `enabled` (optional) -- `true`/`false`, or an `EnabledSource` such as `fileSignal('./features.json', 'reports')` that turns the resource on and off while sessions are live. Off: left out of `resources/list`, and `resources/read` and `resources/subscribe` answer `FEATURE_OFF` (403, `data.status` and the source's `data.remedy`); a change sends `notifications/resources/list_changed`. The server's `@FrontMcp({ enabled })` can map resources to their switch by URI instead; both must be on. See [`enabled`](../../create-tool/references/availability.md#enabled--turned-on-and-off-while-sessions-are-live).
- `worker` (optional, Node only) -- `true` or `{ budgetMs }`: `execute()` runs in a worker thread of the server's offload pool, so a CPU-heavy read does not block other calls. The worker has no DI container, scope or request context (`this.get()`, `this.scope`, `this.auth` throw there), and the output crosses back by structured clone. Past `budgetMs` (default `offload.budgetMs`, 30000) the read is refused with `OffloadBudgetExceededError`. See [`offload-cpu-work`](./offload-cpu-work.md).

### Class-Based Pattern

Create a class extending `ResourceContext` and implement `execute(uri, params)`. It must return a `ReadResourceResult`.

```typescript
import { ReadResourceResult } from '@frontmcp/protocol';
import { Resource, ResourceContext } from '@frontmcp/sdk';

@Resource({
  name: 'app-config',
  uri: 'config://app/settings',
  description: 'Current application configuration',
  mimeType: 'application/json',
})
class AppConfigResource extends ResourceContext {
  async execute(uri: string, params: Record<string, string>): Promise<ReadResourceResult> {
    const config = {
      version: '2.1.0',
      environment: 'production',
      features: { darkMode: true, notifications: true },
    };

    return {
      contents: [
        {
          uri,
          mimeType: 'application/json',
          text: JSON.stringify(config, null, 2),
        },
      ],
    };
  }
}
```

### ReadResourceResult Structure

The `ReadResourceResult` returned by `execute()` has this shape:

```typescript
interface ReadResourceResult {
  contents: Array<{
    uri: string;
    mimeType?: string;
    text?: string; // string content
    blob?: string; // base64-encoded binary content
  }>;
}
```

Each content item has a `uri`, optional `mimeType`, and either `text` (string data) or `blob` (base64 binary data).

### Available Context Methods and Properties

`ResourceContext` extends `ExecutionContextBase`, providing:

**Methods:**

- `execute(uri, params)` -- the main method you implement
- `this.get(token)` -- resolve a dependency from DI (throws if not found)
- `this.tryGet(token)` -- resolve a dependency from DI (returns `undefined` if not found)
- `this.fail(err)` -- abort execution, triggers error flow (never returns)
- `this.respond(value)` -- end `execute()` with `value` as its result, normalized like a returned one (up to 1.9.2 it failed with "Resource output not found")
- `this.mark(stage)` -- set active execution stage for debugging/tracking
- `this.fetch(input, init?)` -- HTTP fetch with context propagation
- `this.offload(moduleRef, args, options?)` -- run an exported function of another module in a worker thread and resolve with its result (Node only; see [`offload-cpu-work`](./offload-cpu-work.md))

**Properties:**

- `this.metadata` -- resource metadata from the decorator
- `this.scope` -- the current scope instance
- `this.context` -- the execution context
- `this.signal` -- aborts when the client cancels the read (`notifications/cancelled`, a closed connection)

### Simplified Return Values

FrontMCP automatically normalizes common return shapes into valid `ReadResourceResult` format:

```typescript
@Resource({
  name: 'server-status',
  uri: 'status://server',
  mimeType: 'application/json',
})
class ServerStatusResource extends ResourceContext {
  async execute(uri: string, params: Record<string, string>) {
    // Return a plain object -- FrontMCP wraps it in { contents: [{ uri, text: JSON.stringify(...) }] }
    return { status: 'healthy', uptime: process.uptime() };
  }
}
```

Supported return shapes:

- **Full `ReadResourceResult`**: `{ contents: [...] }` -- passed through as-is
- **Array of content items**: each item with `text` or `blob` is treated as a content entry
- **Plain string**: wrapped into a single text content block
- **Plain object**: serialized with `JSON.stringify` into a single text content block

A value that cannot become content fails the read with `INVALID_OUTPUT`: neither `JSON.stringify()` nor `String()` can turn it into text, as for an object without a prototype that holds a `BigInt`. The error's message, which the server logs and a development server sends, names the problem, such as `Resource output validation failed (Cannot convert object to primitive value)`.

## Materialized Resources

A materialized resource serves a stored value with a revision and an update time. Code writes the value through a typed API, in this process or another one, and FrontMCP answers `resources/subscribe` for the resource and sends `notifications/resources/updated` to its subscribers after the revision changes. A notification is a signal to read again, not one event per revision: writes within `coalesceMs`, or that a polling store sees together, are announced once, and a subscriber reads the latest value. Use it for state that reducers, workers or tools keep up to date, instead of a resource that recomputes on every read and never tells anyone it changed.

```typescript
// src/board.store.ts -- imported by the server and by every process that writes
import { resourceStore } from '@frontmcp/sdk';

export interface Board {
  open: number;
}

export const lens = resourceStore({ storage: { type: 'sqlite', sqlite: { path: '.lens/state.sqlite' } } });
export const board = lens.key<Board>('board', { initial: { open: 0 } });
```

```typescript
// src/apps/main/resources/board.resource.ts
import { MaterializedResourceContext, Resource } from '@frontmcp/sdk';

import { board } from '../../../board.store';

@Resource({ name: 'board', uri: 'board://status', mimeType: 'application/json', from: board })
export class BoardResource extends MaterializedResourceContext {}
```

```typescript
// In a tool, a reducer, a worker, or another process:
await board.set({ open: 3 });
await board.update((current) => ({ open: current.open + 1 })); // runs again if another write came first
const { value, revision, updatedAt } = await board.get();
```

- **`resourceStore({ storage?, pollIntervalMs?, coalesceMs?, onError? })`** -- `storage` is a `createStorage()` config: `memory` (the default, this process only), `sqlite` (every process on one machine that opens the file) or `redis` (every process on the server); other backends have no atomic compare-and-set and are refused. A backend that cannot open fails the server's boot (`fallback` defaults to `'error'`, never a silent switch to memory). Invalid options throw `InvalidResourceStoreError` (`INVALID_RESOURCE_STORE`) where the store is declared. In a browser build, a `redis` or `sqlite` store is refused when it opens (at boot for one a resource serves) with `BrowserStoreUnavailableError`, naming `storage: { type: 'memory' }`; up to 1.10 it failed with the storage layer's error.
- **`key<T>(name, { initial? })`** -- `get()` returns `{ value, revision, updatedAt? }`: revision `0` and `initial` until the first write. Values are stored as JSON, `initial` included, so every read and write returns a JSON copy (a `Date` comes back as its ISO string); an `initial` JSON cannot hold, such as a `BigInt`, throws `InvalidResourceStoreError` where the key is declared. `set(value)` and `update(change)` write atomically in every process (a compare-and-set on memory, Redis and SQLite; `change` may run more than once, so keep it pure) and add 1 to the revision. `subscribe(listener)` calls the listener with the latest snapshot after the revision changes; several writes close together may reach it as one call.
- **`MaterializedResourceContext`** -- serves the value as it is: a string as `text/plain`, anything else as JSON (`mimeType` wins when set), with `_meta['frontmcp/materialized'] = { revision, updatedAt }` (`MATERIALIZED_META_KEY`). A class that extends it without `from` fails the boot. To shape the value, extend `ResourceContext` instead, keep `from`, and read the key in `execute()`: subscribers are still told of every change.
- **How other processes are heard.** SQLite: each process checks `PRAGMA data_version` every `pollIntervalMs` (250) and reads the changed keys only when another process wrote the file. Redis: pub/sub; when a lost connection comes back, each followed key is read again and its subscribers are told if it changed meanwhile. Memory: this process only. Writes to one key within `coalesceMs` (50) are announced once.
- **Who is told.** `resources/subscribe` checks what `resources/read` checks (`availableWhen`, `enabled`, a `featureFlag`, and now `authorities`), so a caller that may not read the resource cannot subscribe to it. For a `skill://` URI that includes the skill: one at whose path is no skill the caller may use is refused with `-32602`, as a read of it is. A 2026-07-28 `subscriptions/listen` stream runs each requested URI through the same `resources:subscribe` flow (once per distinct URI, and for at most 1000 URIs: a longer list is refused with `-32602`) and leaves a refused one out of its acknowledgement. One session holds at most 1000 resource subscriptions: a further `resources/subscribe` answers `INVALID_INPUT` until it unsubscribes from one, and a URI of more than 4096 characters (BC2-547), or one that is not well-formed text (a lone UTF-16 surrogate), is refused with `INVALID_INPUT` on both paths. Each update is checked again before it is sent, through the same flow: on a session, for the caller of its latest request, as that session (an `enabled` source gets its `sessionId`, and the `workerEnv` bindings of the request that subscribed) and without subscribing anything, and not at all once that caller's credentials expired; on a `subscriptions/listen` stream, for the listener, for an acknowledged URI and a resource under one alike (an update of a URI no resource names is checked as the acknowledged URI it sits under). A session's update is sent only if the session, its caller and its subscription are still those that were checked. A caller that lost access (its role changed, the resource was turned off) stops hearing of changes but keeps the subscription, and hears again once access comes back; up to 1.12.2 an acknowledged URI's updates were sent without a check. Hooks on `resources:subscribe` run for each of these checks. Each scope follows only its own resources.
- **Who can write.** The write API is code, not an MCP method: no client can write a value. A client changes one only through a tool you write, and that tool runs through `tools:call-tool` with its own `authorities`, `enabled` and hooks. Any process that can open the store's file or Redis can write, so protect them as you protect the server's data.
- **Caching (2026-07-28).** A materialized read answers `ttlMs: 0`, since another process can change the value at any moment; `cacheScope` follows the usual rule (`public` only for an anonymous read nothing shaped per caller).
- **Topics for other live views.** `store.subscribe(topic, listener)` and `store.publish(topic)` are the same change feed with no value attached (a key's topic is its name): a listener reads the current state. Use them for SSE routes or other views that follow the store. A listener, of a topic or of a key, runs in the request that subscribed it, never in the one that writes; subscribed outside a request, it runs in none. In a browser build without `AsyncContext`, that holds until the listener's first `await`: read what you need of the request before it. Every request's subscription is its own: a function that two requests subscribe is called for each of them, while `store.subscribe()` twice with one function in one request is one subscription. A subscription lasts, and keeps its request in memory, until you call the function that `subscribe()` returned, so a tool or a route that subscribes has to stop what it started.
- **Lifecycle.** The server opens the stores its resources use at boot and closes them at shutdown. A script that writes calls `await store.close()` when it is done. A store's next use after `close()` opens it again. A producer run still going when the store closes does not open it again to store its output: the read that waited for it fails with `ResourceStoreClosedError` (`RESOURCE_STORE_CLOSED`), which is not reported to `onError`. After a close, each computed key counts as dirty, since a reopened `memory` store holds none of its values, so its next read runs `produce` again.

### Computed values and templates

A key can be computed instead of written: `key(name, { produce })` takes a producer, and code that knows the inputs changed calls `markDirty()`. A key family serves a `@ResourceTemplate`: each URI reads the key of its parameters.

```typescript
// src/lens.store.ts
import { resourceStore } from '@frontmcp/sdk';

export const lens = resourceStore();

// Computed in this process: runs on a read of a dirty key, and after markDirty() only while someone subscribes.
export const slowQueries = lens.key('slow-queries', {
  produce: () => db.slowQueries(),
  minIntervalMs: 200, // at least 200 ms from the end of one run to the start of the next
  costFactor: 2, // and at least twice as long as the last run took
});
db.on('query', () => slowQueries.markDirty());

// One key per table: written by any process, or computed with `produce: ({ table }) => ...`.
export const tableStats = lens.family('table-stats', { produce: ({ table }) => db.stats(table) });
db.on('write', (table) => tableStats.key({ table }).markDirty());
```

```typescript
import { MaterializedResourceContext, Resource, ResourceTemplate } from '@frontmcp/sdk';

import { slowQueries, tableStats } from '../../../lens.store';

@Resource({ name: 'slow-queries', uri: 'db://slow-queries', mimeType: 'application/json', from: slowQueries })
export class SlowQueriesResource extends MaterializedResourceContext {}

@ResourceTemplate({
  name: 'table-stats',
  uriTemplate: 'db://tables/{table}/stats',
  mimeType: 'application/json',
  from: tableStats,
})
export class TableStatsResource extends MaterializedResourceContext {}
```

- **`key(name, { produce, minIntervalMs?, costFactor? })`** -- returns a key with `markDirty()`. It is dirty until it first runs in this process, and after each `markDirty()`. A read of a dirty key runs `produce` and waits for it; reads meanwhile share that run. While someone subscribes (a session's `resources/subscribe` or a `subscriptions/listen` stream on its URI, or your own `subscribe()`), a dirty key runs `produce` on a timer. The timer waits at least `minIntervalMs` (50) after the last run and `costFactor` (1) times as long as the last run took, so a burst of dirty marks makes one run and a costly producer runs less often. While no one subscribes, `markDirty()` only marks it, and nothing runs until the next read. A run stores the output as JSON, and the revision moves only when the JSON changed, so subscribers aren't told of an output that stayed the same. A failed run is passed to the store's `onError`, fails the read that started it, and leaves the key dirty, without a rerun until the next dirty mark or read. `set()` and `update()` still write the key directly. The producer runs in the process that declares the key, and `markDirty()` marks it there. On a shared store, the output it writes reaches subscribers in every process.
- **`family(name, { initial? })` and `family(name, { produce, minIntervalMs?, costFactor? })`** -- `family.key(params)` is the key of one parameter set (the same parameters, in any order, give the same key), written or computed as a key is; `produce` gets the parameters. A family keeps the keys of up to 1000 parameter sets, and past that forgets the ones no one subscribes to (a forgotten computed key runs again on its next read). A computed family deletes the stored output of a key it forgets, and stores each output with a one-day expiry renewed by each write, so the records a store holds stay bounded on Redis and SQLite too; a key whose output is gone runs again on its next read. The parameters of one key may take at most 2048 characters percent-encoded and must be well-formed text: `family.key(params)` throws `InvalidInputError` for others, so a read or subscribe of such a URI answers `INVALID_INPUT`. A computed key you keep stays the family's key for its parameters after that: its `markDirty()`, reads and subscriptions reach the key the family serves now.
- **`@ResourceTemplate({ from: family })`** -- a URI reads the key of its parameters through `MaterializedResourceContext`. A session subscribed to a URI is told when that key's revision changes. A URI follows the key of the template that serves it, as `resources/read` finds it. A template's URIs are followed only while they have a subscriber, on the URI as subscribed: a `subscriptions/listen` prefix covers the static resources under it, not a template's URIs. A `from` that is not a key family fails at the decorator.
- **Written keys are unchanged.** A `key(name, { initial? })` that a static resource serves is followed from boot to shutdown, as before. Computed keys and template keys are followed only while their URI has a subscriber.
- **One value for every caller.** A materialized value is shared: `produce(params)` gets the URI's parameters and no caller, and the store's keys hold no session, user or tenant. The producer, and the `onError` report of a run that failed, run outside every request, also when a caller's read starts the run, so code they call finds no caller in the request context. In a browser build without `AsyncContext`, that holds until the producer's first `await`. What keeps callers apart is the entry's `authorities`, which `resources/read` and `resources/subscribe` both check. On a template, the URI's parameters are the input the rule sees, so `authorities: { attributes: { conditions: [{ path: 'claims.tenant', op: 'eq', value: { fromInput: 'tenantId' } }] } }` on `tenant://{tenantId}/report` refuses another tenant's read and subscribe alike. Do not separate callers in an overridden `execute()` or a read hook alone: a subscribe runs neither, and it still starts the producer for that URI and tells the subscriber when its value changes. A subscriber of a resource whose URI is a prefix of a computed static resource's URI also starts that resource's producer, though it hears of its changes only if it may read it, so give such resources URIs that are not prefixes of one another when their callers differ.

## Resource Templates with @ResourceTemplate

### Decorator Options

The `@ResourceTemplate` decorator accepts:

- `name` (required) -- unique resource template name
- `title` (optional) -- human-readable display title for UIs (if omitted, `name` is used)
- `uriTemplate` (required) -- URI pattern with RFC 6570 placeholders: `{paramName}` matches one path segment; `{+paramName}` (reserved expansion) can span several, e.g. `files://{+path}` matches `files://docs/a/b.txt` with `path = "docs/a/b.txt"`. Other RFC 6570 operators are not supported
- `description` (optional) -- human-readable description
- `mimeType` (optional) -- MIME type of the resource content
- `paramsSchema` (optional) -- the template's parameters as a schema: see [Parameters as a schema](#parameters-as-a-schema)
- `icons` (optional) -- array of Icon objects for UI representation (per MCP spec)
- `annotations` (optional) -- MCP annotations (`audience`, `priority`, `lastModified`), listed with the template in `resources/templates/list` (a `clients` profile with `annotations: 'no-numbers'` drops `priority`, as for resources)
- `_meta` (optional) -- free-form metadata listed with the template in `resources/templates/list`; use reverse-DNS prefixed keys
- `enabled` (optional) -- as on `@Resource`: a template that is off is left out of `resources/templates/list`, a read of any URI it matches answers `FEATURE_OFF`, and its completers complete nothing
- `from` (optional) -- a resource store key family, `resourceStore().family(name)`: a URI serves the key of its parameters, and a session subscribed to the URI is told when that key changes. See [Computed values and templates](#computed-values-and-templates)

A `@Resource` whose URI a template also matches answers that URI itself, with its own rules (`authorities`, `enabled`, a feature flag), under any spelling of it: `notes://%73ecret` and `NOTES://secret` read `notes://secret`, not the `notes://{id}` template. An encoded delimiter (`%2F`, `%3F`, `%23` and the other reserved characters of RFC 3986) is not the character itself: `files://host/a%2Fb` and `files://host/a/b` are two URIs. Up to 1.13 a percent-encoded spelling was read by the template.

When a template returns a plain value (an object, a string, or an array of items), each content item's `uri` is based on the URI that was read: `users://42/profile`, or `users://42/profile#0`, `#1` for array items without their own `uri`.

### Class-Based Pattern

Use `@ResourceTemplate` with `uriTemplate` instead of `uri`. Type the `ResourceContext` generic parameter to get typed `params`.

```typescript
import { ReadResourceResult } from '@frontmcp/protocol';
import { ResourceContext, ResourceTemplate } from '@frontmcp/sdk';

@ResourceTemplate({
  name: 'user-profile',
  uriTemplate: 'users://{userId}/profile',
  description: 'User profile by ID',
  mimeType: 'application/json',
})
class UserProfileResource extends ResourceContext<{ userId: string }> {
  async execute(uri: string, params: { userId: string }): Promise<ReadResourceResult> {
    const user = await this.fetchUser(params.userId);

    return {
      contents: [
        {
          uri,
          mimeType: 'application/json',
          text: JSON.stringify(user),
        },
      ],
    };
  }

  private async fetchUser(userId: string) {
    return { id: userId, name: 'Alice', email: 'alice@example.com' };
  }
}
```

When a client reads `users://u-123/profile`, the framework matches the template and passes `{ userId: 'u-123' }` as `params`.

### Templates with Multiple Parameters

```typescript
@ResourceTemplate({
  name: 'repo-file',
  uriTemplate: 'repo://{owner}/{repo}/files/{path}',
  description: 'File content from a repository',
  mimeType: 'text/plain',
})
class RepoFileResource extends ResourceContext<{ owner: string; repo: string; path: string }> {
  async execute(uri: string, params: { owner: string; repo: string; path: string }): Promise<ReadResourceResult> {
    const content = await this.fetchFileContent(params.owner, params.repo, params.path);

    return {
      contents: [
        {
          uri,
          mimeType: this.metadata.mimeType ?? 'text/plain',
          text: content,
        },
      ],
    };
  }

  private async fetchFileContent(owner: string, repo: string, path: string): Promise<string> {
    const response = await this.fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${path}`);
    const data = await response.json();
    return Buffer.from(data.content, 'base64').toString('utf-8');
  }
}
```

### Parameters as a schema

`paramsSchema` validates the values taken from the URI: a Zod raw shape or schema, any Standard Schema (Valibot, ArkType, ...), a TypeBox schema or a plain JSON Schema object, describing an object whose keys are the template's variables. `execute()` gets the value the schema gives.

```typescript
@ResourceTemplate({
  name: 'order',
  uriTemplate: 'orders://{id}',
  paramsSchema: { id: z.coerce.number().int().positive() },
})
class OrderResource extends ResourceContext<{ id: number }> {
  async execute(uri: string, params: { id: number }) {
    return { id: params.id };
  }
}
```

- The URI carries strings: a field that wants a number coerces it (`z.coerce.number()`). When the schema gives values that are not strings, pass their type to `ResourceContext<...>`.
- Invalid parameters answer `-32602` with `data.code: INVALID_INPUT` and each issue's `path` and `message`, on `resources/read` and `resources/subscribe`.
- The template's `authorities` see the value the schema gives as their input (`input.id`, `{ fromInput: 'id' }`): compare the number above with `value: 7`, not `'7'`.
- A schema whose JSON Schema names a property the template has no variable for, or is not an object, stops startup (`ENTRY_SCHEMA_INVALID`). `@ResourceTemplate` checks `execute()`'s `params` against the schema, and `resourceTemplate({ paramsSchema })` types its handler's `params`.

## Function-Style Builders

For simple cases, use `resource()` and `resourceTemplate()` function builders.

**Static resource:**

```typescript
import { resource } from '@frontmcp/sdk';

const SystemInfo = resource({
  name: 'system-info',
  uri: 'system://info',
  mimeType: 'application/json',
})((uri) => ({
  contents: [
    {
      uri,
      text: JSON.stringify({
        platform: process.platform,
        nodeVersion: process.version,
        memoryUsage: process.memoryUsage(),
      }),
    },
  ],
}));
```

**Resource template:**

```typescript
import { resourceTemplate } from '@frontmcp/sdk';

const LogFile = resourceTemplate({
  name: 'log-file',
  uriTemplate: 'logs://{date}/{level}',
  mimeType: 'text/plain',
})((uri, params) => ({
  contents: [
    {
      uri,
      text: `Logs for ${params.date} at level ${params.level}`,
    },
  ],
}));
```

Register them the same way as class resources: `resources: [SystemInfo, LogFile]`.

## Remote and ESM Loading

Load a single resource from an npm package or proxy one from a remote MCP server, by its name there.

**ESM loading** -- the resource named `status` in an npm package, read in-process:

```typescript
const StatusResource = Resource.esm('@my-org/resources@^1.0.0', 'status', {
  metadata: { description: 'Service status from @my-org/resources' },
});
```

**Remote loading** -- the resource (or resource template) named `health` on a remote MCP server:

```typescript
const HealthResource = Resource.remote('https://example.com/mcp', 'health', {
  metadata: { description: 'Health of the example service' },
});
```

Register both like class resources: `resources: [StatusResource, HealthResource]`. The server loads them at startup, before it serves requests:

- Each keeps its own name and URI (no namespace prefix); `metadata` overrides the loaded metadata.
- Entries naming the same package with the same `loader` and `cacheTTL` load it once; entries naming the same URL with the same `transportOptions` and `remoteAuth` share one connection. A `.remote()` entry is what the server listed at startup: unlike `App.remote()`, it is not re-discovered when the server's entries change.
- The resource belongs to the app or server that lists it, so that owner's hooks and plugins apply to reads.
- A package that does not load or a server that is unreachable fails startup with `ExternalEntryLoadError`; a name it does not have fails it with `ExternalEntryNotFoundError`.

## Binary Content with Blob

Return binary data as base64-encoded blobs:

```typescript
@Resource({
  name: 'app-logo',
  uri: 'assets://logo.png',
  description: 'Application logo image',
  mimeType: 'image/png',
})
class AppLogoResource extends ResourceContext {
  async execute(uri: string, params: Record<string, string>): Promise<ReadResourceResult> {
    const { readFileBuffer } = await import('@frontmcp/utils');
    const buffer = await readFileBuffer('/assets/logo.png');

    return {
      contents: [
        {
          uri,
          mimeType: 'image/png',
          blob: buffer.toString('base64'),
        },
      ],
    };
  }
}
```

## Multiple Content Items

A single resource can return multiple content entries:

```typescript
@Resource({
  name: 'dashboard-data',
  uri: 'dashboard://overview',
  description: 'Dashboard overview with metrics and chart data',
  mimeType: 'application/json',
})
class DashboardResource extends ResourceContext {
  async execute(uri: string, params: Record<string, string>): Promise<ReadResourceResult> {
    const metrics = await this.loadMetrics();
    const chartData = await this.loadChartData();

    return {
      contents: [
        {
          uri: `${uri}#metrics`,
          mimeType: 'application/json',
          text: JSON.stringify(metrics),
        },
        {
          uri: `${uri}#charts`,
          mimeType: 'application/json',
          text: JSON.stringify(chartData),
        },
      ],
    };
  }

  private async loadMetrics() {
    return { users: 1500, revenue: 42000 };
  }
  private async loadChartData() {
    return { labels: ['Jan', 'Feb'], values: [100, 200] };
  }
}
```

## Dependency Injection

Resources have access to the same DI utilities as tools:

```typescript
import type { Token } from '@frontmcp/di';

interface CacheService {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
}
const CACHE: Token<CacheService> = Symbol('cache');

@ResourceTemplate({
  name: 'cached-data',
  uriTemplate: 'cache://{key}',
  description: 'Cached data by key',
  mimeType: 'application/json',
})
class CachedDataResource extends ResourceContext<{ key: string }> {
  async execute(uri: string, params: { key: string }): Promise<ReadResourceResult> {
    const cache = this.get(CACHE);
    const value = await cache.get(params.key);

    if (!value) {
      this.fail(`Cache key not found: ${params.key}`);
    }

    return {
      contents: [{ uri, mimeType: 'application/json', text: value }],
    };
  }
}
```

## Registration

Add resource classes (or function-style resources) to the `resources` array in `@FrontMcp` or `@App`.

```typescript
import { App, FrontMcp } from '@frontmcp/sdk';

@App({
  name: 'my-app',
  resources: [AppConfigResource, UserProfileResource, SystemInfo, LogFile],
})
class MyApp {}

@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  resources: [DashboardResource], // can also register resources directly on the server
})
class MyServer {}
```

## URI Validation Rules

All resource URIs are validated per RFC 3986 at metadata level:

- Must have a valid scheme (e.g., `file://`, `https://`, `config://`, `custom://`).
- Scheme-less URIs like `my-resource` will be rejected at registration time.
- Template URIs must also have a valid scheme: `users://{id}` is valid, `{id}/profile` is not.
- URI validation happens at decorator parse time, so errors surface immediately during server startup.
- A URI names one resource per server: when two apps register the same URI (or template), the first app listed serves it, the other is neither listed nor read, and a warning names both. Prefix URIs per app (`desk://config`).

## Nx Generator

Scaffold a new resource using the Nx generator:

```bash
nx generate @frontmcp/nx:resource
```

This creates the resource file, spec file, and updates barrel exports.

## Resource Argument Autocompletion

Resource templates with parameterized URIs can provide autocompletion for their arguments. This is useful when template parameters represent dynamic values that can be searched or enumerated, such as user IDs, product names, or project slugs.

### When to Use

- Template parameters reference entities that exist in a database or external service (user IDs, product names, etc.)
- Clients benefit from discovering valid parameter values without prior knowledge
- The parameter space is searchable or enumerable given a partial input string

### Types

The autocompletion API uses two types from `@frontmcp/sdk`:

```typescript
interface ResourceCompletionResult {
  values: string[];
  total?: number;
  hasMore?: boolean;
}

type ResourceArgumentCompleter = (partial: string) => Promise<ResourceCompletionResult> | ResourceCompletionResult;
```

- `values` -- the list of matching completions for the partial input
- `total` -- optional total number of matches (useful when `values` is a truncated subset)
- `hasMore` -- optional flag indicating additional matches exist beyond what was returned

### How to Implement

There are two approaches, both with full DI access via `this.get()`:

#### Convention-Based (Preferred)

Define a method named `${argName}Completer` on your `ResourceContext` subclass. The framework discovers it automatically -- no override needed.

```typescript
@ResourceTemplate({
  name: 'user-profile',
  description: 'User profile by ID',
  uriTemplate: 'users://{userId}/profile',
  mimeType: 'application/json',
})
class UserProfileResource extends ResourceContext<{ userId: string }> {
  async execute(uri: string, params: { userId: string }) {
    const user = await this.get(UserService).findById(params.userId);
    return { id: user.id, name: user.name, email: user.email };
  }

  async userIdCompleter(partial: string): Promise<ResourceCompletionResult> {
    const users = await this.get(UserService).search(partial);
    return { values: users.map((u) => u.id), total: users.length };
  }
}
```

The naming convention is `${argName}Completer` -- for a URI parameter `{accountName}`, define `accountNameCompleter(partial)`.

#### Override-Based

Override the `getArgumentCompleter(argName)` method for dynamic dispatch across multiple parameters. Return a completer function for argument names you support, or `null` for unknown arguments.

```typescript
getArgumentCompleter(argName: string): ResourceArgumentCompleter | null {
  if (argName === 'userId') {
    return async (partial) => {
      const users = await this.get(UserService).search(partial);
      return { values: users.map((u) => u.id), total: users.length };
    };
  }
  return null;
}
```

Convention-based completers take priority when both are present on the same class.

### Complete Example

A user profile template resource that autocompletes user IDs using the convention-based approach:

```typescript
@ResourceTemplate({
  name: 'user-profile',
  description: 'User profile by ID',
  uriTemplate: 'users://{userId}/profile',
  mimeType: 'application/json',
})
class UserProfileResource extends ResourceContext<{ userId: string }> {
  async execute(uri: string, params: { userId: string }) {
    const user = await this.get(UserService).findById(params.userId);
    return { id: user.id, name: user.name, email: user.email };
  }

  async userIdCompleter(partial: string): Promise<ResourceCompletionResult> {
    const users = await this.get(UserService).search(partial);
    return { values: users.map((u) => u.id), total: users.length };
  }
}
```

When a client requests completions for the `userId` parameter with a partial string like `"al"`, the completer queries the user service and returns matching IDs.

## Common Patterns

| Pattern                | Correct                                                                  | Incorrect                                                               | Why                                                                              |
| ---------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| URI scheme             | `uri: 'config://app/settings'` (valid scheme)                            | `uri: 'app-settings'` (no scheme)                                       | URIs are validated per RFC 3986; scheme-less URIs are rejected at registration   |
| Resource vs template   | `@Resource` for fixed URIs, `@ResourceTemplate` for `{param}` URIs       | Using `@Resource` with `{param}` placeholders                           | Framework selects matching strategy based on decorator type                      |
| Return shape           | Return full `ReadResourceResult` or let FrontMCP normalize plain objects | Manually wrapping every return in `{ contents: [...] }` when not needed | FrontMCP auto-wraps strings, objects, and arrays into valid `ReadResourceResult` |
| Template params typing | `ResourceContext<{ userId: string }>` with typed `params`                | `ResourceContext` with untyped `params: Record<string, string>`         | Generic parameter enables compile-time checking of URI parameters                |
| Binary content         | Use `blob` field with base64 encoding for binary data                    | Returning raw `Buffer` in `text` field                                  | MCP protocol expects base64 in `blob`; `text` is for string content only         |
| Live state             | `@Resource({ uri, from: store.key('board') })` and `board.update(...)`   | Calling `this.notifyResourceUpdated(uri)` after every write by hand     | `from` announces revision changes, including writes from other processes         |

## Verification Checklist

### Configuration

- [ ] Resource class extends `ResourceContext` and implements `execute(uri, params)`
- [ ] `@Resource` has `name` and `uri` with a valid scheme, or `@ResourceTemplate` has `name` and `uriTemplate`
- [ ] Resource is registered in `resources` array of `@App` or `@FrontMcp`
- [ ] `mimeType` is set when the content type is not plain text

### Runtime

- [ ] Resource appears in `resources/list` MCP response
- [ ] Reading the resource URI returns the expected `ReadResourceResult`
- [ ] Template parameters are extracted correctly from the URI
- [ ] Binary resources return valid base64 in the `blob` field
- [ ] DI dependencies resolve correctly via `this.get()`

### Materialized resources

- [ ] The store is declared once, in a module the server and every writer import
- [ ] A materialized `@Resource` has `from: store.key(...)` and extends `MaterializedResourceContext` (or reads the key itself)
- [ ] A materialized `@ResourceTemplate` has `from: store.family(...)`
- [ ] A computed key's inputs call `markDirty()` when they change, in the process that declares the key
- [ ] Processes that must hear each other use a `sqlite` or `redis` store, not `memory`
- [ ] `update(change)` callbacks are pure: they can run more than once
- [ ] A writer script calls `store.close()` before it exits

### Autocompletion

- [ ] Template resources with dynamic params define `${argName}Completer` methods or override `getArgumentCompleter()`
- [ ] Completer returns `{ values, total?, hasMore? }` matching the partial input
- [ ] Completers use `this.get()` for DI (both convention and override patterns support full DI)

## Troubleshooting

| Problem                                            | Cause                                            | Solution                                                                           |
| -------------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Resource not appearing in `resources/list`         | Not registered in `resources` array              | Add resource class to `@App` or `@FrontMcp` `resources` array                      |
| URI validation error at startup                    | Missing or invalid URI scheme                    | Ensure URI has a scheme like `config://`, `https://`, or `custom://`               |
| Template parameters are empty                      | Using `@Resource` instead of `@ResourceTemplate` | Switch to `@ResourceTemplate` with `uriTemplate` containing `{param}` placeholders |
| Binary content is garbled                          | Returning raw buffer in `text` field             | Use `blob: buffer.toString('base64')` instead of `text` for binary data            |
| `this.get(TOKEN)` throws ProviderNotAvailableError | Provider not registered in scope                 | Register provider in `providers` array of `@App` or `@FrontMcp`                    |
| Subscribers never hear another process's writes    | The store is `memory`                            | Use `storage: { type: 'sqlite', ... }` or `redis` in the store both processes use  |
| `INVALID_RESOURCE_STORE` at boot                   | Bad store options, or no `from` on the class     | Fix the option named in the message, or add `from: store.key(...)`                 |

## Examples

| Example                                                                               | Level        | Description                                                                          |
| ------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------ |
| [`basic-static-resource`](../examples/create-resource/basic-static-resource.md)       | Basic        | A static resource that exposes application configuration at a fixed URI.             |
| [`binary-and-multi-content`](../examples/create-resource/binary-and-multi-content.md) | Advanced     | A resource serving binary blob data and a resource returning multiple content items. |
| [`parameterized-template`](../examples/create-resource/parameterized-template.md)     | Intermediate | A resource template with typed URI parameters and argument autocompletion.           |
| [`materialized-resource`](../examples/create-resource/materialized-resource.md)       | Intermediate | A resource serving a stored value that another process updates, with live updates.   |

> See all examples in [`examples/create-resource/`](../examples/create-resource/)

## Reference

- [Resources Documentation](https://frontmcp.dev/reference/sdk/resource)
- Related skills: `create-tool`, `create-prompt`, `create-provider`, `create-agent`
