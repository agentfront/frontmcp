---
name: multi-app-composition
description: Compose multiple @App classes, lazy apps imported on their first call, ESM packages, and remote MCP servers into a single FrontMCP gateway
---

# Multi-App Composition

Compose multiple `@App` classes into a single `@FrontMcp` server. Each app contributes its own tools, resources, prompts, skills, and plugins. Apps can be local classes, lazy apps imported on their first call, npm packages loaded at runtime, or remote MCP servers proxied through your gateway.

## When to Use This Skill

### Must Use

- Composing multiple `@App` classes with separate domains into a single `@FrontMcp` server
- Aggregating external MCP servers via `app.remote()` or npm packages via `app.esm()` into a unified gateway
- Configuring per-app authentication modes (e.g., one app public, another requiring OAuth)
- Importing an app's code only on its first call (`{ name, lazy: () => import('./billing.app') }`), so a server with many apps starts fast

### Recommended

- Setting up shared tools, resources, or plugins that span all apps in the server
- Isolating apps with `standalone: true` or `standalone: 'includeInParent'` for scoped auth or session separation
- Namespacing tools from multiple apps or remote servers to prevent naming collisions

### Skip When

- Your server has a single logical domain with one `@App` class (see `project-structure-standalone`)
- You are scaffolding an Nx monorepo workspace and need generator commands (see `project-structure-nx`)
- You need to create individual tools, resources, or prompts rather than compose apps (see `create-tool`)

> **Decision:** Use this skill when you need to compose two or more apps -- local, ESM, or remote -- into a single FrontMCP server with shared or scoped capabilities.

## Local Apps

A local app is a TypeScript class decorated with `@App`. It declares tools, resources, prompts, skills, plugins, providers, agents, jobs, and workflows inline.

The `@App` decorator accepts `LocalAppMetadata`:

```typescript
import { App } from '@frontmcp/sdk';

@App({
  id: 'billing', // string (optional) - unique identifier
  name: 'Billing', // string (required) - display name
  description: 'Payment tools', // string (optional)
  tools: [ChargeCardTool, RefundTool],
  resources: [InvoiceResource],
  prompts: [BillingSummaryPrompt],
  skills: [BillingWorkflowSkill],
  plugins: [AuditLogPlugin], // scoped to this app only
  providers: [StripeProvider],
  agents: [BillingAgent],
  jobs: [ReconcileJob],
  workflows: [MonthlyBillingWorkflow],
  auth: { mode: 'remote', provider: 'https://auth.billing.com', clientId: process.env['BILLING_OAUTH_CLIENT_ID']! },
  standalone: false, // default - included in multi-app server
})
export class BillingApp {}
```

Register it in the server:

```typescript
@FrontMcp({
  info: { name: 'gateway', version: '1.0.0' },
  apps: [BillingApp, InventoryApp, SupportApp],
})
export default class Server {}
```

## ESM Apps (npm Packages)

Load an npm package at runtime using `app.esm()`. The package is fetched and cached, and every kind of entry it exports is served as a local `@App`'s is: its `tools`, `resources` and `prompts` under the namespace, its `skills`, `agents`, `jobs` and `workflows` under their own names, and its `providers` for the package's own entries. Up to 1.11.2 only tools, resources and prompts were loaded, and the server warned about the rest.

```typescript
import { app, FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'gateway', version: '1.0.0' },
  apps: [app.esm('@acme/tools@^1.0.0', { namespace: 'acme' }), app.esm('@org/analytics@latest')],
})
export default class Server {}
```

`@org/analytics` sets no `namespace`, so its tools are named after the unscoped package name: `analytics.<tool>`. The app id follows the namespace, so two apps whose defaults match (two apps of one package, or `@a/tools` and `@b/tools`) stop startup with `DuplicateAppIdError`: give each its own `namespace`. Set `namespace: '@org/analytics'` to keep the 1.x names.

`app.esm(specifier, options?)` accepts a package specifier (e.g., `'@acme/tools@^1.0.0'`) and optional `EsmAppOptions`:

| Option        | Type                                        | Description                                                                                                                                                           |
| ------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | `string`                                    | The app's name in logs (default: the package name); without a `namespace`, also its namespace and id                                                                  |
| `namespace`   | `string`                                    | Namespace prefix for tools, resources, and prompts. Default: the unscoped package name, limited to `A-Z a-z 0-9 _ - .` (`@org/analytics` gives `analytics`)           |
| `description` | `string`                                    | Human-readable description                                                                                                                                            |
| `standalone`  | `boolean \| 'includeInParent'`              | Scope isolation mode (default: `false`)                                                                                                                               |
| `loader`      | `PackageLoader`                             | Custom registry/bundle URLs and auth token, merged with the server's `loader`: the fields set here win, a `token` or `tokenEnvVar` here replaces both of the server's |
| `cacheTTL`    | `number`                                    | Milliseconds a downloaded bundle is reused (default: 24 hours); `0` downloads it on every load                                                                        |
| `autoUpdate`  | `{ enabled: boolean; intervalMs?: number }` | Background version polling                                                                                                                                            |
| `importMap`   | `Record<string, string>`                    | Rewrites the package's imports (import-map rules)                                                                                                                     |
| `filter`      | `AppFilterConfig`                           | Include/exclude primitives by their package names                                                                                                                     |

`importMap` keys match an exact specifier, or every specifier under a key ending in `/` (the longest matching key wins); only real import and re-export specifiers are rewritten, never text in strings or comments. The bundle is fetched with those packages external (esm.sh `external`) and their imports are rewritten to the targets; Node cannot import `https://` URLs, so map to a `file://` URL or an installed package name there.

Example with custom loader and auto-update:

```typescript
app.esm('@internal/tools@^2.0.0', {
  namespace: 'internal',
  loader: {
    url: 'https://npm.internal.corp',
    token: process.env['NPM_TOKEN'],
  },
  autoUpdate: { enabled: true, intervalMs: 300_000 },
});
```

