---
name: create-provider
description: Create singleton DI providers for database pools, API clients, and shared services
---

# Creating Providers (Dependency Injection)

Providers are singleton services — database pools, API clients, config objects — that tools, resources, prompts, and agents can access via `this.get(token)`.

## When to Use This Skill

### Must Use

- Multiple tools, resources, or agents need a shared database connection pool
- API clients or external service connections must be singleton (not recreated per request)
- You need async one-time setup before any tool runs (use `onBootstrap()` or `AsyncProvider({ useFactory })`)

### Recommended

- Centralizing configuration values as a type-safe injectable object
- Sharing a cache layer (Map, Redis) across all execution contexts
- Providing environment-specific settings (API URLs, feature flags) via DI

### Skip When

- The service is only used by a single tool and has no lifecycle (inline it in the tool)
- You need to build an executable action for AI clients (see `create-tool`)
- You need autonomous LLM-driven orchestration (see `create-agent`)

> **Decision:** Use this skill when you need a shared, singleton service that tools, resources, and agents access via `this.get(token)`. A GLOBAL provider can implement `onBootstrap()`, `onReady()` and `onShutdown()` (see [Provider Lifecycle](#provider-lifecycle)): do async setup in `onBootstrap()` or an `AsyncProvider({ useFactory })`, and release connections in `onShutdown()`. `onInit` / `onDestroy` are not hooks FrontMCP calls.

## Step 1: Define a Token

Tokens identify providers in the DI container:

```typescript
import type { Token } from '@frontmcp/di';

// Define a typed token
interface DatabaseService {
  query(sql: string, params?: unknown[]): Promise<unknown[]>;
}

const DB_TOKEN: Token<DatabaseService> = Symbol('DatabaseService');
```

## Step 2: Create the Provider

`@Provider` is a class decorator. There are two patterns depending on whether
your provider needs async setup:

**Pattern A — sync setup (no async I/O at boot):** decorate the class, do the
work in the constructor.

```typescript
import { Provider } from '@frontmcp/sdk';

@Provider({ name: 'ConfigProvider' })
class ConfigProvider {
  // Constructor runs synchronously the first time the class is resolved;
  // a thrown error here aborts startup (fail-fast).
  readonly apiBaseUrl = process.env.API_BASE_URL ?? 'https://api.example.com';
  readonly maxRetries = Number(process.env.MAX_RETRIES ?? 3);
}
```

**Pattern B — async setup (e.g., open a connection pool):** use `AsyncProvider`
factory. The framework `await`s `useFactory` before any tool can resolve the
token, so the pool is guaranteed to be open by the time `this.get(...)` returns.

```typescript
import { createPool, type Pool } from 'your-db-driver';

import { AsyncProvider, ProviderScope, type OnShutdown } from '@frontmcp/sdk';

class DatabasePool implements DatabaseService, OnShutdown {
  constructor(private readonly pool: Pool) {}

  async query(sql: string, params?: unknown[]) {
    return this.pool.query(sql, params);
  }

  // Runs at shutdown, after the requests in flight and every provider that depends on this one
  async onShutdown() {
    await this.pool.end();
  }
}

export const databaseProvider = AsyncProvider({
  provide: DB_TOKEN,
  name: 'DatabaseProvider',
  scope: ProviderScope.GLOBAL,
  inject: () => [] as const,
  useFactory: async (): Promise<DatabaseService> => {
    const pool = await createPool({
      connectionString: process.env.DATABASE_URL,
      max: 20,
    });
    return new DatabasePool(pool);
  },
});
```

`inject` names the providers `useFactory` receives, in order: a function that returns the tokens
(`() => [Settings] as const`), or, in a JavaScript config, the list itself (`[Settings]`). Without it the factory
receives no arguments.

`scope` is `ProviderScope.GLOBAL` (the default: one instance per process/worker, right for
pools and clients) or `ProviderScope.CONTEXT` (one instance per request). A client that opens a
session (MCP before 2026-07-28) keeps one CONTEXT instance for the session the server verified;
any other caller, such as one with a token under 2026-07-28, gets new instances on every request,
never another caller's. State that must outlive a request belongs in a GLOBAL provider or in
storage keyed by the caller's identity.

## Step 3: Register in @App or @FrontMcp

```typescript
@App({
  name: 'MyApp',
  providers: [databaseProvider], // App-scoped provider (factory)
  tools: [QueryTool, InsertTool],
})
class MyApp {}

// OR at server level: one instance shared by every app and endpoint of the server
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  providers: [databaseProvider], // Server-scoped provider
})
class Server {}
```

A config object takes the same `providers`, `AsyncProvider` factories included, wherever it goes: `FrontMcpInstance.runStdio(config)`, `bootstrap(config)`, `createDirect(config)` and `runUnixSocket({ ...config, socketPath })`.

Besides a `@Provider` class and a factory, `providers` takes a value or class binding, `{ provide, useValue }` or `{ provide, useClass }`. `name` is optional everywhere and shows in logs and errors. It defaults to the class name for a `@Provider()` class, and to the token's name for a provider object: the class name, a symbol's description or a string token. Up to 1.10.15, every provider needed a `name`. Up to 1.9.0, `@FrontMcp`, `@App`, `@Plugin` and `@Agent` refused `useClass` objects, and `useValue` objects unless the value was an instance of a `@Provider` class.

## Step 4: Use in Tools

Access providers via `this.get(token)` in any context (ToolContext, ResourceContext, PromptContext, AgentContext):

```typescript
@Tool({
  name: 'query_users',
  description: 'Query users from the database',
  inputSchema: {
    filter: z.string().optional(),
    limit: z.number().default(10),
  },
  outputSchema: {
    users: z.array(z.object({ id: z.string(), name: z.string(), email: z.string() })),
  },
})
class QueryUsersTool extends ToolContext {
  async execute(input: { filter?: string; limit: number }) {
    const db = this.get(DB_TOKEN); // Get the database provider
    const users = await db.query('SELECT id, name, email FROM users WHERE name LIKE $1 LIMIT $2', [
      `%${input.filter ?? ''}%`,
      input.limit,
    ]);
    return { users };
  }
}
```

### Safe Access

```typescript
// Throws if not registered
const db = this.get(DB_TOKEN);

// Returns undefined if not registered
const db = this.tryGet(DB_TOKEN);
if (!db) {
  this.fail(new Error('Database not configured'));
}
```

## File Layout

Once a provider grows past a single class, a flat `src/providers/<slug>.provider.ts` becomes ambiguous: helpers, internal types, schema fragments, and the spec file all need somewhere to go. The recommended convention is **one folder per provider**, co-locating the class, the spec, an optional barrel, and any helpers:

```text
src/providers/<provider-slug>/
├── index.ts                            # barrel: re-exports class, factory, public types
├── <provider-slug>.provider.ts         # @Provider class and/or AsyncProvider factory
├── <provider-slug>.provider.spec.ts    # unit tests
├── types.ts                            # (optional) internal types / token interfaces
└── <helper>.ts (+ .spec.ts)            # (optional) per-provider helpers
```

Plus a top-level `src/providers/index.ts` barrel re-exporting each subfolder:

```typescript
// src/providers/index.ts
export * from './task-store';
export * from './config';
export * from './redis';
```

### Naming rules

- **Folder slug**: `kebab-case`, matches the provider's primary purpose (`task-store`, `redis`, `api-client`).
- **Class file**: `<slug>.provider.ts` — matches the in-tree demo-app convention (`apps/demo/src/apps/expenses/providers/redis.provider.ts`) and what the Nx generator emits.
- **Spec file**: `<slug>.provider.spec.ts` — co-located with source per the repo's `.spec.ts` convention (CLAUDE.md).
- **Barrel**: `index.ts`, re-exporting the class, the `AsyncProvider` factory (if any), and any public types/tokens.

### Single-file vs folder — when to fold

A trivial provider (e.g. a `Map`-based cache, a pure DTO with no helpers) does NOT need its own folder; promote to a folder as soon as the provider grows. Use this rubric:

| Provider shape                                         | Layout                                                  | Why                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Pure DTO (e.g. `extends Map`, no methods, no helpers)  | Single file `<slug>.provider.ts` under `src/providers/` | A folder for a 5-line class is over-architected                                |
| Provider with a spec file                              | Folder                                                  | Keeps source and spec adjacent; matches CLAUDE.md `.spec.ts` rule              |
| Provider with helpers, types, or schema fragments      | Folder                                                  | Helpers/types are private to the provider; folder boundary makes that explicit |
| `AsyncProvider({ useFactory })` with non-trivial setup | Folder                                                  | Factory + class + setup helpers cluster naturally                              |
| Multiple related providers sharing helpers             | Folder per provider + sibling `_shared/` folder         | Avoids leaking helpers into the top-level `providers/` namespace               |

### Cross-provider imports

Cross-provider imports go through the **subfolder barrel**, not into another provider's internals:

<!-- prettier-ignore -->
```typescript
// ✅ Good — imports through the subfolder barrel
import { TaskStoreProvider } from '../task-store';

// ❌ Bad — top-level barrel for sibling imports causes circular-init churn
import { TaskStoreProvider } from '..';
// ❌ Bad — reaches into another provider's implementation file
import { TaskStoreProvider } from '../task-store/task-store.provider';
```

Tool → provider imports follow the same rule:

```typescript
// ✅ Good — tool imports the provider's public surface from its barrel
import { TaskStoreProvider } from '../../providers/task-store';
```

### Same convention for tools and resources

The folder layout applies to `create-tool` and `create-resource` too. Once a tool grows a `<slug>.schema.ts` or a resource grows a content helper, promote it to `src/tools/<slug>/` or `src/resources/<slug>/` with the same barrel + spec layout. (Tracked separately in issue #405 for `create-tool`.)

## Common Provider Patterns

### Configuration Provider

```typescript
interface AppConfig {
  apiBaseUrl: string;
  maxRetries: number;
  debug: boolean;
}

const CONFIG_TOKEN: Token<AppConfig> = Symbol('AppConfig');

@Provider({ name: 'ConfigProvider' })
class ConfigProvider implements AppConfig {
  readonly apiBaseUrl = process.env.API_BASE_URL ?? 'https://api.example.com';
  readonly maxRetries = Number(process.env.MAX_RETRIES ?? 3);
  readonly debug = process.env.DEBUG === 'true';
}
```

### HTTP API Client Provider

```typescript
interface ApiClient {
  get(path: string): Promise<unknown>;
  post(path: string, body: unknown): Promise<unknown>;
}

const API_TOKEN: Token<ApiClient> = Symbol('ApiClient');

@Provider({ name: 'ApiClientProvider' })
class ApiClientProvider implements ApiClient {
  // Read env in the constructor and fail fast on missing values.
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor() {
    const baseUrl = process.env.API_URL;
    const apiKey = process.env.API_KEY;
    if (!baseUrl || !apiKey) {
      throw new Error('ApiClientProvider: API_URL and API_KEY must be set');
    }
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
  }

  async get(path: string) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    return res.json();
  }

  async post(path: string, body: unknown) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.json();
  }
}
```

### Cache Provider

```typescript
const CACHE_TOKEN: Token<Map<string, unknown>> = Symbol('Cache');

@Provider({ name: 'CacheProvider' })
class CacheProvider extends Map<string, unknown> {
  // Map is already a valid provider - no lifecycle needed
}
```

## Provider Lifecycle

A GLOBAL provider (a `@Provider` class, a `useClass` or `useValue` object, or the value an `AsyncProvider` factory returns) can implement any of four hooks. CONTEXT-scoped providers get none: a request builds them.

| Hook                      | Interface      | Runs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | When it fails                                                                                                                                                                         |
| ------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onBootstrap()`           | `OnBootstrap`  | Once the provider is built: after its dependencies' `onBootstrap()`, before any provider that depends on it is built, and before tools, resources and prompts are listed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Startup fails with `ProviderBootstrapError` (`PROVIDER_BOOTSTRAP_FAILED`), naming the provider, once the other apps finish building and every provider that bootstrapped is shut down |
| `onReady()`               | `OnReady`      | Once the server serves: HTTP or Unix socket listening, stdio connected, before `createDirect()` or `connect()` returns, a serverless or fetch handler built (on the edge, by its first request). In dependency order, once                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Logged as an error; the server keeps serving and the other `onReady()` hooks still run                                                                                                |
| `onShutdown()`            | `OnShutdown`   | At shutdown (SIGTERM / SIGINT, `shutdown()`, `dispose()`, `close()`, a stdio client closing stdin or exiting), over HTTP or a socket after the requests in flight finish. In reverse order: an app's providers before the server's, a provider before its dependencies                                                                                                                                                                                                                                                                                                                                                                                                                             | Logged as a warning; after `lifecycle.shutdownHookTimeoutMs` (default 3000 ms) shutdown moves on                                                                                      |
| `onSessionEnd(sessionId)` | `OnSessionEnd` | When a session ends: its client sent DELETE (the DELETE answers once the hooks ran) or closed its legacy SSE stream or in-process connection, the server released it (idle, expired, or to make room for another), or it ended through another instance. Once on every instance that hears of the end, so it must be safe to run twice. Not when the server stops, or when another node takes the session over: the session may go on. Nor for a session that never began (its `initialize` was refused, or its client left before sending a request), unless a DELETE ends it by its id: another instance may have served it. The server's providers, then the endpoint's, its apps' and plugins' | Logged as a warning; after `lifecycle.shutdownHookTimeoutMs` (default 3000 ms) the next hook runs                                                                                     |

```typescript
import { FrontMcp, Provider, type OnBootstrap, type OnReady, type OnShutdown } from '@frontmcp/sdk';

@Provider({ name: 'SearchIndex' })
class SearchIndex implements OnBootstrap, OnReady, OnShutdown {
  private refresh?: ReturnType<typeof setInterval>;

  async onBootstrap() {
    await this.load(); // a throw here stops the server from starting
  }

  onReady() {
    this.refresh = setInterval(() => void this.load(), 60_000); // only once the server serves
  }

  async onShutdown() {
    clearInterval(this.refresh);
    await this.flush();
  }

  private async load() {
    /* ... */
  }

  private async flush() {
    /* ... */
  }
}

@FrontMcp({
  info: { name: 'search', version: '1.0.0' },
  apps: [SearchApp],
  providers: [SearchIndex],
  lifecycle: { shutdownHookTimeoutMs: 10_000 }, // per onShutdown() hook
})
class Server {}
```

Each process runs its own `onReady()` timer, which suits a per-process cache. Work that must run in one process of the
machine, project or cluster at a time (pruning a shared cache, compacting a file, a report on a cron schedule) belongs
in a `@Duty` provider instead (see `create-duty`).

`lifecycle.exitWhenOrphaned` decides whether the server also shuts down this way when it is orphaned: its parent process exits or, under stdio, stdin ends. It is on by default for `runStdio()`, so a stdio server whose client dies runs `onShutdown()` and exits 0 instead of running on; `false` turns it off. It is off by default for the HTTP server and `runUnixSocket()`, whose daemons usually outlive the process that started them; `true` turns it on.

| Setup need                                         | Pattern                                                               | Cleanup        |
| -------------------------------------------------- | --------------------------------------------------------------------- | -------------- |
| Sync: read env, build a Map                        | `@Provider({ name })` + constructor (throw on missing config)         | None           |
| Async: open a pool, fetch a remote schema          | `onBootstrap()`, or an `AsyncProvider({ provide, name, useFactory })` | `onShutdown()` |
| Background work that should run only while serving | `onReady()`                                                           | `onShutdown()` |

- Hooks are found by method name. A provider that already had a method called `onBootstrap`, `onReady` or `onShutdown` has it called since 1.11, with no arguments, and one called `onSessionEnd` since 2.0, with the session id. That includes a third-party client registered with `useValue` or returned by a factory (an SDK's `onReady(callback)`, for example): wrap such a client in a provider class.
- A server provider (`@FrontMcp({ providers })`) is one instance for the whole server (2.0): every endpoint (the root, each `standalone` app, each app of `splitByApp`) uses it, its `onBootstrap()` runs once before the endpoints are built, `onReady()` once after all of them, and `onShutdown()` once after every endpoint has stopped. `perEndpoint: true` on a server provider builds one per endpoint instead, as 1.x did for all of them; only such a provider may inject the endpoint's own tokens (`ScopeEntry`, `FrontMcpContextStorage`, `EventPublisher`, ...), and a shared one that does fails startup with `ServerProviderScopeTokenError`. `@App({ providers })` refuses `perEndpoint`. A `CONTEXT` provider is still built per request.
- A `useValue` object registered in more than one place of a server runs its hooks once for that server. Its `onShutdown()` runs once every scope that holds it has shut down its own providers, so the providers that depend on it shut down first.
- A lazy app's providers are built when a call loads the app (see `multi-app-composition`), and outside that call's request, as at startup: their constructors, `onBootstrap()`, `onReady()` and the work these start see no caller. The platform bindings of that call stay readable in the request context (`platformEnv` of the `FrontMcpContextStorage` store).
- `onReady()` is awaited: `createDirect()`, `connect()` and the handlers return, and `bootstrap()` and `runStdio()` install their SIGTERM / SIGINT handlers, once every `onReady()` has settled. Start long work there without awaiting it, as `SearchIndex` does.
- A host you assemble from `FrontMcpInstance.createForGraph()` runs the `onReady()` hooks itself, with `instance.emitProvidersReady()`.
- `frontmcp build` (and `skills install` / `skills export --from-entry`) boots the server only to read its entries: providers are built and `onBootstrap()` and `onShutdown()` run, `onReady()` never does. So does `connect(config, { mode: 'manifest' })`. A provider that connects in its constructor, factory or `onBootstrap()` connects at build time too: make it fail fast when the service is unreachable (the build stops waiting for a boot after 60 s).
- Serverless and edge handlers are never shut down, so `onShutdown()` does not run there.
- On SIGTERM the process still exits at the shutdown deadline (10 s, 5 s under stdio), whatever hooks are left.

## Providers Without a Server: `createContainer()`

`createContainer()` builds the provider graph a server would (same tokens, scopes and `onBootstrap()` order) without tools, resources, prompts, flows or a transport. Use it in scripts, migrations and tests that need a provider but not an MCP server.

```typescript
import { createContainer } from '@frontmcp/sdk';

import { serverConfig } from './server-config'; // the object you pass to @FrontMcp, kept free of the decorator

const container = await createContainer(serverConfig); // or { providers, apps, logging, lifecycle }
try {
  const db = container.get(DB_TOKEN);
  await db.query('UPDATE users SET migrated = true');
} finally {
  await container.dispose(); // runs onShutdown(), the apps' providers first
}
```

- It builds the server-level `providers`, then the `providers` of each local `@App` in `apps`. Remote apps, plugins and the other options of a server config are ignored.
- `get(token)` looks at the server-level providers first, then each app's in order, and throws `ProviderNotAvailableError` when nothing registers the token; `tryGet(token)` returns `undefined` instead. A CONTEXT-scoped provider throws `ProviderScopedAccessError`: only a request builds it.
- `onReady()` never runs: nothing is served. `FrontMcpLogger` can be injected, and `FrontMcpConfig` is the object you passed; `Scope` cannot, since there is none.
- A `@Duty` or `@Worker` provider is built but never started, so a script runs no background work. `runBackground: true` starts them (each one's own `onReady()` first) and needs `info: { name }`, the server's name, so they share its leases; pass the server's `redis` too when it has one (`scope: 'cluster'` needs it); `dispose()` stops them (see `create-duty` and `create-worker`). `runDuties: true`, the older name, does the same.
- A failing `onBootstrap()` rejects with `ProviderBootstrapError` after the providers that bootstrapped are shut down.
- It runs in Node, and in the browser when the providers do.
- Import the config from a module without `@FrontMcp`: importing a decorated class starts the server.

### Starting a Server on a Container

Two hosts in one process (an MCP server beside a web app, a direct server beside an HTTP one) share one container
when each is started with `{ container }` in its config (since 1.14): `FrontMcpInstance.bootstrap()`, `createDirect()`,
`createFetchHandler()`, `createHandler()`, `runStdio()` and every other entry that takes a config.

```typescript
import { createContainer, FrontMcpInstance } from '@frontmcp/sdk';

import { serverConfig } from './server-config';

const container = await createContainer(serverConfig);
await FrontMcpInstance.bootstrap({ ...serverConfig, container }); // the MCP server
const direct = await FrontMcpInstance.createDirect({ ...serverConfig, container }); // a second host, same instances
```

- Each GLOBAL provider the container built is used as it is: the server-level ones, and the own providers of the apps
  it was given (matched by app class). None is built, or bootstrapped, again. The container's other server-level
  providers are added to the server's `providers`, so `{ info, apps, container }` sees them all, and their hooks run
  for every app's entries, as a declared server-level provider's do. A provider or app the container did not build is
  built by the server as usual, and CONTEXT-scoped providers, the container's included, are built per request.
- A provider the server declares CONTEXT-scoped whose token the container built as one instance (for example
  `{ provide: X, useClass: X }` in the container, which is GLOBAL whatever `@Provider({ scope })` says) is refused
  with `ContainerProviderScopeError` (`CONTAINER_PROVIDER_SCOPE`), so one caller's instance is never every caller's.
  Give it the same scope in both, or list it in only one of them.
- The first server that serves runs their `onReady()` once, however many start on the container, and starts their
  `@Duty` and `@Worker` work, unless the container started it (`runBackground: true`). A server that starts meanwhile
  waits for those `onReady()` runs too: `createDirect()` and `connect()` resolve after them, while an HTTP or stdio
  server runs them just after it starts listening, so a request that arrives in between is served before they end. So
  does an instance that servers on the container share
  without the container having built it, such as one `useValue` object in each config: the first of them that serves
  runs its `onReady()`, and the others wait for that run. They run in build order with the server's own providers, so
  a provider of the server's that injects one of the container's is readied after it.
- A server's shutdown leaves them running. `dispose()` runs their `onShutdown()` once no server on the container still
  holds them; when the container is disposed first, the last server to shut down runs it.
- A disposed container is refused with `ContainerDisposedError` (`CONTAINER_DISPOSED`), also when it is disposed while
  a server on it is still starting, and a `container` that `createContainer()` did not make with
  `container must be a container createContainer() made`.
- The instances were built with the container's config: a provider that injects `FrontMcpConfig` or `FrontMcpLogger`
  got the container's.

## Nx Generator

```bash
nx generate @frontmcp/nx:provider my-provider --project=my-app
```

The generator currently writes a single `<slug>.provider.ts` directly into `src/providers/`. Promote it to the folder layout above as soon as you add a spec file or helpers — see [File Layout](#file-layout).

## Verification

```bash
# Start server — providers initialize on startup
frontmcp dev

# Call a tool that uses the provider
# If provider fails to init, you'll see an error at startup
```

## Common Patterns

| Pattern               | Correct                                                                                           | Incorrect                                                               | Why                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Token definition      | `const DB: Token<DbService> = Symbol('DbService')` (typed Symbol)                                 | `const DB = 'database'` (string literal)                                | Typed `Token<T>` enables compile-time type checking on `this.get()`                          |
| DI resolution         | `this.get(TOKEN)` with error handling                                                             | `this.tryGet(TOKEN)!` with non-null assertion                           | `get` throws a clear `ProviderNotAvailableError`; non-null assertions hide failures          |
| Lifecycle             | `onBootstrap()` or `AsyncProvider({ useFactory })` for async setup; `onShutdown()` for cleanup    | `onInit()` / `onDestroy()`, or a `close()` the host must remember       | FrontMCP calls `onBootstrap`, `onReady` and `onShutdown` in dependency order; no other names |
| Registration scope    | Register at `@App` level for app-scoped, `@FrontMcp` for server-scoped                            | Registering same provider in multiple apps                              | Server-scoped providers are shared; duplicating causes multiple instances                    |
| Config provider       | `readonly` properties from `process.env`                                                          | Mutable properties that change at runtime                               | Providers are singletons; mutable state can cause race conditions                            |
| File layout           | `src/providers/<slug>/` folder with `index.ts` + `<slug>.provider.ts` + `<slug>.provider.spec.ts` | Flat `src/providers/<slug>.provider.ts` once helpers or a spec exist    | Co-locates source, tests, helpers; barrel hides internals — see [File Layout](#file-layout)  |
| Cross-provider import | `import { TaskStoreProvider } from '../task-store'` (subfolder barrel)                            | `import { TaskStoreProvider } from '../task-store/task-store.provider'` | Subfolder barrel hides internals; reaching past it couples consumers to implementation files |

## Verification Checklist

### Configuration

- [ ] Provider class has the `@Provider()` decorator (or factory uses `AsyncProvider`)
- [ ] Token is defined with `Token<T>` using a `Symbol` and typed interface
- [ ] Provider (class or `AsyncProvider` factory) is registered in `providers` array of `@App` or `@FrontMcp`
- [ ] Sync setup happens in the constructor (throws fast on missing config)
- [ ] Async setup uses `onBootstrap()` or `AsyncProvider({ useFactory })`; the framework awaits it before resolution
- [ ] Each provider lives in its own `src/providers/<slug>/` folder once it has a spec, helpers, or internal types (single-file is fine for trivial providers — see the [File Layout](#file-layout) rubric)

### Runtime

- [ ] Server starts without provider initialization errors
- [ ] `this.get(TOKEN)` resolves the provider in tools, resources, and agents
- [ ] Provider is a singleton (same instance across all contexts)
- [ ] Resource-owning providers release them in `onShutdown()`
- [ ] A provider whose `onBootstrap()` throws stops startup with `ProviderBootstrapError` naming it
- [ ] Missing provider throws `ProviderNotAvailableError` with a clear message

## Troubleshooting

| Problem                                   | Cause                                                   | Solution                                                                                      |
| ----------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `ProviderNotAvailableError` at runtime    | Provider not registered in scope                        | Add provider (class or `AsyncProvider` factory) to `providers` array in `@App` or `@FrontMcp` |
| Provider constructor throws at startup    | Missing environment variable or unreachable service     | Validate env in the constructor; restart with the missing config supplied                     |
| `AsyncProvider` factory rejects           | Async setup error (DB unreachable, schema fetch failed) | The factory error aborts boot — fix the dependency or wrap with retry inside `useFactory`     |
| Multiple instances of same provider       | Registered in multiple apps instead of server level     | Move to `@FrontMcp` `providers` for shared, server-scoped access                              |
| Type mismatch on `this.get(TOKEN)`        | Token typed with wrong interface                        | Ensure `Token<T>` generic matches the provider's implemented interface                        |
| Resources leak on shutdown                | Nothing releases them                                   | Release them in `onShutdown()`                                                                |
| `ProviderBootstrapError` at startup       | A provider's `onBootstrap()` threw                      | The message names the provider and the cause; fix it, or catch inside `onBootstrap()`         |
| `onShutdown() did not finish within N ms` | The hook outlasted `lifecycle.shutdownHookTimeoutMs`    | Make the hook faster, or raise `lifecycle.shutdownHookTimeoutMs`                              |

## Examples

| Example                                                                               | Level        | Description                                                                                                                                                                 |
| ------------------------------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`basic-database-provider`](../examples/create-provider/basic-database-provider.md)   | Basic        | A provider that manages a database connection pool, bound through `AsyncProvider({ useFactory })` so the pool is opened before any tool runs, and closed in `onShutdown()`. |
| [`config-and-api-providers`](../examples/create-provider/config-and-api-providers.md) | Intermediate | A configuration provider and an HTTP API client provider, organized as one folder per provider with co-located specs and barrels.                                           |

> See all examples in [`examples/create-provider/`](../examples/create-provider/)

## Reference

- [Providers Documentation](https://frontmcp.dev/reference/sdk/provider)
- Related skills: `create-tool`, `create-resource`, `create-agent`, `create-prompt`