- **Versions:** `latest` or another dist-tag resolves to the version the tag points at; a word that isn't one of the package's dist-tags (a typo like `@stabel`) stops the server with `ESM_VERSION_RESOLUTION_ERROR`, naming it and the dist-tags there are. A range resolves to the highest version that satisfies it, never a prerelease.
- **Token:** the `loader` token goes to the registry and, when `loader.url` is set, with every bundle download from it. It is never sent to the default esm.sh.
- **Addresses:** in production `loader.url` and `loader.registryUrl` are `https:`, or `http:` on a loopback address (`localhost`, `127.0.0.1`, `[::1]`); any other `http:` address stops the server with `PACKAGE_LOADER_NOT_HTTPS` (since 2.0), and a redirect to one is not followed. Outside production both schemes work.
- **Cache:** a bundle is reused only for the server and the `importMap` it was downloaded with, so an app whose `loader.url` changed, or two apps that load one package from two servers, each get the code of their own (since 2.0).
- **Bundle errors:** a refused bundle download names the server it came from, `https://esm.sh returned 404 for "…"` or the `loader.url`.
- **Auto-update:** a newer version that fails to download or register leaves the loaded version serving, and is tried again at the next poll. A new version is checked as startup checks an app (metadata that only a plugin enforces, such as `approval`, with no such plugin fails the check; a `rateLimit` gets its guard), and a version that fails the check isn't swapped in.
- **Beside entries:** what an exported `@App` or `@FrontMcp` class declares in `plugins`, `adapters`, `flows`, `routes`, `channels`, `events`, `auth`, `authProviders`, `authorities`, `enabled`, `throttle`, `input` or `output` is not applied: the server runs its entries without it, and logs a warning that names it (since 2.0). Register the plugin, or set the option, on the server that loads the package.
- **What a package exports:** a manifest (`{ name, version, tools?, resources?, prompts?, skills?, agents?, jobs?, workflows?, providers? }`), arrays or decorated classes as named exports, or a default-exported `@App` class, or `@FrontMcp` class whose own and `@App` entries are read. Give an exported `@FrontMcp` class `serve: false`, or importing the bundle starts that server.
- **Plain-object entries** (`{ name, execute }` for a tool or prompt, `{ name, uri, read }` for a resource) may declare every field their decorator takes, and they apply as on a class (since 2.0): `authorities`, `enabled`, `annotations`, `rateLimit`, a plugin's `approval`. A value the decorator refuses stops the server with an error that names the entry and the field.
- **Plain-object tools:** the arguments are checked against the whole `inputSchema` (`Invalid tool input` otherwise): a JSON Schema with `type: 'object'` at its root, whose `default`s are filled in, or any schema `@Tool` takes. A JSON Schema that cannot be compiled, such as one with a `pattern` that is no JavaScript regular expression, stops the server; leave that tool out with `filter`. Without an `outputSchema`, an object answer is sent as JSON text with `structuredContent`, and a string or number as its text.
- **Providers:** the package's `providers` (a `providers` array, or exported `@Provider` classes) serve the package's own entries, before the server's providers, and no other app. Its tools, resources, prompts, agents and jobs resolve them with `this.get(Token)`; a plain-object one gets the call's context as its last argument (`execute(input, context)`, `read(uri, params, context)`), and `context.get(Token)`. Their flow hooks run for the package's entries. Each loaded version has its own: a `GLOBAL` provider (the default) is built when the version loads, a `CONTEXT` one for the calls that use it. A `GLOBAL` provider's `onBootstrap()` runs when the version loads, its `onReady()` when the server is ready (for a version auto-update loads, before it is swapped in: a provider that fails in `onReady()` keeps the loaded version serving), and its `onShutdown()` when the server shuts down; a `CONTEXT` provider gets none of these hooks. A version that auto-update replaces keeps its providers until then, so calls, agent runs and job runs still running on it finish. Each update therefore keeps one more set of the package's `GLOBAL` providers, with whatever they hold (connection pools, timers, caches), until the server restarts; the update's log line says how many replaced versions are kept. Choose `intervalMs` with how often the package is released in mind, or restart the server to let them go. An entry of `providers` that isn't a provider, or a provider that fails to build, stops the server; auto-update keeps the loaded version and shuts down what the new one built. Up to 1.11.2 a package's providers were not loaded.
- **Workers and duties:** a package's `@Worker` and `@Duty` providers run as a local `@App`'s do (see `create-worker`, `create-duty`). When auto-update replaces a version, the old version's workers and duties stop first (runs aborted and awaited, leases released), then the new version starts its own: a `'process'` worker never runs twice, and the new classes take the names without a `WorkerNameConflictError` or `DutyNameConflictError`. The replace waits for each run up to `lifecycle.shutdownHookTimeoutMs` (3000 ms by default). A run that has not ended by then fails the replace, logged as `Provider "<Class>" did not stop its background work within <ms> ms`: the new version is discarded, the old one keeps serving, and that worker or duty starts again once the run has ended. Their own `onShutdown()` runs once, when the server shuts down, as the other providers'. When the new version fails to start (a provider's `onReady()` throws, or a worker or duty of it cannot start, as when two of its classes share a name), it is discarded and the old version keeps serving, its workers and duties running again. A lease store that cannot be opened does not fail the start: each lease check tries it again and `/readyz` shows the worker or duty `unhealthy` meanwhile, so that version is swapped in and its leased workers and duties run once the store opens.
- **Skills and agents** are served as a local `@App`'s are, under their own names (the namespace prefixes only tools, resources and prompts), and `filter` matches them under `skills` and `agents`. A skill is a `@Skill` class, a `skill()` result, or a plain `{ name, description, instructions, tools? }` object checked as `skill()` checks it; a tool it names that the package exports gets the name the app serves it under (`echo` becomes `acme.echo`). An agent is listed and called as its `invoke_<agent>` tool. A value in `skills` or `agents` that isn't one stops the server. When auto-update loads a new version, its skills and agents replace the old version's, clients get one `list_changed` for each list that changed (`tools`, `resources`, `skills`), and an agent run already going finishes on the old version. A server that had no skills or agents serves the first ones a new version brings. Up to 1.11.2 a package's skills and agents were not loaded.
- **Jobs and workflows** join the server's job system as a local `@App`'s do, under their own names (a workflow's steps name the package's jobs as the package does), and `filter` matches them under `jobs` and `workflows`. A job is a `@Job` class or a `job()` function, built on the package's providers; a workflow is a `@Workflow` class or a `workflow()` value. They turn the job system on (`execute_job`, `list_jobs`, ...) unless the server sets `jobs.enabled: false`, which leaves them unserved. When auto-update loads a new version, its jobs and workflows replace the old version's, starting the job system if the old version had none. A job run already going finishes on the old version's job; each workflow step runs the job the server has when the step starts. A value in `jobs` or `workflows` that isn't one stops the server.

## Remote Apps (External MCP Servers)

Proxy tools, resources, and prompts from an external MCP server using `app.remote()`. The gateway connects via Streamable HTTP (with SSE fallback) and exposes the remote primitives as if they were local.

```typescript
import { app, FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'gateway', version: '1.0.0' },
  apps: [
    app.remote('https://api.example.com/mcp', { namespace: 'api' }),
    app.remote('https://slack-mcp.internal/mcp', {
      namespace: 'slack',
      remoteAuth: {
        mode: 'static',
        credentials: { type: 'bearer', value: process.env['SLACK_TOKEN']! },
      },
    }),
  ],
})
export default class Server {}
```

`app.remote(url, options?)` accepts a URL and optional `RemoteUrlAppOptions`:

| Option             | Type                           | Description                                                                                                                                                                                                                                                                               |
| ------------------ | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`             | `string`                       | Override the auto-derived app name (defaults to hostname)                                                                                                                                                                                                                                 |
| `namespace`        | `string`                       | Namespace prefix for tools, resources, and prompts                                                                                                                                                                                                                                        |
| `description`      | `string`                       | Human-readable description                                                                                                                                                                                                                                                                |
| `standalone`       | `boolean \| 'includeInParent'` | Scope isolation mode (default: `false`)                                                                                                                                                                                                                                                   |
| `transportOptions` | `RemoteTransportOptions`       | Timeout, retries, headers, SSE fallback, MCP revision                                                                                                                                                                                                                                     |
| `remoteAuth`       | `RemoteAuthConfig`             | Auth config: `'static'`, `'forward'` (transparent servers only), `'mapped'`, `'oauth'` (client credentials), or `'enterprise'` (each person signs in at the remote through the organization's identity provider); requests carrying credentials never follow a redirect to another origin |
| `client`           | `RemoteClientOptions`          | What this server does as the client of the remote: background tasks, answers to its questions, MCP Apps pages                                                                                                                                                                             |
| `refreshInterval`  | `number`                       | Interval (ms) to re-list the remote's capabilities, per app (default: `0`, off); a list counts as changed when any entry differs, not only its length                                                                                                                                     |
| `cacheTTL`         | `number`                       | TTL (ms) for cached capabilities (default: 60000)                                                                                                                                                                                                                                         |
| `filter`           | `AppFilterConfig`              | Include/exclude filter for primitives                                                                                                                                                                                                                                                     |

`RemoteTransportOptions` fields:

| Field             | Type                                 | Default    | Description                                                                                                                                                                                   |
| ----------------- | ------------------------------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timeout`         | `number`                             | `30000`    | Limit in ms on each request to the remote: connecting, listing, tool calls, resource reads and prompts (`REMOTE_TIMEOUT_ERROR`)                                                               |
| `retryAttempts`   | `number`                             | `2`        | Retries of a tool call that did not run, or may run twice (`0` turns retries off)                                                                                                             |
| `retryDelayMs`    | `number`                             | `1000`     | Delay before the first retry in ms; each later retry waits twice as long                                                                                                                      |
| `maxListEntries`  | `number`                             | `10000`    | The most entries one list of the remote may hold, over all its pages: its tools, resources, resource templates or prompts. A longer list is refused with a warning, and the earlier one stays |
| `maxListBytes`    | `number`                             | `16777216` | The most bytes one such list may hold, as JSON (16 MiB)                                                                                                                                       |
| `fallbackToSSE`   | `boolean`                            | `true`     | Fallback to SSE if Streamable HTTP fails                                                                                                                                                      |
| `headers`         | `Record<string, string>`             | -          | Additional headers for all requests                                                                                                                                                           |
| `protocolVersion` | `'legacy' \| '2026-07-28' \| 'auto'` | `'legacy'` | MCP revision: session + `initialize`, the stateless 2026-07-28 client (URL remotes only), or probe `server/discover` first                                                                    |

`RemoteClientOptions` fields (since 2.0; an unknown key stops the start):

| Field       | Type                       | Default  | Description                                                                                                   |
| ----------- | -------------------------- | -------- | ------------------------------------------------------------------------------------------------------------- |
| `tasks`     | `boolean`                  | `true`   | Take the background tasks a remote on 2026-07-28 answers a tool call with, and wait for their result          |
| `maxWaitMs` | `number`                   | `300000` | The longest a call waits for its task and for answers to questions; `timeout` stays the limit on each request |
| `input`     | `{ onElicit?, onSample? }` | -        | Answers the questions of a remote on 2026-07-28. Without a handler, a question fails the call                 |
| `ui`        | `boolean`                  | `false`  | Tell the remote that its MCP Apps pages can be shown, for one that offers them only then                      |

```ts
App.remote('https://crm.example.com/mcp', {
  name: 'crm',
  transportOptions: { protocolVersion: '2026-07-28' },
  client: {
    maxWaitMs: 60_000,
    // One handler answers for every caller: `authInfo` says whose call it is
    input: { onElicit: (question, { appId, authInfo }) => answerFor(authInfo, question) },
  },
});
```

`maxWaitMs` is not a total: each question that the remote asks before it makes the task starts the time anew. `input`, `tasks` and `maxWaitMs` have no effect on a remote that is called over a session; the log says so once at the start. A caller that cancels a tool call, a resource read or a prompt ends the request at the remote too.

A task that is not done after `maxWaitMs`, or whose caller gave up, is cancelled at the remote. Once a call became a task, or one of its questions was answered, no retry calls the tool again. The remote is told the same for all callers, since they share its connection.

A page that a tool of the remote names (`_meta.ui.resourceUri`) is read through your server, also when the remote leaves it out of `resources/list`. Set `ui: true` only when the clients of your server show pages.

A failed call is retried when the remote surely did not run it: it could not be reached (connection refused, unknown host), or it answered HTTP `429`, or `503` with `Retry-After`. After any other transient error the tool may have run already, so it is called again only when the remote lists it with `readOnlyHint` or `idempotentHint`: a network failure, a call that ran past `timeout`, or an HTTP `408`, `425` or `5xx` answer other than `501` and `505`, whatever its body says. A `400` or `404` is never retried, and neither is a JSON-RPC error. In 1.x every tool was called again after a transient error. A `Retry-After` header on the refused answer sets the wait, up to the backoff's longest one, on every revision (up to 1.11.2, only on a 2026-07-28 remote).

While a remote's circuit breaker is open (5 failed tries in a row within a minute), its tool calls fail at once for 30 seconds with `REMOTE_CIRCUIT_OPEN` (HTTP 503), whose message the client sees: `Circuit breaker is open for <app>. Retry in <n>s`. Up to 1.11.2 production clients saw `Internal FrontMCP error`.

The breaker, `/readyz` and the reconnect after 3 failures count the tries that the remote itself fails: an HTTP `5xx`, or no answer (a call that ran past `timeout`, a lost connection) while the gateway's own check of the remote, a `tools/list`, fails too. A call the remote refuses, with another HTTP status or a JSON-RPC error, and one that runs past `timeout` while the remote works, fail for their caller alone. In 1.x every failed call counted. A session the remote ended is replaced: a caller's own on its next call, the shared one after 3 calls that the remote answers with `400` or `404` while the gateway's own check of it fails too.

When a call to a remote fails, the client reads that it failed (`Remote tool "<tool>" on "<app>" failed`), and the server log has the remote's answer or the network error as `cause` (since 2.0). The text of a JSON-RPC `-32602` (invalid params) error is passed on, since it says how to correct the call, and so is a tool result with `isError`. Where one of them repeats a credential the gateway sent, it holds `[REDACTED]`. A `mapped` mapper that throws a `PublicMcpError` has its message passed on; any other error is in the log only.

The gateway reads at most 16 MiB of one answer of a remote, or of one event of an event stream, on every protocol revision (up to 1.x only on 2026-07-28); a longer one ends the connection and the call fails. The metadata and token answers that `remoteAuth` modes `oauth` and `wag` read have the same limit.

Remote tools keep their `title` and `outputSchema` in `tools/list`, and remote resources, resource templates and prompts their `title`.

Each remote tool, resource, resource template and prompt is listed once; when `cacheTTL` expires the gateway re-reads the remote's lists and replaces what it proxied before (dropped entries disappear, nothing is duplicated). Except in `enterprise` mode, every caller shares these lists and the gateway's connection, so the gateway reads them, refreshes them, and opens a lost connection again, outside the request that made it do so. A call is sent in its caller's request, with what `remoteAuth` says.

`RemoteAuthConfig` modes:

- `{ mode: 'static', credentials: { type: 'bearer' | 'basic' | 'apiKey', value: string } }` -- static credentials for trusted internal services, sent on every request (discovery included); the server does not start while `value` is empty or blank, and the error names the app
- `{ mode: 'forward', tokenClaim?: string, headerName?: string, maxSessions?: number }` -- forward the calling user's token (or one claim of it with `tokenClaim`) as `Bearer <token>` in `headerName` (default `Authorization`) on that user's calls; a call without a token to forward fails with `RemoteAuthError`; discovery runs outside any request and carries only `transportOptions.headers`
- `{ mode: 'mapped', mapper: (authInfo) => credentials, maxSessions?: number }` -- credentials (as in `static`) computed from each caller's auth info, on that caller's calls; a mapper that throws, or gives no credentials, fails the call with `RemoteAuthError`

In `forward` and `mapped` mode over the session transports, each caller gets its own upstream session, opened with its credentials on its first call; a remote keeps at most `maxSessions` of them (default 100) and ends the least recently used one past it. A caller is its signed-in identity, or its session when anonymous, with the credentials it sends. On `'2026-07-28'` there are no sessions. Up to 1.15, one session carried every caller.

- `{ mode: 'oauth', clientId, clientSecret | clientKey | signClientAssertion, tokenEndpointAuthMethod?, scope?, tokenUrl?, issuer? }` -- OAuth 2.0 client credentials: the gateway gets an access token from the remote's authorization server and sends it as `Authorization: Bearer <token>` with every request, connecting and discovery included. It gets a new one before the token expires, and when the remote answers `401` (the request is then sent once more). The token endpoint is `tokenUrl`, else the one `issuer` (the authorization server your client credentials are for) publishes (RFC 8414), else the one the remote's authorization server publishes, found through the remote's protected resource metadata (RFC 9728) or at the remote's origin; without `tokenUrl` or `issuer`, that authorization server and its token endpoint must be on the remote's own origin, else no token is asked for and the gateway fails with `RemoteAuthError` saying to set `issuer` or `tokenUrl` (up to 1.12.0 the client secret went wherever the remote's metadata pointed). Authorization server metadata is used only when its `issuer` is exactly `issuer`, or the server the remote's metadata names, or the remote's origin when it names none (RFC 8414; since 2.0 a trailing slash counts, BC2-397), and metadata requests follow a redirect only within their origin (up to 1.13 they followed every redirect, and took any `issuer`). The token request names the remote as its `resource` (RFC 8707): the `resource` of the remote's protected resource metadata, which must be the remote's `url` or its origin (up to 1.13 any URL on its origin), else no token is asked for. It authenticates with HTTP Basic, or in the body when the server's metadata lists `client_secret_post` alone; a server that lists neither gets no secret. `tokenEndpointAuthMethod` sets the method. It follows no redirect. A refused token request fails with `RemoteAuthError`, so the server doesn't start. Without `clientId` and `clientSecret`, nothing is sent and the server logs a warning. Up to 1.11.2, `oauth` took no options and sent nothing.
- `clientKey` (since 2.0) is the client's private key instead of a `clientSecret`: an RSA (2048 bits or more), EC or Ed25519 JWK whose public half is registered at the authorization server (`private_key_jwt`, RFC 7523). Each token request carries a new JWT signed with it, valid for 60 seconds, whose `aud` is the `issuer` of the server's metadata. The algorithm is the key's `alg`, else the usual one of its type. The gateway sends no request, and fails with `RemoteAuthError`, when the server lists authentication methods without `private_key_jwt`, or signing algorithms without the key's. It needs a verified issuer: `issuer`, or a server on the remote's own origin; `tokenUrl` works only beside `issuer`. A key that cannot sign, or one beside a `clientSecret`, stops the start with an error that names the app and `remoteAuth.clientKey`.
- `signClientAssertion` (since 2.0) signs that JWT with a key FrontMCP never sees, such as one in a KMS. It gets `{ issuer, clientId, allowedAlgorithms, issuedAt, expiresAt, jwtId }` and returns the JWT; one with another `iss`, `sub`, `aud`, `iat`, `exp`, `jti` or `alg` is not sent. Set `tokenEndpointAuthMethod: 'private_key_jwt'` for a server that takes such JWTs, but does not list the method and its algorithms.
- `{ mode: 'enterprise', idp: { issuer, clientId, clientSecret | clientKey | signClientAssertion }, issuer, clientId, clientSecret | clientKey | signClientAssertion, scope?, subjectToken?, maxSessions? }` (since 2.0) -- Enterprise-Managed Authorization (MCP extension `io.modelcontextprotocol/enterprise-managed-authorization`): each person who signed in to this server signs in at the remote as themselves, without a consent page. The gateway exchanges the ID token of the person's sign-in for an ID-JAG at `idp.issuer`, and redeems it for an access token at `issuer`, the remote's authorization server.
  - It needs `auth.mode` `local` or `remote`, and people who sign in through the provider whose issuer is `idp.issuer`, with the client `idp.clientId`; the server does not start otherwise. Ask that provider for the scope `offline_access`, or people sign in again when their ID token ends. For another way to prove a sign-in, `subjectToken(authInfo)` returns `{ token, type: 'id_token' | 'refresh_token' | 'saml2', subject }`, or undefined for a person who has to sign in again. It is asked before each call at the remote, also while the person's token there still lives, and undefined or an error ends that token. Keep it fast, with a cache of your own.
  - The remote's protected resource metadata must name exactly `issuer`, whose metadata must name itself exactly. Without `clientSecret` and `clientKey`, `clientId` is the https URL of the client's metadata document (CIMD), with a path.
  - There is no shared token. Anonymous callers, machines, workloads and background work without a person get `RemoteAuthError` before anything is sent. Its `signIn` says what is wrong with the caller's own sign-in: `'missing'` (no signed-in person calls), `'expired'`, `'ended'` (the user signed out or it was revoked), or `'refused'` (by the identity provider or the remote's authorization server). It is unset when one of those two only gave no answer. Tokens stay in memory, one per person, tenant and sign-in, and end with the sign-in.
  - Tools, resources and prompts are listed per person, kept for `cacheTTL` (`refreshInterval` does nothing here); none are listed at startup. A person whose sign-in at the remote fails sees the lists without them, and a call says that the sign-in there failed, or that they must sign in again. A new token that is refused during a call that waits for a task ends the call, and the task at the remote is cancelled; while the provider gives no answer the call goes on. Search, completion and resource subscriptions do not cover these entries, and with `auth.consent` a tool that the consent page did not list is refused.
  - The ID-JAG must name the person who signed in. Set `idp.pairwiseSubjects: true` only for a provider that names a person differently to each client.

```typescript
app.remote('https://mcp.chat.example/', {
  namespace: 'chat',
  remoteAuth: {
    mode: 'enterprise',
    idp: { issuer: 'https://acme.idp.example', clientId: 'gateway', clientSecret: process.env['IDP_SECRET']! },
    issuer: 'https://auth.chat.example/',
    clientId: 'acme-gateway',
    clientSecret: process.env['CHAT_SECRET']!,
    scope: 'chat.read',
  },
});
```

A call the remote refuses with HTTP `401` fails with `RemoteAuthError` (`REMOTE_AUTH_ERROR`, JSON-RPC `-32001`), whatever the mode.

On the default `'legacy'` revision, a redirect from the remote is followed only when it stays on the remote's origin (same scheme, host and port, or `http` to `https` on the same host) and keeps the request's method (`307` or `308`, or any redirect of a `GET`), with or without credentials. Any other redirect fails the request with `Redirect to <url> not followed`: point the remote's `url` at its final address. Up to 1.10.2 a request without credentials followed every redirect and a request with credentials followed none. On `'2026-07-28'`, the same holds: the client follows a `307` or `308` within the remote's origin and fails on any other redirect with an error that names its address (up to 1.13 it followed every redirect, with its headers and the call's body).

A remote's tools are listed with the annotations it sends (`readOnlyHint`, `destructiveHint`, ...). They are what the remote says about itself: clients, and the review of the CodeCall plugin, go by them.

`filter` matches the remote's entry names before the namespace prefix; resource templates match under `resources`.

**Resource URIs.** The remote server chooses the URIs of its resources, and they are served as given, without the namespace. A URI that a resource or a template of the server's own apps answers (local and npm apps, and the server's skills) is answered by that one, in whatever order `apps` lists them, and the remote resource is not in `resources/list` (since 2.0). The same holds for `Resource.remote()`. Between two remote apps, the one listed first serves the URI.

## Lazy Apps (Imported on First Call)

A lazy app is imported on its first call instead of at startup, so a server with many apps starts with only the code
it needs. Until then its tools, resources, resource templates and prompts are listed from `frontmcp.manifest.json`,
which `frontmcp build` writes next to the server's entry (see `frontmcp-deployment` → `build-manifest`).

```typescript
import { App, fileSignal, FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'gateway', version: '1.0.0' },
  apps: [
    CoreApp,
    { id: 'billing', name: 'Billing', lazy: () => import('./billing.app') },
    // Off: refused with FEATURE_OFF, and not imported while the manifest lists it; turned on, imported on its first call
    { name: 'Reports', lazy: () => import('./reports.app'), enabled: fileSignal('./features.json', 'reports') },
  ],
})
export default class Server {}
```

| Option        | Type                       | Description                                                                                                                                                                                                                                                                                                                                                                     |
| ------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | `string`                   | Required. The name of the `@App` the import loads                                                                                                                                                                                                                                                                                                                               |
| `id`          | `string`                   | The id of that `@App` (default: derived from `name`, as for the app). An import that loads another app fails to load                                                                                                                                                                                                                                                            |
| `description` | `string`                   | Human-readable description (default: the app's)                                                                                                                                                                                                                                                                                                                                 |
| `lazy`        | `() => Promise<unknown>`   | Imports the app: resolves to its `@App` class, or a module whose default export (or only `@App` export) is one                                                                                                                                                                                                                                                                  |
| `enabled`     | `boolean \| EnabledSource` | Turns the whole app on and off. While it is off, its entries are refused with `FEATURE_OFF`, and a server that lists the app from the manifest does not import it. Without a manifest that lists it, development imports it at startup unless `enabled` is the literal `false`: an `EnabledSource` that is off does not prevent that import. `frontmcp build` always imports it |

Any other field fails at startup with `LazyAppConfigurationError` (`A lazy app takes id, name, description, enabled and
lazy; declare everything else on the @App class it imports.`).

How it behaves:

- **Lists**: `tools/list`, `resources/list`, `resources/templates/list` and `prompts/list` answer from the manifest's
  entries through the normal list flows, so hooks, `enabled`, `availableWhen`, client profiles, output policies and
  the surface hash apply exactly as they would to the loaded app. Its code is not imported.
- **First call**: `tools/call`, `resources/read`, `prompts/get` or `completion/complete` on one of its entries imports
  and initializes the app before the request's flow collects its hooks, so even the first request runs the app's own
  entry with its plugins' hooks, its aliases, `enabled`, the output schema and the answer budget. Concurrent first
  calls import it once. The checks startup runs on every app run then too (metadata only a plugin enforces, the hook
  order, the guard a tool's `rateLimit` / `concurrency` needs), and its providers get `onReady()`. The import, the
  providers' constructors and hooks, and what they start (a timer, a queue consumer) run outside every request, as at
  startup: they see no caller. The platform bindings of the call that loads the app (a Worker's `env`) stay readable in
  the request context (`platformEnv` of the `FrontMcpContextStorage` store); an app loaded at startup finds none there.
  The call that loaded the app goes on in its own request.
- **A stale manifest** (the app's entries differ from what it lists): the loaded entries replace the manifest's, the
  server logs `App "billing" does not match frontmcp.manifest.json (tools): its entries are listed from its code from
now on.` with the remedy to run `frontmcp build` again, and clients get `list_changed` for each list that changed. When they match, loading sends no `list_changed`.
- **A failed import**: the call is answered `LAZY_APP_LOAD_FAILED` (`LazyAppLoadError`, `App "Billing" could not be
loaded`, with a remedy), the server keeps serving, and the next call imports the app again; the log has the cause.
  What the failed attempt set up is undone first: the hooks it registered are removed and its providers get
  `onShutdown()`. A failure the app's code must fix (`LazyAppConfigurationError`, such as `cannot be lazy`,
  `InvalidHookFlowError` for a hook that would never run, or `UnenforcedMetadataError`) is not retried: every call gets
  it, with the remedy to fix the app and restart. Only an `UnenforcedMetadataError` while the server has other lazy apps
  that a call can load is, since the plugin of one may enforce the metadata: every call gets the error until one of them
  is loaded, and the next call then imports the app again. Until then the error has `retryable: false`, and its remedy
  says that another lazy app has to be loaded first. The answer names none, as its caller may not see that app; the
  server log names them, once, for you to load one: a call to one of its tools, resources or prompts does. A lazy app
  with a `oncePerServer` plugin that the server or another app has installed gets every call answered with the error
  too, as long as that install stays (`DuplicatePluginError`, whose message in the log names both). An import that
  finishes after the server began shutting down does not start the app.
- **Its hooks start with it**: they run for no call, and enforce nothing for another app, until the app is loaded.
- **Where the manifest comes from**: `@FrontMcp({ manifest })`, a path (relative to the file that declares the
  server) or the manifest object itself (what a Worker or browser build imports); else `frontmcp.manifest.json` next
  to the entry script, where `frontmcp build` writes it. With none, development (`NODE_ENV` other than `production`)
  imports lazy apps at startup and logs `No frontmcp.manifest.json (looked for <path>): lazy apps are loaded at
startup. ...` once; production does not start: `App "billing" is lazy, and no frontmcp.manifest.json was found
(looked for <path>). ...`, with the remedy to run `frontmcp build` and ship the manifest next to the server's entry,
  or pass `@FrontMcp({ manifest })`. A manifest that does not list the app counts as none. `frontmcp build` imports lazy apps
  to write the manifest.
- **What a lazy app cannot have**: skills, agents, jobs, workflows, channels, events, flows, duties and workers (`@Duty`
  and `@Worker` providers start with the server), its own `auth`, `standalone`, app `ui` defaults, widget tools,
  entries with `authorities`, entries with an
  `enabled` source of their own (give the lazy app the switch instead, or map them by name with the server's
  `@FrontMcp({ enabled })`, which needs no import), and entries with `featureFlag` or `codecall`
  metadata (the feature-flag and CodeCall plugins read them from the lists and CodeCall's policy, where a placeholder
  carries only the manifest's fields). Nor hooks that run for more than its own calls: a plugin with
  `scope: 'server'`, a hook with `appliesTo: 'all-apps'`, or a hook on any flow but `tools:call-tool`,
  `resources:read-resource`, `resources:subscribe`, `prompts:get-prompt` and `completion:complete` (a list hook, say), since until the app is
  imported they would guard and shape nothing. A hook with `appliesTo: 'uncovered-apps'` whose plugin declares no
  `enforcesMetadata` has the same gap: the app still loads, with a warning when it does
  (`App "billing": the hook <plugin>.<method> applies to apps without its plugin, ... FrontMCP 1.13 refuses it`), and
  1.13 refuses it. A plugin that declares the entry metadata it enforces (`@Plugin({ enforcesMetadata })`, as
  `ApprovalPlugin` does) is fine: an eager entry that declares such a key while only a lazy app's plugin enforces it
  stops the server at startup. A lazy app that has any of the others fails with
  `LazyAppConfigurationError: App "billing" cannot be lazy: <what>. ...` when it loads (at startup in development, in
  `frontmcp build`), or at startup when the manifest lists one for it. Its `id` must be no other app's
  (`DuplicateAppIdError`).
- **Before the first call**, code that reads a lazy app's entries outside their own calls (a list hook, a plugin's
  own tools, CodeCall's `includeTools` filter) sees only the fields the manifest records; give such a filter the
  entry's name, app, tags or annotations rather than other metadata.

## Scope Isolation

Each `@App` gets its own Scope. The `standalone` property on `LocalAppMetadata` (and on ESM/remote options) controls how that scope relates to the parent server:

```typescript
// standalone: false (default)
// App is included in the multi-app server. Its tools are merged
// into the unified tool list and namespaced by app id.
@App({ name: 'Billing', standalone: false, tools: [ChargeTool] })
class BillingApp {}

// standalone: true
// App runs as a completely separate scope. It is NOT visible
// in the parent server's tool/resource lists. Useful for apps
// that need total isolation (separate auth, separate session).
@App({ name: 'Admin', standalone: true, tools: [ResetTool] })
class AdminApp {}

// standalone: 'includeInParent'
// App gets its own separate scope but its tools ARE visible
// in the parent server under the app name prefix. Best of both worlds:
// isolation with visibility.
@App({ name: 'Analytics', standalone: 'includeInParent', tools: [QueryTool] })
class AnalyticsApp {}
```

The type is: `standalone?: 'includeInParent' | boolean` (defaults to `false`).

A `standalone` app (and, with `splitByApp: true`, every app) is served over HTTP at `<entryPath>/<appId>`, by the Node server and `createFetchHandler()` alike; with `splitByApp` nothing is served at the entry path itself (404, listing every endpoint's path). In process, `FrontMcpInstance.createDirect(config, { app: 'admin' })` and `connect(config, { app: 'admin' })` reach that app's own endpoint; without `app` they serve the server's main endpoint.

Such an app with its own `local` or `remote` auth is its own authorization server: its discovery document (`/.well-known/oauth-authorization-server<entryPath>/<appId>`) names its OAuth endpoints under `<entryPath>/<appId>/oauth/` (`authorize`, `token`, `register`, `callback`, the remote provider's callback), and they run that app's auth. The server's main endpoint keeps its OAuth endpoints at the root `/oauth/`. Up to 1.11.2 every app's endpoints were the root ones, which the first such app served for all of them, so a sign-in for another app went to the first app's provider, and a remote-mode app's provider callback was not served.

## Tool Namespacing

A local app's tool keeps its own name while no other tool in the server shares it. When two tools share a name, each is listed with its owner's id as a prefix: `appId.toolName`. The prefix and the name are joined by `.`, which the MCP spec allows in a tool name (up to 1.x it was `:`), and a tool name longer than 128 characters stops startup.

```typescript
@App({ id: 'billing', name: 'Billing', tools: [SearchTool] })
class BillingApp {}
// Listed as: billing.search (another app also has `search`)

@App({ id: 'inventory', name: 'Inventory', tools: [SearchTool, CheckStockTool] })
class InventoryApp {}
// Listed as: inventory.search and check_stock
```

For remote and ESM apps, the `namespace` option controls the prefix:

```typescript
app.remote('https://api.example.com/mcp', { namespace: 'api' });
// Remote tools are exposed as: api.tool_name

app.esm('@acme/tools@^1.0.0', { namespace: 'acme' });
// ESM tools are exposed as: acme.tool_name
```

A remote or ESM app's id is its `name`, else its `namespace`, else the unscoped package name (or the URL's first host label). Two such apps with one id stop startup with `DuplicateAppIdError`, so give each `app.esm()` of the same package its own `name` or `namespace`. Resource URIs keep the remote server's or the package's own; only resource names get the prefix.

## Shared Tools

Tools declared directly on `@FrontMcp` (not inside an `@App`) are served next to every app's tools, through the same flows: server-level plugin hooks, hooks on the tool class, `authorities`, rate limits, `availableWhen` and the startup checks apply to them as to app tools. They resolve server-level `providers`, not an app's.

```typescript
@FrontMcp({
  info: { name: 'gateway', version: '1.0.0' },
  apps: [BillingApp, InventoryApp],
  tools: [HealthCheckTool, WhoAmITool], // shared tools - available to all apps
})
export default class Server {}
```

- A shared tool keeps its own name. If an app in the same scope has a tool of that name, both are prefixed: `billing:health_check` for the app's and `server:health_check` for the shared one. No app may have the id `server` while `@FrontMcp` declares tools or resources (startup fails with `ReservedAppIdError`).
- With `splitByApp: true`, and for a `standalone` app, each app's scope serves its own instance of every shared tool and resource.
- An app's plugin hooks run for a shared tool only when declared with `appliesTo: 'uncovered-apps'` or `'all-apps'`; server-level plugin hooks always run.
- A shared tool or resource belongs to no app, so `incrementalAuth` asks for no app grant before it runs or is read.
- `@FrontMcp` does not accept `prompts`; declare them on an `@App`.

The same pattern works for shared resources (and resource templates) and shared skills:

```typescript
@FrontMcp({
  info: { name: 'gateway', version: '1.0.0' },
  apps: [BillingApp],
  tools: [HealthCheckTool], // shared tools
  resources: [ConfigResource], // shared resources
  skills: [OnboardingSkill], // shared skills
})
export default class Server {}
```

## Shared Plugins

Plugins declared on `@FrontMcp` are server-level plugins instantiated per scope. Every app in the server sees these plugins. Use them for cross-cutting concerns like logging, tracing, PII reduction, and policy enforcement.

```typescript
@FrontMcp({
  info: { name: 'gateway', version: '1.0.0' },
  apps: [BillingApp, InventoryApp],
  plugins: [TracingPlugin, PiiRedactionPlugin], // all apps see these
})
export default class Server {}
```

## Per-App Auth

Each `@App` can have its own `auth` configuration, overriding the server-level auth. This allows mixed authentication modes within a single server -- for example, one app public and another requiring OAuth.

```typescript
// Public app - no auth required
@App({
  name: 'Public',
  tools: [EchoTool, HealthTool],
  auth: { mode: 'public' },
})
class PublicApp {}

// Protected app - requires OAuth
@App({
  name: 'Admin',
  tools: [UserManagementTool, AuditLogTool],
  auth: {
    mode: 'remote',
    provider: 'https://auth.example.com',
    clientId: process.env['ADMIN_OAUTH_CLIENT_ID']!,
    expectedAudience: 'admin-api',
  },
})
class AdminApp {}

@FrontMcp({
  info: { name: 'gateway', version: '1.0.0' },
  apps: [PublicApp, AdminApp],
  // Server-level auth acts as the default for apps without their own auth
  auth: { mode: 'public' },
})
export default class Server {}
```

If an app does not specify `auth`, it inherits the server-level configuration. The `auth` field accepts `AuthOptionsInput`.

## Per-App Plugins

Plugins declared on `@App` are scoped to that app only. They do not affect other apps in the server. Use per-app plugins for app-specific middleware, caching, or domain logic.

```typescript
@App({
  name: 'Billing',
  tools: [ChargeTool],
  plugins: [BillingAuditPlugin, RateLimitPlugin], // only Billing sees these
})
class BillingApp {}

@App({
  name: 'Inventory',
  tools: [CheckStockTool],
  plugins: [InventoryCachePlugin], // only Inventory sees this
})
class InventoryApp {}
```

## Full Composition Example

Combining all patterns into a single server:

```typescript
import 'reflect-metadata';

import { App, app, FrontMcp } from '@frontmcp/sdk';

// Local app with per-app auth and plugins
@App({
  name: 'Billing',
  tools: [ChargeTool, RefundTool],
  plugins: [BillingAuditPlugin],
  auth: { mode: 'remote', provider: 'https://auth.billing.com', clientId: process.env['BILLING_OAUTH_CLIENT_ID']! },
})
class BillingApp {}

// Local public app
@App({
  name: 'Public',
  tools: [EchoTool],
  auth: { mode: 'public' },
})
class PublicApp {}

// Standalone app with its own isolated scope
@App({
  name: 'Admin',
  tools: [ResetTool],
  standalone: true,
})
class AdminApp {}

@FrontMcp({
  info: { name: 'gateway', version: '1.0.0' },
  apps: [
    BillingApp,
    PublicApp,
    AdminApp,
    app.esm('@acme/crm@^2.0.0', { namespace: 'crm' }),
    app.remote('https://slack-mcp.example.com/mcp', { namespace: 'slack' }),
  ],
  tools: [HealthCheckTool], // shared across all apps
  plugins: [TracingPlugin, PiiPlugin], // shared across all apps
  providers: [DatabaseProvider], // one instance per server, shared by every app and endpoint
})
export default class Server {}
```

## Common Patterns

| Pattern              | Correct                                                                                       | Incorrect                                                                     | Why                                                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Shared tools         | `@FrontMcp({ tools: [HealthCheckTool] })` (server-level)                                      | Duplicating the tool class in every `@App` `tools` array                      | Server-level tools are automatically shared across all apps without duplication                                                    |
| App namespacing      | `@App({ id: 'billing', name: 'Billing', tools: [ChargeTool] })`                               | Omitting `id` when multiple apps have tools with the same name                | The `id` field controls the namespace prefix (`billing.charge_card`); without it collisions occur                                  |
| Remote auth          | `remoteAuth: { mode: 'static', credentials: { type: 'bearer', value: token } }`               | Passing the token directly as a string to `remoteAuth`                        | `remoteAuth` expects a structured object with `mode` and `credentials` fields                                                      |
| Standalone isolation | `standalone: true` for fully isolated apps                                                    | `standalone: true` when you still want tools visible in the parent server     | Use `standalone: 'includeInParent'` to get scope isolation with parent visibility                                                  |
| Per-app auth         | `auth: { mode: 'remote', provider: '...', clientId: '...' }` on `@App`                        | Configuring auth only at the `@FrontMcp` level when apps need different modes | Apps without their own `auth` inherit server-level config; set per-app `auth` for mixed modes                                      |
| Lazy apps            | `{ name: 'Billing', lazy: () => import('./billing.app') }`, and ship `frontmcp.manifest.json` | A lazy app deployed without the manifest `frontmcp build` wrote               | Production refuses to start a lazy app with no manifest to list it from                                                            |
| Turning an app off   | `enabled: fileSignal('./features.json', 'billing')` on the lazy app                           | An `enabled` source on each of the lazy app's tools                           | The app's switch keeps it unimported while off, once the manifest lists it; a source on its own entries makes it unable to be lazy |

## Verification Checklist

### Configuration

- [ ] `@FrontMcp` `apps` array includes all local, ESM, and remote apps
- [ ] Each `@App` has a unique `id` (or unique `name` if `id` is omitted)
- [ ] `namespace` is set on ESM and remote apps to prevent tool name collisions
- [ ] Server-level `tools`, `plugins`, and `providers` are declared for shared capabilities

### Runtime

- [ ] All app tools appear in `tools/list` with correct namespace prefixes
- [ ] Shared tools appear under their own name, or as `server:<name>` when an app tool has the same name
- [ ] `standalone: true` apps are isolated and do not appear in parent tool listing
- [ ] `standalone: 'includeInParent'` apps have isolated scope but visible tools
- [ ] Per-app auth modes are enforced independently per app

### Lazy Apps

- [ ] `frontmcp build` wrote `frontmcp.manifest.json`, and it ships next to the server's entry (or `@FrontMcp({ manifest })` names it)
- [ ] Each lazy app's `id` (or `name`) is the id of the `@App` its import loads, and no other app's
- [ ] Plugins that guard or filter every app (`scope: 'server'`, list hooks, `appliesTo: 'all-apps'`, `'uncovered-apps'` without `enforcesMetadata`, refused from 1.13) are installed on the server or an app that is not lazy
- [ ] The server logs no `does not match frontmcp.manifest.json` warning after a lazy app's first call

### Remote Apps

- [ ] `app.remote()` URL is reachable and returns valid MCP capabilities
- [ ] `remoteAuth` credentials are correct and not expired
- [ ] `fallbackToSSE` is enabled if the remote server does not support Streamable HTTP

## Troubleshooting

| Problem                                              | Cause                                                                      | Solution                                                                                                 |
| ---------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Tool name collision between apps                     | Multiple apps register tools with the same name and no `id`                | Set unique `id` on each `@App` or use `namespace` on ESM/remote apps                                     |
| Remote app tools not appearing                       | Remote server is unreachable or returns empty capabilities                 | Verify the URL, check `transportOptions.timeout`, and ensure `remoteAuth` is correct                     |
| Shared plugin not applied to an app                  | Plugin declared on `@App` instead of `@FrontMcp`                           | Move the plugin to the `@FrontMcp` `plugins` array for server-wide application                           |
| `standalone: true` app tools not visible             | Standalone apps are fully isolated by design                               | Use `standalone: 'includeInParent'` to expose tools in the parent server while keeping scope isolation   |
| Per-app auth not working                             | App does not declare its own `auth` field                                  | Add `auth` configuration directly on the `@App` decorator; omitted `auth` inherits server-level defaults |
| `App "x" is lazy, and no frontmcp.manifest.json ...` | A production server with a lazy app found no manifest that lists it        | Run `frontmcp build` and ship the manifest next to the entry, or pass `@FrontMcp({ manifest })`          |
| `App "x" cannot be lazy: ...`                        | The app has something its lists need its code for, or that startup sets up | Remove `lazy` to import it at startup, or move what the message names to an app that is not lazy         |
| `App "x" does not match frontmcp.manifest.json`      | The app changed since the manifest was built                               | Run `frontmcp build` again; until then the app's own entries are listed once it loads                    |
| `LAZY_APP_LOAD_FAILED` on a call                     | The app's import or initialization failed                                  | Read the cause in the server log and do what the remedy says: call again, call another app first, or fix |
| `ENTRY_UPDATING` on a call                           | The server's apps or ESM packages kept changing while it was looked up     | Nothing of the call ran: send it again                                                                   |

## Examples

| Example                                                                                             | Level        | Description                                                                                     |
| --------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------- |
| [`lazy-apps-from-the-manifest`](../examples/multi-app-composition/lazy-apps-from-the-manifest.md)   | Intermediate | Import apps on their first call, listed from `frontmcp.manifest.json` until then.               |
| [`local-apps-with-shared-tools`](../examples/multi-app-composition/local-apps-with-shared-tools.md) | Basic        | Compose multiple local `@App` classes into a server with shared tools available to all apps.    |
| [`per-app-auth-and-isolation`](../examples/multi-app-composition/per-app-auth-and-isolation.md)     | Advanced     | Configure mixed authentication modes and scope isolation for different apps in a single server. |
| [`remote-and-esm-apps`](../examples/multi-app-composition/remote-and-esm-apps.md)                   | Intermediate | Compose local, ESM (npm package), and remote (external MCP server) apps into a single gateway.  |

> See all examples in [`examples/multi-app-composition/`](../examples/multi-app-composition/)

## Reference

- [Multi-App Composition Documentation](https://frontmcp.dev/learn/grouping-capabilities-into-apps)
- Related skills: `project-structure-standalone`, `project-structure-nx`, `configure-auth`, `create-tool`
