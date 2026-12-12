# Upgrading to FrontMCP 2.0: outline

> Outline of the 1.x to 2.0 upgrade guide. The published guide is written from it on frontmcp.dev
> (`/learn/upgrading-a-server`). Each section lists the [`BREAKING_CHANGES.v2.md`](BREAKING_CHANGES.v2.md)
> entries it covers; a change adds its steps under its section when it writes its entry.

## Before you upgrade

- Move to the latest 1.15.x first: `npx frontmcp@1.15 upgrade --to 1.15`. It applies the 1.x automatic fixes of the
  releases you cross and lists the 1.x entries to read; run your tests on 1.15.x before going on.
- Read the one-time notices your server logs: each links to its entry below. <!-- TODO: how to find them -->
- Turn on the `future` flags, then the opt-ins whose default flips, and run your tests. 1.x gets no other 2.0 options or notices: the rest changes in 2.0 alone.
- Then preview the move to 2.0 with the 2.0 CLI, `npx frontmcp@2 upgrade --to 2.0.0 --dry-run`, and run it without
  `--dry-run`. It applies the fixes of any 1.x release you have not crossed yet, then the 2.0 ones: it rewrites
  `servingMode: 'hybrid'` to `'static'` (BC2-043) and gives each `App.esm()` without a `namespace` or `name` its 1.x
  namespace (BC2-044). It lists every other 2.0 entry with its link into
  [`BREAKING_CHANGES.v2.md`](BREAKING_CHANGES.v2.md). A project on a 2.0.0 pre-release gets the 2.0 fixes again, and
  they leave code they already changed as it is; a project on 2.0.0 or later gets none of them.

### `future` flags (set in `@FrontMcp({ future })`)

| Flag                    | Entry                                                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `builtInHost`           | [BC2-001](BREAKING_CHANGES.v2.md#bc2-001-the-built-in-host-serves-every-node-server): The built-in host serves every Node server                                             |
| `reservedClaims`        | [BC2-007](BREAKING_CHANGES.v2.md#bc2-007-frontmcp-alone-sets-the-claims-that-tell-a-person-from-a-machine): FrontMCP alone sets the claims that tell a person from a machine |
| `finalizeHookAnswers`   | [BC2-011](BREAKING_CHANGES.v2.md#bc2-011-a-hooks-answer-to-a-tool-call-is-the-tools-output): A hook's answer to a tool call is the tool's output                             |
| `uniqueFlowNames`       | [BC2-012](BREAKING_CHANGES.v2.md#bc2-012-a-flow-name-another-class-registered-is-refused): A flow name another class registered is refused                                   |
| `finalizeAfterStream`   | [BC2-013](BREAKING_CHANGES.v2.md#bc2-013-a-streamed-2026-07-28-request-closes-once-its-stream-ends): A streamed 2026-07-28 request closes once its stream ends               |
| `strictAvailableWhen`   | [BC2-014](BREAKING_CHANGES.v2.md#bc2-014-an-availablewhen-value-frontmcp-never-reports-fails-startup): An availableWhen value FrontMCP never reports fails startup           |
| `uniqueEntryNames`      | [BC2-015](BREAKING_CHANGES.v2.md#bc2-015-two-available-entries-of-one-app-under-one-name-fail-startup): Two available entries of one app under one name fail startup         |
| `strictThrottleStorage` | [BC2-016](BREAKING_CHANGES.v2.md#bc2-016-a-throttlestorage-with-keys-it-does-not-read-stops-startup): A throttle.storage with keys it does not read stops startup            |

2.0 makes each of them but `builtInHost` the behaviour and no longer accepts it: a JS or JSON config that still sets one starts, with one warning naming its entry, and a TypeScript config fails to compile. Delete them once your tests pass with them on. `builtInHost` stays a `future` flag in 2.0 until #1582 moves the Express host into `@frontmcp/host-express`; BC2-001 describes it.

### Opt-ins whose default flips in 2.0

| Option                                                                                                      | Entry                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transport.sessions.missingSessionStatus: 400`                                                              | [BC2-020](BREAKING_CHANGES.v2.md#bc2-020-a-request-without-a-session-id-is-answered-400): A request without a session id is answered 400                                                                         |
| `health.keepLegacyRoute: true`                                                                              | [BC2-021](BREAKING_CHANGES.v2.md#bc2-021-healthenabled-false-keeps-get-health): health.enabled: false keeps GET /health                                                                                          |
| `transport.http.preferEnvPort` (frontmcp.config), `applyPort` and `envPrecedence: 'process'` (ConfigPlugin) | [BC2-022](BREAKING_CHANGES.v2.md#bc2-022-one-port-precedence-with-the-process-environment-first): One port precedence, with the process environment first                                                        |
| `auth.foreignTokens`: `'reject'` becomes `'auto'`                                                           | [BC2-023](BREAKING_CHANGES.v2.md#bc2-023-a-token-from-another-issuer-is-anonymous-only-where-anonymous-callers-are-admitted): A token from another issuer is anonymous only where anonymous callers are admitted |
| `providerConfig.discoveryEnabled: true`                                                                     | [BC2-024](BREAKING_CHANGES.v2.md#bc2-024-remote-mode-reads-its-providers-endpoints-from-the-providers-metadata): Remote mode reads its provider's endpoints from the provider's metadata                         |
| `singleFlight: true` (CachePlugin)                                                                          | [BC2-046](BREAKING_CHANGES.v2.md#bc2-046-concurrent-identical-cache-misses-run-once): Concurrent identical cache misses run once                                                                                 |
| `partition: 'grants'` (CachePlugin)                                                                         | [BC2-047](BREAKING_CHANGES.v2.md#bc2-047-the-cache-key-holds-the-tenant-and-granted-permissions): The cache key holds the tenant and granted permissions                                                         |
| `observability.tracing.exportFromEnv: true`                                                                 | [BC2-048](BREAKING_CHANGES.v2.md#bc2-048-otel_exporter_otlp_endpoint-alone-exports-traces): OTEL_EXPORTER_OTLP_ENDPOINT alone exports traces                                                                     |
| `keepThinking: true` (Anthropic adapter, `llm`)                                                             | [BC2-049](BREAKING_CHANGES.v2.md#bc2-049-the-anthropic-adapter-keeps-a-thinking-models-thinking-blocks): The Anthropic adapter keeps a thinking model's thinking blocks                                          |
| `startStepsWhenReady: true` (workflow)                                                                      | [BC2-050](BREAKING_CHANGES.v2.md#bc2-050-ready-workflow-steps-start-without-waiting-for-their-batch): Ready workflow steps start without waiting for their batch                                                 |
| `frontmcp install --confirm-addons`                                                                         | [BC2-166](BREAKING_CHANGES.v2.md#bc2-166-frontmcp-install-skips-unconfirmed-native-addons-without-a-terminal): frontmcp install skips unconfirmed native addons without a terminal                               |

2.0 makes each of these the default and logs none of the 1.15 warnings about them. Each option stays, so an explicit value keeps the 1.x behaviour: `missingSessionStatus: 200`, `keepLegacyRoute: false`, `foreignTokens: 'reject'`, `discoveryEnabled: false`, `exportFromEnv: false`, `keepThinking: false`, `startStepsWhenReady: false`. The port options are replaced by one order (BC2-022). `frontmcp install --confirm-addons` has no value that keeps 1.x: it is accepted with a notice and has no effect, and `--yes` installs the addons as 1.x did without a terminal (BC2-166).

`providerConfig.forwardClaims` does not flip: it stays opt-in, so identity-provider claims stay out of FrontMCP's tokens unless listed, and the line that says so is logged at debug level.

## Changes by area

### Packages and installation

What `npm i @frontmcp/sdk` installs, and what a server adds itself.

- [BC2-002](BREAKING_CHANGES.v2.md#bc2-002-express-cors-raw-body-and-content-type-are-not-peers-of-frontmcpsdk): express, cors, raw-body and content-type are not peers of @frontmcp/sdk
- [BC2-051](BREAKING_CHANGES.v2.md#bc2-051-optional-parts-of-frontmcpsdk-are-optional-peer-dependencies): Optional parts of @frontmcp/sdk are optional peer dependencies
- [BC2-017](BREAKING_CHANGES.v2.md#bc2-017-frontmcp-runs-on-the-mcp-sdk-v2): FrontMCP runs on the MCP SDK v2
- [BC2-052](BREAKING_CHANGES.v2.md#bc2-052-vercel-kv-storage-is-removed): Vercel KV storage is removed
- [BC2-156](BREAKING_CHANGES.v2.md#bc2-156-frontmcpnx-needs-nx-23-or-later): @frontmcp/nx needs Nx 23 or later
- [BC2-158](BREAKING_CHANGES.v2.md#bc2-158-jest-compiles-entities-which-frontmcpuipack-loads): Jest compiles entities, which @frontmcp/uipack loads
- [BC2-163](BREAKING_CHANGES.v2.md#bc2-163-modelcontextprotocolclient-is-an-optional-peer-install-it-to-connect): @modelcontextprotocol/client is an optional peer: install it to connect
- [BC2-167](BREAKING_CHANGES.v2.md#bc2-167-the-redis-clients-frontmcputils-and-frontmcpauth-return-are-typed-frontmcpredisclient-not-iorediss-redis): The Redis clients @frontmcp/utils and @frontmcp/auth return are typed FrontMcpRedisClient, not ioredis's Redis
- [BC2-168](BREAKING_CHANGES.v2.md#bc2-168-frontmcpstorage-sqlites-databases-are-typed-sqlitedatabase-not-better-sqlite3s-database): @frontmcp/storage-sqlite's databases are typed SqliteDatabase, not better-sqlite3's Database
- [BC2-169](BREAKING_CHANGES.v2.md#bc2-169-a-worker-gets-the-browser-incomingmessage-and-httpserverresponse-classes): A Worker gets the browser IncomingMessage and HttpServerResponse classes
- [BC2-173](BREAKING_CHANGES.v2.md#bc2-173-frontmcpplugin-skilled-openapis-optional-enclave-and-undici-peers-have-version-ranges): @frontmcp/plugin-skilled-openapi's optional Enclave and undici peers have version ranges

**Vercel KV (BC2-052).** `@vercel/kv` is no longer a peer of any FrontMCP package. A server that used it installs
`@upstash/redis` instead (`npm i @upstash/redis`); see "Removed options and APIs" for the config.

**Nx (BC2-156).** In an Nx workspace, move to Nx 23 or 24 before installing `@frontmcp/nx` 2.0: run `npx nx migrate 23`
and `npx nx migrate --run-migrations`, then the same for `24`. npm refuses `@frontmcp/nx` 2.0 next to Nx 22.

**Jest (BC2-158).** `entities` is ESM-only in 2.0. `frontmcp test` and the `@frontmcp/testing` presets compile it; in a Jest
config of your own, add `entities` next to `jose` in `transformIgnorePatterns`.

**MCP client (BC2-163).** `npm i @frontmcp/sdk` no longer installs `@modelcontextprotocol/client`. A server that calls
`connect()` (or `connectOpenAI()` and the other `connect*()`, or `server.connect()` on a `create()` server), has
`App.remote()` or `Agent.remote()` apps, or is bundled for a browser or a Worker without `@frontmcp/react` or
`@frontmcp/edge`, adds it: `npm i @modelcontextprotocol/client`.
`@frontmcp/testing` brings it for tests.

**Types without the optional peers (BC2-167, BC2-168).** The declarations of the SDK and the packages it installs, and
of `@frontmcp/storage-sqlite`, resolve without `ioredis`, `vectoriadb`, `better-sqlite3` and the other optional peers,
under `nodenext` and `bundler` resolution with `skipLibCheck: false`. The Redis clients they return are typed
`FrontMcpRedisClient`, and the SQLite databases `SqliteDatabase`: code that calls an ioredis or better-sqlite3 member
those types lack narrows first (`adapter.getClient() as Redis | undefined`, `store.getDatabase() as Database.Database`).
They use Node's types and reference `@types/node`, an optional peer of `@frontmcp/sdk`, `protocol`, `auth` and `utils`,
so a project whose tsconfig lists no `types` still gets them; with `skipLibCheck: false`, install it (`npm i -D @types/node`).

**Cloudflare Workers (BC2-169).** Nothing to change, unless your own Worker code uses `IncomingMessage` or
`HttpServerResponse` from `@frontmcp/protocol` as `node:http`'s classes: import `node:http` there yourself.

**Skilled OpenAPI peers (BC2-173).** `@frontmcp/plugin-skilled-openapi` takes `@enclave-vm/*` `^2.21.4` and `undici`
`^7.24.5` as optional peers, where 1.x took any version. npm refuses (`ERESOLVE`) a project that has one of them installed
outside its range; Yarn and pnpm warn. Move the copies you have into the ranges:
`npm i @enclave-vm/core@^2.21.4 @enclave-vm/ast@^2.21.4 undici@^7.24.5` (`yarn add` or `pnpm add` with the same
specifiers, only the packages you have).

Steps for packages:

1. **Check what you use** ([BC2-051](BREAKING_CHANGES.v2.md#bc2-051-optional-parts-of-frontmcpsdk-are-optional-peer-dependencies)): a `cron` duty or workflow needs `croner`; Redis storage (`redis` config, `REDIS_URL` or `REDIS_HOST`) needs `ioredis`; `skills/search` needs `vectoriadb`.
2. **Add them:** list each one in your own `dependencies` (`npm i croner ioredis vectoriadb`, only the ones you use).
3. **Verify:** start the server and run a search or a scheduled run. A missing package fails with an error that names it and the install command.

<!-- TODO: what to check, what to change, how to verify (other entries) -->

### What your MCP client sees

Wire-level changes. `frontmcp upgrade` can't rewrite clients: check every client that reads error codes, `data.code` / `_meta.code`, tool names or `_meta` keys, FrontMCP's own included.

- [BC2-020](BREAKING_CHANGES.v2.md#bc2-020-a-request-without-a-session-id-is-answered-400): A request without a session id is answered 400
- [BC2-023](BREAKING_CHANGES.v2.md#bc2-023-a-token-from-another-issuer-is-anonymous-only-where-anonymous-callers-are-admitted): A token from another issuer is anonymous only where anonymous callers are admitted
- [BC2-029](BREAKING_CHANGES.v2.md#bc2-029-one-error-contract-the-error-class-decides-the-answer): One error contract: the error class decides the answer
- [BC2-030](BREAKING_CHANGES.v2.md#bc2-030-an-unknown-tool-is-answered-with--32602): An unknown tool is answered with -32602
- [BC2-031](BREAKING_CHANGES.v2.md#bc2-031-credentials-and-authorization-the-user-must-give-use-url-elicitation-or-an-iserror-result): Credentials and authorization the user must give use URL elicitation or an isError result
- [BC2-032](BREAKING_CHANGES.v2.md#bc2-032--32029-is-removed-and-a-session-not-found-answers--32600): -32029 is removed, and a session not found answers -32600
- [BC2-034](BREAKING_CHANGES.v2.md#bc2-034-http-refusals-on-the-mcp-endpoint-are-json-rpc-errors): HTTP refusals on the MCP endpoint are JSON-RPC errors
- [BC2-130](BREAKING_CHANGES.v2.md#bc2-130-cors-preflights-run-through-the-httprequest-flow): CORS preflights run through the http:request flow
- [BC2-035](BREAKING_CHANGES.v2.md#bc2-035-job-and-workflow-errors-have-their-own-classes): Job and workflow errors have their own classes
- [BC2-036](BREAKING_CHANGES.v2.md#bc2-036-openapi-adapter-errors-carry-_metacode): OpenAPI adapter errors carry `_meta.code`
- [BC2-037](BREAKING_CHANGES.v2.md#bc2-037-taskconcurrencylimiterrors-code-is-task_concurrency_limit): TaskConcurrencyLimitError's code is TASK_CONCURRENCY_LIMIT
- [BC2-110](BREAKING_CHANGES.v2.md#bc2-110-an-authorities-refusal-names-the-entry-only): An authorities refusal names the entry only
- [BC2-044](BREAKING_CHANGES.v2.md#bc2-044-an-esm-apps-default-namespace-is-its-unscoped-package-name): An ESM app's default namespace is its unscoped package name
- [BC2-045](BREAKING_CHANGES.v2.md#bc2-045-namespaced-names-use--instead-of-): Namespaced names use . instead of :
- [BC2-056](BREAKING_CHANGES.v2.md#bc2-056-codecalls-and-the-dashboards-tools-are-named-with-): CodeCall's and the dashboard's tools are named with .
- [BC2-120](BREAKING_CHANGES.v2.md#bc2-120-a-cancelled-codecall-run-answers-run_cancelled): A cancelled CodeCall run answers RUN_CANCELLED
- [BC2-043](BREAKING_CHANGES.v2.md#bc2-043-servingmode-hybrid-is-removed): servingMode 'hybrid' is removed
- [BC2-008](BREAKING_CHANGES.v2.md#bc2-008-skills-serve-only-the-mcp-skills-extension-sep-2640): Skills serve only the MCP Skills extension (SEP-2640)
- [BC2-004](BREAKING_CHANGES.v2.md#bc2-004-form-bodies-and-express-4-query-strings-are-flat-fields-and-json-must-be-utf-8): Form bodies and Express 4 query strings are flat fields, and JSON must be UTF-8
- [BC2-013](BREAKING_CHANGES.v2.md#bc2-013-a-streamed-2026-07-28-request-closes-once-its-stream-ends): A streamed 2026-07-28 request closes once its stream ends
- [BC2-017](BREAKING_CHANGES.v2.md#bc2-017-frontmcp-runs-on-the-mcp-sdk-v2): FrontMCP runs on the MCP SDK v2

What each error answers in 2.0 (#1704). A tool error is an `isError: true` result whose `_meta.code` names it; every
other error is a JSON-RPC error whose `data.code` names it (a schema refusal on a 2025-era session has no `data`).
`_meta` and `data` carry the same fields: `code`, `errorId`, `timestamp`, `remedy` when set, the error's own public
fields, and `stack` outside production only. Check every client that reads codes against this table, FrontMCP's own
included (`@frontmcp/testing`, `connect()`, the LLM adapters).

| Case                                                                                                                                                | 1.x                                                                                                              | 2.0                                                                                                                                                                                            | Entry   |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| A tool's `this.fail(new Error())`                                                                                                                   | `_meta.code: SERVER_ERROR`                                                                                       | `TOOL_EXECUTION_ERROR`, as when thrown (masked in production either way)                                                                                                                       | BC2-029 |
| A resource's or prompt's `this.fail(new Error())`                                                                                                   | `-32603`, `data.code: SERVER_ERROR`                                                                              | `-32603`, `RESOURCE_READ_ERROR` / `PROMPT_EXECUTION_FAILED`                                                                                                                                    | BC2-029 |
| `this.fail('message')`, `ToolError`                                                                                                                 | (new)                                                                                                            | the message as it is; `TOOL_ERROR` (or `RESOURCE_ERROR`, `PROMPT_ERROR`, or the `code` given)                                                                                                  | BC2-029 |
| A guard error thrown in a tool                                                                                                                      | `TOOL_EXECUTION_ERROR`                                                                                           | its own code (`CONCURRENCY_LIMIT`, `EXECUTION_TIMEOUT`, ...)                                                                                                                                   | BC2-029 |
| A 429, 408, 409 or 503 error outside `tools/call`                                                                                                   | `-32602`                                                                                                         | `-32603`, with `data.code` (`data.retryAfterMs` for a rate limit)                                                                                                                              | BC2-029 |
| `RemoteResourceNotFoundError` on a 2025-era session                                                                                                 | `-32602`                                                                                                         | `-32002`, as `ResourceNotFoundError`                                                                                                                                                           | BC2-029 |
| `data.status` (`FEATURE_OFF`, `LAZY_APP_LOAD_FAILED`, `STALE_TOOL_LIST`)                                                                            | present                                                                                                          | removed; `data.timestamp` added                                                                                                                                                                | BC2-029 |
| A 2026-07-28 error with its own JSON-RPC shape                                                                                                      | no `data.code` / `data.errorId`                                                                                  | `data.code`, `data.errorId`                                                                                                                                                                    | BC2-029 |
| An error in a list method or `completion/complete` on a 2025-era session                                                                            | `-32603` with the error's own message, no `data`, also in production                                             | the class's code (`-32602` invalid cursor), masked in production, `data.code`; a refused completion is empty                                                                                   | BC2-029 |
| A request a method's schema refuses with at least one issue                                                                                         | `-32603` with the raw validation issues                                                                          | `-32602` `Invalid params: <path>: <problem>`, with `data.code: INVALID_REQUEST_PARAMS`, `data.errorId` and `data.issues` on 2026-07-28 (no `data` on a 2025-era session; `tools/call`: below)  | BC2-029 |
| `MissingClientCapabilityError` inside a task                                                                                                        | stored as `-32602`                                                                                               | stored as `-32021`                                                                                                                                                                             | BC2-029 |
| `tools/call` of an unknown tool, or one hidden from the caller (`internal`, `availableWhen`, skills-only, `authorities`)                            | `isError` result, `TOOL_NOT_FOUND` (`ENTRY_UNAVAILABLE` for `availableWhen`)                                     | JSON-RPC `-32602`, `data.code: TOOL_NOT_FOUND`, before any hook runs                                                                                                                           | BC2-030 |
| A malformed `tools/call`                                                                                                                            | `-32602`, no `data`                                                                                              | 2026-07-28: `-32602` with `data.code: INVALID_REQUEST_PARAMS`; 2025-era session: unchanged, the MCP SDK's `-32602` `Invalid tools/call request: ...`, no `data`                                | BC2-030 |
| A name the session's older list never showed                                                                                                        | `STALE_TOOL_LIST`                                                                                                | `-32602`, `TOOL_NOT_FOUND` where the process knows the session's list (a gone tool it showed stays `STALE_TOOL_LIST`; with no list here, any name from an unknown hash does too)               | BC2-030 |
| A `taskSupport: 'required'` tool without the tasks extension (2026-07-28)                                                                           | `-32602`, HTTP 200                                                                                               | `-32021`, HTTP 400, `data.requiredCapabilities`                                                                                                                                                | BC2-030 |
| A task over `tasks.maxConcurrentPerSession`                                                                                                         | `CONCURRENCY_LIMIT`                                                                                              | `TASK_CONCURRENCY_LIMIT`, with `maxConcurrent`                                                                                                                                                 | BC2-037 |
| `ToolCredentialsRequiredError`, client without URL-mode elicitation                                                                                 | thrown: `-32001`, link in `data.authUrl` / `data.auth_url`; failed: `isError` without the link                   | `isError`, text `Connect github to use deploy_app: <authUrl>`, `_meta.code: TOOL_CREDENTIALS_REQUIRED`, `tool`, `providers`, `authUrl` (or `signInRequired`)                                   | BC2-031 |
| `ToolCredentialsRequiredError`, 2025-11-25 client with URL-mode elicitation to a server with `elicitation.enabled`                                  | in-band `elicitation/create`, then `-32001`                                                                      | `-32042` with `data.elicitations` (`mode: 'url'`, `elicitationId`, `url`, `message`); the client retries                                                                                       | BC2-031 |
| `ToolCredentialsRequiredError` or `AuthorizationRequiredError`, 2026-07-28 request with URL-mode elicitation to a server with `elicitation.enabled` | `input_required` (credentials only); `-32001` on an answered retry                                               | `input_required` with `connect-<provider>` / `authorize-<app>` in `tools/call`, `resources/read` and `prompts/get` (`-32003` in any other method); an answered retry gets the `isError` result | BC2-031 |
| `AuthorizationRequiredError`, client without URL-mode elicitation                                                                                   | `isError`, `_meta.auth_url`, `authorization_required`, `required_scopes`, `session_mode`, `supports_incremental` | `isError`, text `Authorize slack to use send_message: <authUrl>`, `_meta.code: AUTHORIZATION_REQUIRED`, `app`, `tool`, `authUrl`, `requiredScopes`, `signInRequired`                           | BC2-031 |
| Either, in `resources/read` or `prompts/get` without URL-mode elicitation                                                                           | `-32001` / `-32003`                                                                                              | `-32003` with the same `data`                                                                                                                                                                  | BC2-031 |
| Either, inside a task                                                                                                                               | stored as `-32001` / `isError`                                                                                   | stored as the `isError` result                                                                                                                                                                 | BC2-031 |
| A tool's uncaught `this.callTool()` failure                                                                                                         | the called tool's error as the caller's own (`INVALID_INPUT`, ...)                                               | `CALLED_TOOL_FAILED` naming the tool and why (masked if internal), `innerCode`, `innerTool`                                                                                                    | BC2-033 |
| A `catch` around `this.callTool()`                                                                                                                  | `FlowControl` (`originalError`) after `this.fail()`, else the error                                              | `CalledToolError` (`cause`, `innerCode`, `innerTool`); client signals pass unwrapped                                                                                                           | BC2-033 |
| A CodeCall script's call needing credentials or client input                                                                                        | a `tool_error` the script could catch                                                                            | the signal, answered to the client; the run is kept paused there, and the client's retry continues it                                                                                          | BC2-033 |
| A request without a session id (not `initialize`)                                                                                                   | HTTP 200, `-32600`, no `data.code`                                                                               | HTTP 400, `-32600`, `SESSION_NOT_INITIALIZED` (`missingSessionStatus: 200` keeps 200)                                                                                                          | BC2-020 |
| `throttle.global` exceeded                                                                                                                          | HTTP 429, `-32029`, no `data`                                                                                    | HTTP 429 + `Retry-After`, `-32603`, `RATE_LIMIT_EXCEEDED`, `data.retryAfterMs`                                                                                                                 | BC2-032 |
| A session the server does not hold                                                                                                                  | HTTP 404, `-32001` (or `-32000`)                                                                                 | HTTP 404, `-32600`, `SESSION_NOT_FOUND`                                                                                                                                                        | BC2-032 |
| An IP `throttle.ipFilter` rejects (MCP endpoint)                                                                                                    | HTTP 403, `-32001`                                                                                               | HTTP 403, `-32003`, `IP_REJECTED`                                                                                                                                                              | BC2-032 |
| A `DELETE` of an ended or another caller's session                                                                                                  | HTTP 404, `text/plain` `Session not found`                                                                       | HTTP 404, JSON-RPC `-32600`, `SESSION_NOT_FOUND`                                                                                                                                               | BC2-034 |
| A `PublicMcpError` thrown out of the MCP request                                                                                                    | its status, `{ "error": message }`                                                                               | its status, JSON-RPC error with the class's code and `data.code`                                                                                                                               | BC2-034 |
| Any other error out of the MCP request                                                                                                              | HTTP 500, `text/plain` `Internal Server Error`                                                                   | HTTP 500, `-32603`, `SERVER_ERROR`, masked in production                                                                                                                                       | BC2-034 |
| 401 / 403 on the MCP endpoint                                                                                                                       | `{ "error": "Unauthorized" }` / `{ "error": "Forbidden" }`                                                       | `-32001` `UNAUTHORIZED` / `-32003` `INSUFFICIENT_SCOPE`, same `WWW-Authenticate`                                                                                                               | BC2-034 |
| 415, 503 (owner unreachable, unconfirmed `DELETE`) on the MCP endpoint                                                                              | `-32000`, `data.code` only on the unconfirmed `DELETE`                                                           | 415 `-32600` `UNSUPPORTED_MEDIA_TYPE`; 503 `-32603` with `data.code` and `data.retryAfterMs`                                                                                                   | BC2-034 |
| `GET` / `DELETE` under 2026-07-28                                                                                                                   | HTTP 405, `text/plain`                                                                                           | HTTP 405 + `Allow: POST`, `-32600`, `METHOD_NOT_ALLOWED`                                                                                                                                       | BC2-034 |
| An unknown run from `get_job_status` / `get_workflow_status` / `cancel_job`                                                                         | `INVALID_INPUT` / masked `SERVER_ERROR` / `JOB_RUN_NOT_FOUND`                                                    | `JOB_RUN_NOT_FOUND`, with `runId`                                                                                                                                                              | BC2-035 |
| A job or workflow tool imported by hand, on a server whose jobs system is off                                                                       | masked `SERVER_ERROR`                                                                                            | `JOBS_DISABLED`, its message public                                                                                                                                                            | BC2-035 |
| `register_job` / `register_workflow` with a taken name                                                                                              | masked `SERVER_ERROR`                                                                                            | `JOB_ALREADY_EXISTS`                                                                                                                                                                           | BC2-035 |
| `remove_job` / `remove_workflow` of an entry declared in code                                                                                       | masked `SERVER_ERROR`                                                                                            | `INVALID_INPUT`                                                                                                                                                                                | BC2-035 |
| An OpenAPI tool's upstream non-2xx answer                                                                                                           | `_meta.errorCode: OPENAPI_ERROR`, `_meta.status`                                                                 | `_meta.code: OPENAPI_UPSTREAM_ERROR`, `_meta.status`; no `errorCode`                                                                                                                           | BC2-036 |
| An OpenAPI tool's refused redirect                                                                                                                  | `_meta.errorCode: OPENAPI_REDIRECT_NOT_FOLLOWED`                                                                 | `_meta.code: OPENAPI_REDIRECT_NOT_FOLLOWED`, `_meta.status`                                                                                                                                    | BC2-036 |
| An OpenAPI argument of the wrong shape                                                                                                              | masked `TOOL_EXECUTION_ERROR`                                                                                    | `INVALID_INPUT`, its message public, never the value                                                                                                                                           | BC2-036 |
| `ApprovalRequiredError` (the approval plugin refuses a call)                                                                                        | `_meta.code: APPROVAL_REQUIRED` only; `-32600` outside `tools/call`                                              | `_meta.approval: { tool, state, options? }`; `-32003` outside `tools/call`                                                                                                                     | BC2-029 |
| CodeCall's `SelfReferenceError`, `ToolAccessDeniedError`, `ToolNotFoundError`                                                                       | masked `TOOL_EXECUTION_ERROR`                                                                                    | `SELF_REFERENCE`, `ACCESS_DENIED`, `TOOL_NOT_FOUND`                                                                                                                                            | BC2-029 |
| `codecall.resume`, `codecall.cancel` or a client's retry of a run `codecall.cancel` ended                                                           | `RUN_NOT_PAUSED` (409)                                                                                           | `RUN_CANCELLED` (410)                                                                                                                                                                          | BC2-120 |

To verify: run your client's tests against a 2.0 server, and in production check that each error your server means
for the model is a `this.fail('message')`, a `ToolError` or a public FrontMCP error: a plain `Error` reads as
`Internal FrontMCP error ... error ID`.

- **BC2-013:** under MCP 2026-07-28, the closing stages of a streamed request (`audit`, `metrics`, `finalize`, ...) and
  their hooks run once the stream ends. Check that an `http:request` hook on those stages does not expect to run
  before the tool. Verify: a streamed tool call's audit record comes after the tool's own logs.

- **BC2-023:** on a public server, a JWT from an issuer the server does not know is served as an anonymous caller
  instead of 401, unless `publicAccess` admits no tool and no prompt. Keep 1.x with `auth.foreignTokens: 'reject'`.
  A JWT of the server's own (its `JWT_SECRET` or `signKey`, or naming it as the issuer) that is for another
  resource, expired or otherwise fails a check stays 401 with `error="invalid_token"` under every setting, now
  `'anonymous'` too. Check: a client that sends such a token gets a token for this server instead. Verify: a JWT
  signed with the server's key for `https://other.example.com` gets 401 with `WWW-Authenticate`.

### The HTTP host and routes

The built-in host, Express through `@frontmcp/host-express`, and `fetch` routes.

- [BC2-001](BREAKING_CHANGES.v2.md#bc2-001-the-built-in-host-serves-every-node-server): The built-in host serves every Node server
- [BC2-002](BREAKING_CHANGES.v2.md#bc2-002-express-cors-raw-body-and-content-type-are-not-peers-of-frontmcpsdk): express, cors, raw-body and content-type are not peers of @frontmcp/sdk
- [BC2-003](BREAKING_CHANGES.v2.md#bc2-003-gethandler-returns-a-node-request-listener): getHandler() returns a Node request listener
- [BC2-004](BREAKING_CHANGES.v2.md#bc2-004-form-bodies-and-express-4-query-strings-are-flat-fields-and-json-must-be-utf-8): Form bodies and Express 4 query strings are flat fields, and JSON must be UTF-8
- [BC2-005](BREAKING_CHANGES.v2.md#bc2-005-web-standard-routes-are-the-default-style-of-httproutes): Web-standard routes are the default style of http.routes
- [BC2-006](BREAKING_CHANGES.v2.md#bc2-006-the-landing-page-is-on-by-default): The landing page is on by default
- [BC2-020](BREAKING_CHANGES.v2.md#bc2-020-a-request-without-a-session-id-is-answered-400): A request without a session id is answered 400
- [BC2-021](BREAKING_CHANGES.v2.md#bc2-021-healthenabled-false-keeps-get-health): health.enabled: false keeps GET /health
- [BC2-034](BREAKING_CHANGES.v2.md#bc2-034-http-refusals-on-the-mcp-endpoint-are-json-rpc-errors): HTTP refusals on the MCP endpoint are JSON-RPC errors

- **BC2-020:** see "What your MCP client sees".
- **BC2-021:** with `health.enabled: false`, `GET /health` answers `{ status: 'ok' }`. Check a probe that expects 404
  there; set `health.keepLegacyRoute: false` to keep it.

Steps for the host:

1. **Find what uses Express** ([BC2-001](BREAKING_CHANGES.v2.md#bc2-001-the-built-in-host-serves-every-node-server)): on 1.15, set `future: { builtInHost: true }` and run your tests. A route that calls `res.sendFile()`, `res.cookie()`, `res.type()`, `res.set()`, `req.ip` or another Express member throws `HttpHostFeatureError`, naming it. A route path such as `/files/*rest` is refused at startup.
2. **Port or keep Express** ([BC2-005](BREAKING_CHANGES.v2.md#bc2-005-web-standard-routes-are-the-default-style-of-httproutes)): rewrite such a route as a `fetch` route (`fetch: (request, { params }) => Response`), or set headers with `res.setHeader()`. To keep Express, install `@frontmcp/host-express`, `express` and `cors`, and set `http: { hostFactory: expressHost() }`. Installing the package alone does not switch the host.
3. **Handlers you export** ([BC2-003](BREAKING_CHANGES.v2.md#bc2-003-gethandler-returns-a-node-request-listener)): `createHandler()` and `getHandler()` return a `(req, res)` listener. Code that calls `app.use()` on the result serves on `expressHost()` instead. The `frontmcp build` entries for Lambda and Vercel need no change.
4. **Bodies and query strings** ([BC2-004](BREAKING_CHANGES.v2.md#bc2-004-form-bodies-and-express-4-query-strings-are-flat-fields-and-json-must-be-utf-8)): read nested form and query keys as flat keys (`req.body['b[c]']`), and have clients send JSON as UTF-8.
5. **Dependencies** ([BC2-002](BREAKING_CHANGES.v2.md#bc2-002-express-cors-raw-body-and-content-type-are-not-peers-of-frontmcpsdk)): the SDK no longer brings `express`, `cors`, `raw-body` or `content-type`. Add the ones your own code imports to your `dependencies`. `http.cors` needs no package. `http.userContent` and `expressHost()` need `@frontmcp/host-express`, `express` and `cors`. Import `ExpressHostAdapter` from `@frontmcp/host-express`; the `ExpressHostModule` type is gone from `@frontmcp/sdk` (use `typeof import('@frontmcp/host-express')`).
6. **Remove the flag:** delete `future.builtInHost` from your config. 2.0 logs one warning while it is there.
7. **Landing page** ([BC2-006](BREAKING_CHANGES.v2.md#bc2-006-the-landing-page-is-on-by-default)): a browser that opens the MCP URL gets a page with the server's name and tools. Set `http.landingPage: false` to keep the 1.x error answer.
8. **CORS preflights** ([BC2-130](BREAKING_CHANGES.v2.md#bc2-130-cors-preflights-run-through-the-httprequest-flow)): the `http:request` flow answers them, so its early stages and closing stages, and their hooks, now run for `OPTIONS`. Check hooks on those stages that assume a POST, and count preflights in `throttle.global`. A per-tenant origin list goes in a `Did('resolveCors')` hook that changes `state.corsPreflight.headers`.
9. **Verify:** the server's startup line reads `MCP HTTP (node:http) on ...` (or `(Express)` on `expressHost()`), and your route tests pass.

<!-- TODO: what to check, what to change, how to verify (other entries) -->

### Configuration and ports

One port precedence, the environment before `.env` files, and YAML read with js-yaml 5.

- [BC2-022](BREAKING_CHANGES.v2.md#bc2-022-one-port-precedence-with-the-process-environment-first): One port precedence, with the process environment first
- [BC2-161](BREAKING_CHANGES.v2.md#bc2-161-complex-yaml-keys-and-set-are-refused-on-js-yaml-5): Complex YAML keys and !!set are refused on js-yaml 5
- [BC2-162](BREAKING_CHANGES.v2.md#bc2-162-a-scaffolded-project-lists-the-frontmcp-cli-in-devdependencies): A scaffolded project lists the frontmcp CLI in devDependencies
- [BC2-164](BREAKING_CHANGES.v2.md#bc2-164-a-scaffolded-project-no-longer-depends-on-frontmcpadapters): A scaffolded project no longer depends on @frontmcp/adapters

- **BC2-022:** one port order, most important first: `frontmcp dev --port`, `PORT` in the environment, a `PORT` in
  `.env`, `@FrontMcp({ http: { port } })`, the CLI config port (`transport.http.port`, a deployment's
  `server.http.port`), then 3000. Check: where `PORT` is set for the server (the platform, a `.env`, the shell) and
  whether `http.port` in code differs from it; in 2.0 `PORT` wins. Change: remove `transport.http.preferEnvPort` from
  frontmcp.config and `applyPort` from `ConfigPlugin.init()`; both are ignored with a notice naming BC2-022. A
  schema-less ConfigPlugin now serves the environment's value over `.env` (`envPrecedence: 'file'` keeps 1.x).
  Verify: the startup line `MCP HTTP (...)` names the port you expect.
- **BC2-161:** `config.yml`, SKILL.md frontmatter, YAML overlays and `frontmcp eval` suites load as in 1.x, merge keys,
  dates and empty files included. Check: search them for `? ` complex keys, `[...]:` flow keys, `!!set` and `0b`
  numbers. Change: use a string key or a nested mapping, a list, and a decimal or `0x` number. Verify: the server
  starts with no YAML error and `skills/list` lists every skill.

### MCP protocol and types

The MCP SDK v2 underneath, and the type changes it brings.

- [BC2-017](BREAKING_CHANGES.v2.md#bc2-017-frontmcp-runs-on-the-mcp-sdk-v2): FrontMCP runs on the MCP SDK v2
- [BC2-018](BREAKING_CHANGES.v2.md#bc2-018-capability-values-are-typed-as-json-objects): Capability values are typed as JSON objects
- [BC2-019](BREAKING_CHANGES.v2.md#bc2-019-a-tools-input-schema-properties-are-typed-as-json-values): A tool's input-schema properties are typed as JSON values
- [BC2-013](BREAKING_CHANGES.v2.md#bc2-013-a-streamed-2026-07-28-request-closes-once-its-stream-ends): A streamed 2026-07-28 request closes once its stream ends

Steps:

1. **Imports** ([BC2-017](BREAKING_CHANGES.v2.md#bc2-017-frontmcp-runs-on-the-mcp-sdk-v2)): search your code for `@modelcontextprotocol/sdk`. Import those MCP types from `@frontmcp/sdk` (or `@frontmcp/protocol`) instead, or list the MCP SDK package you use in your own dependencies. A prompt generated by `@frontmcp/nx-plugin` before 2.0 imports `GetPromptResult` that way.
2. **Tests that use `McpClient` from `@frontmcp/testing`** ([BC2-017](BREAKING_CHANGES.v2.md#bc2-017-frontmcp-runs-on-the-mcp-sdk-v2)): an error built from a server's response no longer starts with `MCP error <code>: `, a timeout fails with an `SdkError` whose `code` is `REQUEST_TIMEOUT` (not `-32001`), and `listTools()`, `listResources()`, `listResourceTemplates()` and `listPrompts()` without params return every page. Update assertions on those messages, codes and page counts.
3. **Capabilities** ([BC2-018](BREAKING_CHANGES.v2.md#bc2-018-capability-values-are-typed-as-json-objects)): where you build `ServerCapabilities` or `ClientCapabilities` values for `experimental`, `extensions`, `logging` or `completions` from an interface or a `Record<string, unknown>`, use a type alias of JSON values or a literal.
4. **Tool input schemas** ([BC2-019](BREAKING_CHANGES.v2.md#bc2-019-a-tools-input-schema-properties-are-typed-as-json-values)): where you build `ListToolsResult` or MCP `Tool` objects by hand with `inputSchema.properties` typed `Record<string, object>` or `Record<string, unknown>`, give the properties JSON-typed values or a literal. Tools declared with `@Tool` and zod are unaffected.
5. **Verify:** your project's typecheck passes, and your tests that call the server through `McpClient` pass.

### Production defaults

What a production server must set, and what it gets without asking.

- [BC2-026](BREAKING_CHANGES.v2.md#bc2-026-a-production-server-sets-auth-explicitly): A production server sets auth explicitly
- [BC2-027](BREAKING_CHANGES.v2.md#bc2-027-a-production-server-has-a-server-wide-rate-limit-by-default): A production server has a server-wide rate limit by default
- [BC2-028](BREAKING_CHANGES.v2.md#bc2-028-thisfetch-refuses-private-loopback-and-metadata-addresses-by-default): this.fetch refuses private, loopback and metadata addresses by default
- [BC2-080](BREAKING_CHANGES.v2.md#bc2-080-a-dpop-bound-access-token-is-never-accepted-as-a-bearer-token): A DPoP-bound access token is never accepted as a bearer token. Check whether your identity provider puts `cnf.jkt` in the tokens it issues for this server; if it does, set `auth.dpop` and send proofs from your clients.
- [BC2-110](BREAKING_CHANGES.v2.md#bc2-110-an-authorities-refusal-names-the-entry-only): An authorities refusal names the entry only. A `completion/complete` for a prompt or resource the caller's `authorities` refuse answers an empty completion (`{ completion: { values: [] } }`), not an error, with no policy path, values or scopes.

Steps:

1. **Auth** ([BC2-026](BREAKING_CHANGES.v2.md#bc2-026-a-production-server-sets-auth-explicitly)): find each `@FrontMcp` (and each `@App` of a `splitByApp` server) without `auth`. Add the mode you mean: `auth: { mode: 'public' }` keeps the server open to anyone, as 1.x served it; `transparent`, `local`, `remote` or `static` require a token.
2. **Rate limit** ([BC2-027](BREAKING_CHANGES.v2.md#bc2-027-a-production-server-has-a-server-wide-rate-limit-by-default)): a production server now allows each caller 600 requests a minute and 20 calls at once. If one of your callers needs more, set `throttle.global` and `throttle.globalConcurrency`, or `throttle: { enabled: false }`. Behind a load balancer, set `FRONTMCP_TRUST_PROXY=1` so anonymous callers are not counted as one. With several instances, give `throttle.storage` a Redis store.
3. **Outbound requests** ([BC2-028](BREAKING_CHANGES.v2.md#bc2-028-thisfetch-refuses-private-loopback-and-metadata-addresses-by-default)): `this.fetch` now refuses loopback, private, link-local and cloud metadata addresses, after DNS and on each redirect hop. Find each `this.fetch` that reaches localhost, a private network or a cluster-internal name, and list it: `fetch: { egress: { allow: ['orders.internal', '10.20.0.0/16'] } }`, or `fetch: { egress: { allowPrivate: true } }` for loopback and private addresses. Tests that call a local mock server through `this.fetch` need the same rule. Behind a proxy (`NODE_USE_ENV_PROXY`, `setGlobalDispatcher`) the connection cannot be pinned to the checked addresses and each hop is checked instead; set `fetch.egress.strict: true` to refuse those requests unless `allow` names their host. 1.15.x had no egress check, so no warning in its logs points at these calls: search the code for `this.fetch(`.
4. **State kept in memory** (not breaking): a production server now logs once, at startup, each store it keeps in memory (sessions, sign-ins, rate-limit counts, tasks and others) with the option that moves it to a shared store. Set those stores, or `storage: { memory: 'acknowledged' }` to keep memory on purpose; `storage: { memory: 'error' }` refuses to start instead (`IN_MEMORY_STATE`).
5. **Verify:** start the server with `NODE_ENV=production`. It refuses to start with `AUTH_MODE_REQUIRED` while a server or app has no `auth`; its log line `GuardManager initialized` shows `hasGlobalRateLimit: true` and `hasGlobalConcurrency: true`. A `this.fetch` that the rules refuse fails with `EGRESS_DENIED`.

### Authentication

Public, remote and local modes.

- [BC2-007](BREAKING_CHANGES.v2.md#bc2-007-frontmcp-alone-sets-the-claims-that-tell-a-person-from-a-machine): FrontMCP alone sets the claims that tell a person from a machine
- [BC2-023](BREAKING_CHANGES.v2.md#bc2-023-a-token-from-another-issuer-is-anonymous-only-where-anonymous-callers-are-admitted): A token from another issuer is anonymous only where anonymous callers are admitted
- [BC2-024](BREAKING_CHANGES.v2.md#bc2-024-remote-mode-reads-its-providers-endpoints-from-the-providers-metadata): Remote mode reads its provider's endpoints from the provider's metadata
- [BC2-026](BREAKING_CHANGES.v2.md#bc2-026-a-production-server-sets-auth-explicitly): A production server sets auth explicitly
- [BC2-153](BREAKING_CHANGES.v2.md#bc2-153-a-session-store-with-enablesigning-requires-a-signing-secret-in-every-environment): A session store with enableSigning requires a signing secret in every environment. Check each `RedisSessionStore` or `UpstashSessionStore` you build with `security.enableSigning`, tests included, and set `MCP_SESSION_SECRET` or `security.signingSecret` there.
- [BC2-155](BREAKING_CHANGES.v2.md#bc2-155-publicaccess-covers-resources): publicAccess covers resources
- [BC2-170](BREAKING_CHANGES.v2.md#bc2-170-local-and-remote-mode-on-a-routable-bind-need-a-configured-server-address): Local and remote mode on a routable bind need a configured server address

- **BC2-007:** a local `authenticate()` verifier's `gty`, `idtyp`, `client_id`, `azp`, `cid` and `appid` claims are
  dropped. Check: your 1.15 server logs `auth.authenticate returned the claim ...` once when a verifier returns one.
  Change: give the claim a name of your own (`upstream_client_id`) and read it under that name. Verify: a person's
  token shows `this.auth.principal.kind === 'person'`.

- **BC2-023:** see "What your MCP client sees".
- **BC2-024:** remote mode reads the endpoints `providerConfig` does not set from the provider's metadata, and fails
  startup without it. Check: `curl <provider>/.well-known/openid-configuration` (or `oauth-authorization-server`)
  answers with an `issuer` equal to `provider`. Change: set the endpoints, or `providerConfig.discoveryEnabled: false`
  to keep the appended paths. Verify: the server starts and a sign-in reaches the provider's authorize page.
- **BC2-155:** an anonymous caller reads, subscribes to and lists only the resources `publicAccess.resources` lists,
  and `resources` left out follows `tools` (none when `tools` is a list). Check: each `publicAccess` whose `tools` is a
  list, on a server whose anonymous callers read resources. Change: add `resources: [...]` with the URIs, URI
  templates or names they may read, or `resources: 'all'` for every resource. Verify: an anonymous `resources/read` of
  a listed resource answers, and an unlisted one answers -32003 `PUBLIC_ACCESS_DENIED`.
- **BC2-170:** local and remote mode on a listener that accepts any Host from the network refuse to start
  (`SERVER_ADDRESS_REQUIRED`) until a server address is configured. Check: your 1.15 server logs
  `no server address is configured` at startup (it listens with `FRONTMCP_BIND_ADDRESS=all`, `security.bindAddress`
  or a distributed build, and sets no allowed hosts). Change: set `FRONTMCP_PUBLIC_URL` to the URL clients use, the
  same value on every replica (`http://localhost:3000` for a container you reach on your machine), or
  `auth.local.issuer` to it, or list the names clients use in `http.security.dnsRebindingProtection.allowedHosts` /
  `FRONTMCP_ALLOWED_HOSTS`. Verify: the server starts, and a sign-in's access token has that URL as its `iss`.

<!-- TODO: what to check, what to change, how to verify -->

### Credentials and outbound requests

`authProviders`, the vault and `this.fetch`.

- [BC2-009](BREAKING_CHANGES.v2.md#bc2-009-authprovidersaccessor-requires-the-credential-lifecycle-methods): AuthProvidersAccessor requires the credential lifecycle methods
- [BC2-010](BREAKING_CHANGES.v2.md#bc2-010-authproviders-credentials-go-only-to-the-origins-their-provider-lists): authProviders credentials go only to the origins their provider lists
- [BC2-025](BREAKING_CHANGES.v2.md#bc2-025-the-authproviders-vault-requires-vault_secret): The authProviders vault requires VAULT_SECRET
- [BC2-028](BREAKING_CHANGES.v2.md#bc2-028-thisfetch-refuses-private-loopback-and-metadata-addresses-by-default): this.fetch refuses private, loopback and metadata addresses by default
- [BC2-031](BREAKING_CHANGES.v2.md#bc2-031-credentials-and-authorization-the-user-must-give-use-url-elicitation-or-an-iserror-result): Credentials and authorization the user must give use URL elicitation or an isError result
- [BC2-070](BREAKING_CHANGES.v2.md#bc2-070-connect-links-open-only-in-a-browser-signed-in-as-their-user): Connect links open only in a browser signed in as their user
- [BC2-071](BREAKING_CHANGES.v2.md#bc2-071-global-authproviders-credentials-are-independent-of-the-caller): Global authProviders credentials are independent of the caller
- [BC2-072](BREAKING_CHANGES.v2.md#bc2-072-credentials-stay-out-of-tool-results-and-serialize-redacted): Credentials stay out of tool results, and serialize redacted
- [BC2-073](BREAKING_CHANGES.v2.md#bc2-073-credential-factory-refresh-and-source-errors-are-logged-and-answered-without-their-message): Credential factory, refresh and source errors are logged and answered without their message
- [BC2-074](BREAKING_CHANGES.v2.md#bc2-074-revokeall-and-deleteuser-find-credentials-through-a-per-caller-index): revokeAll() and deleteUser() find credentials through a per-caller index
- [BC2-075](BREAKING_CHANGES.v2.md#bc2-075-authproviders-provider-names-cant-hold-): authProviders provider names can't hold ":"
- [BC2-152](BREAKING_CHANGES.v2.md#bc2-152-an-empty-vault_secret-is-unset-and-vaultencryption-requires-a-pepper): An empty VAULT_SECRET is unset, and VaultEncryption requires a pepper. Check your `.env` files and manifests for `VAULT_SECRET=` with no value, and code that calls `new VaultEncryption()` or `createEncryptedVault()` without a `pepper`.

Connect links in `local` and `remote` mode (BC2-070):

- What to check: whether your users sign in to the server in the browser they open connect links with. They do when
  their MCP client runs the server's OAuth sign-in in their default browser.
- What to change: nothing in that case. A server whose users never sign in in a browser (client-credentials tokens,
  tokens from another issuer) sets `auth: { connect: { requireSignedInBrowser: false } }`. A test that opens a connect
  link with plain HTTP signs in with the same cookie jar first, or sets that option.
- How to verify: open a connect link in a private window. The page answers 403 `signed_in_browser_required` and names
  the account; the same link still works in the browser you signed in with.
- During a rolling upgrade: a connect link made by a 1.x instance fails on a 2.0 one, and the reverse. The user runs
  the tool again for a new link.
- Optional: `authProvidersVault: { confirmationCode: true }` makes the connect page ask for a code that only the
  client's URL elicitation shows. Turn it on where links can't be bound to a browser (`transparent` mode, or
  `requireSignedInBrowser: false`). There every link asks for the code. A client with URL-mode elicitation shows it
  with the page; a client that shows only forms is shown it in a form first, and then the model gets the link. A
  client that shows no elicitation gets no connect link. Both need `elicitation: { enabled: true }`.

Steps for BC2-010 and BC2-028:

1. **Provider origins** ([BC2-010](BREAKING_CHANGES.v2.md#bc2-010-authproviders-credentials-go-only-to-the-origins-their-provider-lists)): in 1.15 logs, find `authProvidersVault provider "<name>" lists no origins`. For each provider it names that a tool passes to `this.fetch(url, { credentials: { provider } })`, set `origins` to the origins of those URLs (`https://api.example.com`, or `https://*.example.com` for every subdomain). A provider read only through `get()` or `headers()` needs nothing. Without `origins`, the request fails with `CREDENTIAL_ORIGIN_NOT_ALLOWED`.
2. **Egress** ([BC2-028](BREAKING_CHANGES.v2.md#bc2-028-thisfetch-refuses-private-loopback-and-metadata-addresses-by-default)): a provider whose origin is on localhost or a private network also needs `fetch.egress` to allow it (see Production defaults, step 3).

`global` providers in `authProvidersVault` (BC2-071):

- What to check: each provider with `scope: 'global'`. Does its `factory` or `refresh` read `userSub`, `userEmail`,
  `userName`, `userKey` or `sessionId`? Does a tool call `this.authProviders.refresh(name)` or
  `get(name, { forceRefresh: true })` on it?
- What to change: a factory that needs the caller is not global: set `scope: 'user'` (or `'session'`). A real server
  credential reads its secret from the environment or a secret manager. A global provider that tools refresh, for
  example after a 401, sets `refreshableByCaller: true`. A factory that reads `ctx.sessionId` as a string handles
  `undefined`.
- How to verify: call a tool that refreshes a global provider without `refreshableByCaller`. It throws
  `CredentialChangeRefusedError` (`CREDENTIAL_CHANGE_REFUSED`), and the next `get()` returns the same credential.

Credential values in tool results and logs (BC2-072):

- What to check: tools that return, throw or log what `this.authProviders.get()`, `getMany()`, `headers()` or
  `refresh()` gave them, and code that serializes a resolved credential, such as a cache key built from
  `JSON.stringify(resolved.credential)`. Every value in a `custom` credential's `data` counts as secret, so a tool that
  answers a plain value kept there (a region, an account name) answers it from configuration instead.
- What to change: send credentials with `this.fetch(url, { credentials: { provider } })` or `headers()`, and keep their
  values out of results and error messages. A cache key hashes a spread copy (`{ ...resolved.credential }`) or the
  member it needs. A server whose tools must answer with a credential sets
  `authProvidersVault: { redactToolResults: false }`.
- How to verify: call a tool that returns a credential it read. The answer shows `[REDACTED]` in its place, and the
  server logs one warning that names the tool and the provider. A tool that answers no credential logs nothing.

Credential factory, refresh and source errors (BC2-073):

- What to check: tools that catch what `this.authProviders.get()`, `headers()`, `this.fetch()` with `credentials`,
  `revoke()` or `revokeAll()` throw and read the factory's or the source's own error (its class, message or a
  property), and tests that pin that message in a tool's answer.
- What to change: catch `CredentialProviderFailedError` (code `CREDENTIAL_PROVIDER_FAILED`) and read its `provider`,
  `stage` and `failure` (`{ name, code, status }`); handle anything that needs the upstream detail inside the factory.
  To read the original messages while debugging, set `FRONTMCP_LOG_LEVEL=debug`; keep production at `info`.
- How to verify: make a factory throw with a placeholder key in its message. The tool's answer is
  `The credential of auth provider "<name>" could not be loaded (error ID: err_...)`, the warning in the server log has
  the same error ID and no message, and only a debug-level run logs the message, with the key as `[REDACTED]`.

How `revokeAll()` and `deleteUser()` find credentials (BC2-074):

- What to check: whether you removed providers from `authProvidersVault.providers` while 1.x still kept credentials
  for them in a shared store, and scripts that list `authproviders:*` keys and read each one.
- What to change (the one-time migration): for removed providers, set `authProvidersVault: { legacyKeyScan: true }`
  for as long as 1.x credentials can live (your longest `storedTtl`, else `defaultCacheTtl`, one hour by default),
  then remove it. Credentials of registered providers need nothing: they are found by name, and indexed when read. A
  script skips keys that end in `#index`: on Redis they are sets.
- How to verify: call `revokeAll()` for a test user. On Redis, `MONITOR` shows `SMEMBERS ...#index` and no `SCAN`.
  `authproviders:user:<hash>#index` lists the user's providers while they keep credentials, and is gone after.
- Optional: give providers whose tokens can be revoked an `onRevoke` that calls the provider's revocation endpoint
  (RFC 7009). It runs before the copies are deleted; with `strictRevoke: true` a failure keeps them and throws.
- Optional: with `authProvidersVault.source` and providers with `connections: true`, give the source
  `listConnections(request)`, answering the connection ids it keeps for the caller. `revokeAll()` and `deleteUser()`
  then revoke upstream the connections only the source keeps too; without it, only those the vault lists are. A
  source that cannot delete what it keeps (no `delete()` for `revoke()` and `revokeAll()`, no `deleteUser()` for
  `deleteUser()`) makes the call throw `CredentialChangeRefusedError` while it keeps a live credential, or one
  `onRevoke` would revoke.

Several accounts per provider, and provider names (BC2-075):

- What to check: provider names in `authProvidersVault.providers` that hold `:`, and the tools that list them in
  `authProviders`.
- What to change: rename such a provider (`crm:eu` to `crm-eu`) everywhere it is named; its users connect it again.
  Where the names stood for several accounts of one service, use one provider with `connections: true` and name the
  account: `this.authProviders.get('crm', { connection: 'eu' })`, `authProviders: [{ name: 'crm', connection: 'eu' }]`.
  Credentials already kept need nothing: a call without `connection` reads the default connection, under the same key.
- How to verify: the server starts; a name with `:` stops it with `a provider name cannot hold ":"`. Connect two
  connections of one provider, revoke one with `revoke('crm', { connection: 'eu' })`, and the other still answers.

The vault's own secret (BC2-025):

- What to check: whether `authProvidersVault` keeps credentials in a shared store: an `authProvidersVault.storage`
  other than `'memory'`, or a Redis or SQLite `auth.tokenStorage` without `useSharedStorage: false`. If so, is
  `VAULT_SECRET` (or `authProvidersVault.keys`) set on every instance? A 1.x server without it logs
  `encrypts the credentials in ... with a key derived from JWT_SECRET` at startup.
- What to change: set `VAULT_SECRET` to the value `JWT_SECRET` has, on every instance. This works in 1.x too, and
  the credentials stored so far read as before. To move to a new secret later, set `VAULT_SECRET` to the new one and
  `VAULT_SECRET_PREVIOUS` to the old one. A vault on a store of its own process needs nothing.
- How to verify: start the server with `NODE_ENV=production`. Without `VAULT_SECRET` it does not start, and the error
  is `VAULT_SECRET_REQUIRED` and names `VAULT_SECRET`. With it, a credential acquired before a restart is served after
  it. In development the server starts with a warning that names `VAULT_SECRET`, and credentials do not survive a
  restart.

`AuthProvidersAccessor` (BC2-009):

- What to check: objects you type as `AuthProvidersAccessor`, such as a test double or an accessor registered under
  `AUTH_PROVIDERS_ACCESSOR`.
- What to change: give them `set()`, `rotate()`, `revoke()` and `revokeAll()`. `AuthProvidersLifecycleAccessor` is
  now a deprecated alias of `AuthProvidersAccessor`: replace it with `AuthProvidersAccessor`.
- How to verify: the project compiles.

<!-- TODO: what to check, what to change, how to verify -->

### Rate limits

`throttle`, its storage, and how a limit is answered.

- [BC2-016](BREAKING_CHANGES.v2.md#bc2-016-a-throttlestorage-with-keys-it-does-not-read-stops-startup): A throttle.storage with keys it does not read stops startup
- [BC2-027](BREAKING_CHANGES.v2.md#bc2-027-a-production-server-has-a-server-wide-rate-limit-by-default): A production server has a server-wide rate limit by default
- [BC2-032](BREAKING_CHANGES.v2.md#bc2-032--32029-is-removed-and-a-session-not-found-answers--32600): -32029 is removed, and a session not found answers -32600

- **BC2-016:** a `throttle.storage` with keys it does not read stops startup with `GUARD_STORAGE_UNKNOWN_KEYS`.
  Check: your 1.15 server logs `throttle.storage has keys it does not read`. Change: write it as
  `{ type: 'redis', redis: { config: { host } } }` (or `redis: { url }`). Verify: the server starts on 2.0.

<!-- TODO: what to check, what to change, how to verify -->

### Errors

One code and shape per error class, on every path.

- [BC2-029](BREAKING_CHANGES.v2.md#bc2-029-one-error-contract-the-error-class-decides-the-answer): One error contract: the error class decides the answer
- [BC2-030](BREAKING_CHANGES.v2.md#bc2-030-an-unknown-tool-is-answered-with--32602): An unknown tool is answered with -32602
- [BC2-031](BREAKING_CHANGES.v2.md#bc2-031-credentials-and-authorization-the-user-must-give-use-url-elicitation-or-an-iserror-result): Credentials and authorization the user must give use URL elicitation or an isError result
- [BC2-032](BREAKING_CHANGES.v2.md#bc2-032--32029-is-removed-and-a-session-not-found-answers--32600): -32029 is removed, and a session not found answers -32600
- [BC2-033](BREAKING_CHANGES.v2.md#bc2-033-thiscalltool-rejects-with-calledtoolerror): this.callTool() rejects with CalledToolError
- [BC2-034](BREAKING_CHANGES.v2.md#bc2-034-http-refusals-on-the-mcp-endpoint-are-json-rpc-errors): HTTP refusals on the MCP endpoint are JSON-RPC errors
- [BC2-035](BREAKING_CHANGES.v2.md#bc2-035-job-and-workflow-errors-have-their-own-classes): Job and workflow errors have their own classes
- [BC2-036](BREAKING_CHANGES.v2.md#bc2-036-openapi-adapter-errors-carry-_metacode): OpenAPI adapter errors carry `_meta.code`
- [BC2-037](BREAKING_CHANGES.v2.md#bc2-037-taskconcurrencylimiterrors-code-is-task_concurrency_limit): TaskConcurrencyLimitError's code is TASK_CONCURRENCY_LIMIT
- [BC2-054](BREAKING_CHANGES.v2.md#bc2-054-error-classes-nothing-throws-are-removed): Error classes nothing throws are removed

<!-- TODO: what to check, what to change, how to verify -->

### Tools, hooks and flows

What a hook's answer means, flow names, entries that clash, and calls between tools.

- [BC2-011](BREAKING_CHANGES.v2.md#bc2-011-a-hooks-answer-to-a-tool-call-is-the-tools-output): A hook's answer to a tool call is the tool's output
- [BC2-012](BREAKING_CHANGES.v2.md#bc2-012-a-flow-name-another-class-registered-is-refused): A flow name another class registered is refused
- [BC2-014](BREAKING_CHANGES.v2.md#bc2-014-an-availablewhen-value-frontmcp-never-reports-fails-startup): An availableWhen value FrontMCP never reports fails startup
- [BC2-015](BREAKING_CHANGES.v2.md#bc2-015-two-available-entries-of-one-app-under-one-name-fail-startup): Two available entries of one app under one name fail startup
- [BC2-030](BREAKING_CHANGES.v2.md#bc2-030-an-unknown-tool-is-answered-with--32602): An unknown tool is answered with -32602
- [BC2-033](BREAKING_CHANGES.v2.md#bc2-033-thiscalltool-rejects-with-calledtoolerror): this.callTool() rejects with CalledToolError
- [BC2-042](BREAKING_CHANGES.v2.md#bc2-042-an-apps-plugin-hooks-see-only-that-apps-entries): An app's plugin hooks see only that app's entries
- [BC2-057](BREAKING_CHANGES.v2.md#bc2-057-entry-schemas-take-any-standard-schema-or-json-schema-and-parseinput-is-async): Entry schemas take any Standard Schema or JSON Schema, and parseInput() is async
- [BC2-140](BREAKING_CHANGES.v2.md#bc2-140-a-prompts-arguments-take-a-schema-and-parsearguments-is-async): A prompt's arguments take a schema, and parseArguments() is async
- [BC2-141](BREAKING_CHANGES.v2.md#bc2-141-resource-templates-take-paramsschema-and-resourceentry-has-parseparams): Resource templates take paramsSchema, and ResourceEntry has parseParams()
- [BC2-142](BREAKING_CHANGES.v2.md#bc2-142-thiselicit-takes-any-schema-and-a-form-is-a-flat-object): this.elicit() takes any schema, and a form is a flat object
- [BC2-150](BREAKING_CHANGES.v2.md#bc2-150-toolcontext-has-a-files-member): ToolContext has a files member

Tools, jobs and agents declared with Zod need no change. Code that calls `parseInput()` on a tool, job or agent awaits it.
Prompts declared with `arguments` need no change; code that calls a prompt's `parseArguments()` awaits it. A class that
extends `ResourceEntry` itself implements `parseParams()`. A form passed to
`this.elicit()` with a nested object field is split into flat fields. Code that reads
`tool.inputSchema` as a Zod raw shape checks what it is first, or reads `tool.getInputJsonSchema()`.

**The `files` member of `ToolContext` (BC2-150).**

- Check: search your tool classes for a member named `files` (`private files =`, `get files()`, `files(`).
- Change: rename it, for example to `fileStore`. `this.files` is now the MCP files extension's view of the call: the
  checked bytes of `fileInput()` arguments and the files a result offers (see `create-tool` → `references/files.md`;
  the extension is off until you set `files` in `@FrontMcp`).
- Verify: the project compiles.

**App plugin hooks (BC2-042).**

- Check: find the list hooks (`ListToolsHook`, `ListResourcesHook`, `ListResourceTemplatesHook`, `ListPromptsHook`,
  `skills:filter`) of plugins installed on an `@App`. Ask whether each needs other apps' entries: a dedupe, a reorder, a
  catalog built from the whole list, a filter meant for every app.
- Change: give those hooks `appliesTo: 'all-apps'`, or install the plugin on the server. Drop code that filtered the
  list down to the plugin's own entries by hand. Rename one of two different plugin tools that share a name.
- Verify: `tools/list` keeps the other apps' entries in their places, and the server starts (two plugin tools under
  one name stop it with `EntryValidationError`).

**The flipped `future` flags (BC2-011 to BC2-015).**

- **BC2-011:** a hook's `ctx.respond(value)` on `tools:call-tool`, before the tool has an output, is the tool's
  output: checked against `outputSchema` and sent as `content` and `structuredContent`. Check: your 1.15 server
  logs `A hook answered tool "..." with ctx.respond()`. Change: answer with the tool's output, or with a complete
  result that has `content`. Verify: the client gets `structuredContent`.
- **BC2-012:** `scope.registryFlows()` refuses a class under a flow name another class registered with
  `FlowNameConflictError`. Change: give your flow a name of its own, or hook the stages of the built-in one.
- **BC2-014 and BC2-015:** an `availableWhen` value FrontMCP never reports (`runtime: ['nodejs']`), or two available
  tools or prompts of one app under one name, fail startup with `EntryValidationError`. Check: your 1.15 server's
  startup warnings name them. Change: use the values the environment reference lists, and rename one entry or make
  their `availableWhen` exclusive. Verify: the server starts on 2.0.
- With all of them: run your tests on 1.15 with `future: { finalizeHookAnswers: true, uniqueFlowNames: true,
finalizeAfterStream: true, strictAvailableWhen: true, uniqueEntryNames: true, strictThrottleStorage: true,
reservedClaims: true }`, then delete the flags before you move to 2.0.

### In-process clients and LLM adapters

`create()`, `createDirect()`, `connect()` and the adapters.

- [BC2-038](BREAKING_CHANGES.v2.md#bc2-038-create-createdirect-and-connect-see-the-http-authinfo): create(), createDirect() and connect() see the HTTP authInfo
- [BC2-039](BREAKING_CHANGES.v2.md#bc2-039-directmcpservercalltool-answers-as-connect-and-mcp-clients-get-it): DirectMcpServer.callTool() answers as connect() and MCP clients get it
- [BC2-040](BREAKING_CHANGES.v2.md#bc2-040-the-llm-adapters-return-tool-results-in-one-shape): The LLM adapters return tool results in one shape

An in-process client now sees what an HTTP client of the same server sees.

- **Check:** direct calls and `connect()` clients that pass no caller. They now run as an anonymous caller, not as the
  signed-in user `direct`. Tools with `authorities`, `user`-scoped `authProviders` or checks on `this.auth.user.sub`
  see the difference.
- **Change:** name the caller where a tool needs one: `authContext: { user: { sub: 'service' } }` on a direct call, or
  `session: { user: { sub: 'service' } }` on `connect()`.
- **Check:** every `try`/`catch` around `server.callTool()` on a `create()` or `createDirect()` server. A tool error no
  longer throws: read `result.isError` and `result._meta.code`. An unknown tool still rejects with `-32602`.
- **Check:** code that reads the result of an OpenAI or LangChain client's `callTool()`. It is always a string now:
  `JSON.parse()` it to read fields. A Vercel AI client's result is one JSON value: the tool's `structuredContent`, or
  its text parsed when it is JSON.
- **Check:** code that finds a tool by its server name in a formatted tool list. Names with `.` or `:` reach the model
  as `modelToolNames()` maps them (`status-tools__get_status`); `callTool()` takes either name.
- **Verify:** run your in-process tests. A test that expected a rejection from a failing tool now gets a result with
  `isError: true`.

### Apps, providers and names

Provider scope, ESM app namespaces, the namespace separator, duplicate names.

- [BC2-041](BREAKING_CHANGES.v2.md#bc2-041-server-providers-are-one-instance-per-server): Server providers are one instance per server
- [BC2-044](BREAKING_CHANGES.v2.md#bc2-044-an-esm-apps-default-namespace-is-its-unscoped-package-name): An ESM app's default namespace is its unscoped package name
- [BC2-045](BREAKING_CHANGES.v2.md#bc2-045-namespaced-names-use--instead-of-): Namespaced names use . instead of :
- [BC2-015](BREAKING_CHANGES.v2.md#bc2-015-two-available-entries-of-one-app-under-one-name-fail-startup): Two available entries of one app under one name fail startup

**Server providers (BC2-041).** Only a server with more than one endpoint (a `standalone` app, or `splitByApp`) sees a
difference in what is built, but every server is checked at startup.

- Check: list the providers in `@FrontMcp({ providers })`. For each, ask whether it keeps state that must differ per
  endpoint (a cache keyed only by path, a client per app). Look for constructor parameters or `inject` lists naming
  `ScopeEntry`, `FrontMcpContextStorage`, `OffloadService` or `EventPublisher`.
- Change: mark those `perEndpoint: true` (`@Provider({ name, perEndpoint: true })`, or `perEndpoint: true` on the
  provider object), or move them to the app's own `providers`. Remove `perEndpoint` from any `@App({ providers })`.
- Verify: the server starts (a shared provider that injects an endpoint token stops it with
  `ServerProviderScopeTokenError`, naming the provider and the token), and each `onBootstrap()`, `onReady()` and
  `onShutdown()` of a shared provider logs once.

**ESM app namespaces (BC2-044).**

- Check: every `App.esm()` without a `namespace` or `name`. Its tools, resources and prompts move from the
  `@acme/status-tools` prefix to `status-tools`, and its app id from `acme-status-tools` to `status-tools`.
- Change: `frontmcp upgrade` adds `namespace: '<full package name>'` to each of those calls, which keeps the 1.x
  prefix and id. Look at the calls it lists: a specifier or options built at runtime, and standalone apps, whose path
  follows the id. Or choose a short `namespace` yourself and update the clients that stored the old names
  (approvals, allow-lists, `this.callTool()`, authorities and `availableWhen` rules).
- Verify: the server starts (two apps with one default id stop it with `DuplicateAppIdError`, naming `namespace`),
  and `tools/list` shows the names your clients expect.

**The namespace separator (BC2-045).**

- Check: every stored name with `:` between a namespace or an app id and a name: `this.callTool('billing:refund')`,
  client allow-lists and saved approvals, authorities rules, `publicAccess`, cache `toolPatterns` and invalidation
  targets, tests that assert `tools/list`. `frontmcp upgrade` changes none of them: `:` appears in too many other
  strings (scopes, flow names, URIs) to rewrite safely.
- Change: write them with `.` (`billing.refund`, `status.get_status`). Shorten a namespace that makes a tool name
  longer than 128 characters. Stored approvals and tool-scoped remembered values need nothing: the approval and
  remember plugins read the ones stored under a 1.x name (`billing:refund`) when the 2.0 name has none, until 3.0.
- Verify: the server starts (`TOOL_NAME_TOO_LONG` names a tool that is too long, `TOOL_NAME_COLLISION` a tool named
  like another app's `app.name`, or a shared name that becomes too long), `tools/list` shows dotted names,
  and each client you support lists and calls them. An OpenAI or Claude model sees them with `_` through FrontMCP's
  LLM formats and agent adapters, which map the calls back.

### Skills

The MCP Skills extension (SEP-2640) only.

- [BC2-008](BREAKING_CHANGES.v2.md#bc2-008-skills-serve-only-the-mcp-skills-extension-sep-2640): Skills serve only the MCP Skills extension (SEP-2640)

**Check.** On the latest 1.15.x, the one-time notices for `skill://index.json`, `notifications/skills/list_changed`, the legacy `skills/list` params and the alias URIs name each client that still uses the draft surface. The warning logged when a skill's name breaks the Agent Skills rules names each skill 2.0 refuses. Search clients and tests for `skill://index.json`, `-32002`/`-32003` on `skill://` reads, and `skills/list` fields `id`, `name`, `total` and `hasMore`.

**Change.**

- List skills with `skills/list`, following `nextCursor`, and read each entry's `frontmatter`, not `id`, `name` or `description`.
- Fetch one skill with `skills/get` or read the `SKILL.md` at its entry's `uri`; read its other files at the URIs its `resources` list, or with `resources/directory/read`.
- Watch `notifications/resources/list_changed` for skill changes.
- Treat `-32602` on a `skill://` read as "unknown or not yours to read".
- Name every skill (`@Skill`, `skillDir()`, runtime, Skilled OpenAPI bundle, external provider) in lowercase kebab-case, at most 64 characters, with a description of 1 to 1024 characters.
- Scripts that parse a generated CLI's `skills list --output json` read `skills[]` entries with `uri`, `frontmatter` and `resources`.

**Verify.** `skills/list` lists every skill you expect, a `skill://` read of a hidden or unknown skill answers `-32602`, and a `skillDir()` skill's `SKILL.md` is served exactly as it is on disk.

### UI

Widget serving modes and renderer peers.

- [BC2-043](BREAKING_CHANGES.v2.md#bc2-043-servingmode-hybrid-is-removed): servingMode 'hybrid' is removed
- [BC2-159](BREAKING_CHANGES.v2.md#bc2-159-the-flow-renderer-needs-xyflowreact-13): The flow renderer needs @xyflow/react 13
- [BC2-160](BREAKING_CHANGES.v2.md#bc2-160-the-pdf-renderer-takes-react-pdf-11-on-react-19): The PDF renderer takes react-pdf 11 on React 19

**What to check.** Search your code and configs for `servingMode: 'hybrid'` (or `"hybrid"`): on a tool's `ui`, and in `@FrontMcp({ ui })` or `@App({ ui })`. Then search your tests and clients for `ui/component`, and for `hasToolUI()` assertions that expect `false`.

**What to change.** Set `servingMode: 'static'`: `frontmcp upgrade` rewrites `'hybrid'` to `'static'` in TypeScript and JavaScript files. It is what `'hybrid'` already did for the clients it served, and 2.0 serves it to every UI-capable client, Claude included, instead of none. Drop any code that reads `_meta['ui/component']`: 2.0 no longer sends it, nor `ui/type` and `ui/mimeType` with it. In tests, `hasToolUI()` is now `true` for a widget served from its `ui://` resource; where a test meant "no page in the result", assert `expect(result).toNotHaveMetaKey('ui/html')`.

**How to verify.** TypeScript compiles with no `'hybrid'` left. The server starts without the warning that names BC2-043. A `tools/call` of the tool, from any UI-capable client, has no `ui/component` key, and `tools/list` gives the tool `_meta.ui.resourceUri`, which `resources/read` serves.

**React Flow (BC2-159).** Move an installed `@xyflow/react` to 13 (`npm i @xyflow/react@^13`), and any dashboard
`cdn.xyflow` or `cdn.xyflowCss` override that pins 12. A flow renders as in 1.x.

**react-pdf (BC2-160).** Nothing to change: an installed `react-pdf` 9, 10 or 11 works. Without one, the PDF renderer
loads `react-pdf` 11 from esm.sh under React 19 and 9 under React 18. Move to `react-pdf` 11 only with React 19.

### Plugins

Cache, config, CodeCall and the dashboard.

- [BC2-046](BREAKING_CHANGES.v2.md#bc2-046-concurrent-identical-cache-misses-run-once): Concurrent identical cache misses run once
- [BC2-047](BREAKING_CHANGES.v2.md#bc2-047-the-cache-key-holds-the-tenant-and-granted-permissions): The cache key holds the tenant and granted permissions
- [BC2-022](BREAKING_CHANGES.v2.md#bc2-022-one-port-precedence-with-the-process-environment-first): One port precedence, with the process environment first
- [BC2-056](BREAKING_CHANGES.v2.md#bc2-056-codecalls-and-the-dashboards-tools-are-named-with-): CodeCall's and the dashboard's tools are named with .
- [BC2-120](BREAKING_CHANGES.v2.md#bc2-120-a-cancelled-codecall-run-answers-run_cancelled): A cancelled CodeCall run answers RUN_CANCELLED
- [BC2-151](BREAKING_CHANGES.v2.md#bc2-151-a-sessions-remember-memory-ends-with-the-session-and-an-ended-anonymous-session-stays-ended): A session's Remember memory ends with the session, and an ended anonymous session stays ended
- [BC2-154](BREAKING_CHANGES.v2.md#bc2-154-the-remember-tools-write-global-memory-only-when-toolsglobalwrite-allows-it): The Remember tools write global memory only when tools.global.write allows it
- [BC2-165](BREAKING_CHANGES.v2.md#bc2-165-managed-edge-mode-loads-frontmcpplugin-skilled-openapi-through-managedloadplugin): Managed edge mode loads @frontmcp/plugin-skilled-openapi through managed.loadPlugin

- **BC2-165:** a managed `@frontmcp/edge` Worker installs `@frontmcp/plugin-skilled-openapi` itself
  (`npm i @frontmcp/plugin-skilled-openapi`) and passes `loadPlugin: () => import('@frontmcp/plugin-skilled-openapi')`
  in `managed`; `createEdgeMcp()` throws without it. A Worker without `managed` changes nothing and no longer bundles
  the plugin.
- **BC2-022:** ConfigPlugin applies a `.env` `PORT` (ahead of `http.port`) and serves the environment's value over
  `.env` by default; remove `applyPort`.

**CodeCall's and the dashboard's tool names (BC2-056).**

- Check: every place that names a CodeCall or dashboard tool with `:`: tests and clients that call `codecall:execute`,
  `codecall:search`, `codecall:resume` and the rest, or `dashboard:graph`; allow-lists, approval and budget rules
  (`codecall:keep`, `codecall:recall` included); system prompts, skill instructions and docs that tell a model which
  tool to call.
- Change: run `frontmcp upgrade`. It rewrites each TypeScript or JavaScript string that is exactly one of these names
  (`'codecall:execute'` becomes `'codecall.execute'`) and lists the strings and templates that hold one among other
  text, such as a prompt, for you to change. Change Markdown, JSON and YAML by hand. Provider names (`codecall:config`)
  and audit events (`codecall:execution:start`) keep their `:`.
- Verify: `tools/list` shows `codecall.search`, `codecall.describe`, `codecall.execute` and the other CodeCall tools,
  each call your tests make succeeds, and the dashboard page loads its graph (it calls `dashboard.graph`).
- Runs paused before the upgrade: one whose journal names a tool by a 1.x `owner:name` is not resumed
  (`codecall.resume` answers `denied`); run its script again with the 2.0 names.

**A cancelled CodeCall run (BC2-120).**

- Check: clients and tests that read `RUN_NOT_PAUSED` after `codecall.cancel`.
- Change: read `RUN_CANCELLED` (410) there. `RUN_NOT_PAUSED` now means only that the run is being resumed, went on, or
  ended. On protocol 2025-11-25 the same `codecall.execute` after a cancel is a new run.
- Verify: cancel a paused run, then call `codecall.resume` with its `runId`: the answer's `_meta.code` is
  `RUN_CANCELLED`.

**Remember: session memory ends with the session (BC2-151).**

- Check: tools that store in `session` scope (the default) and read it back after the client ended the session, and
  clients that send `initialize` again with the id of an anonymous session they ended. Providers of your own with a
  method called `onSessionEnd`.
- Change: store what must outlive a session in `user` scope. Have the client take the session id the `initialize`
  answer gives. Rename an `onSessionEnd` method that is not meant to run when a session ends.
- Verify: store a value, send `DELETE` for the session (204), then `initialize` with the same id: an anonymous session
  gets a new id, and the value is gone.

**Remember: who writes global memory through the tools (BC2-154).**

- Check: each `RememberPlugin.init()` with `tools.enabled`, and whether your callers store or forget memory with
  `scope: 'global'` through `remember_this` or `forget`.
- Change: nothing if they don't. Otherwise set `tools: { global: { write: 'authenticated' } }` for signed-in callers,
  or `'any'` for every caller as in 1.x, or store shared values from a tool of your own with `this.remember`.
- Verify: `remember_this` with `scope: 'global'` from an anonymous caller answers `REMEMBER_SCOPE_NOT_ALLOWED`, and
  `recall` with `scope: 'global'` still answers.

**Remember: values stored before 2.0 (#1846).** 2.0 keeps an owner index beside each Remember value, and `quota`,
the retention sweep and erasure work from it. Values a 1.x server stored have no index entry: quotas do not count them
and the retention sweep never removes them.

- Check: whether you set `quota` or `retention` on `RememberPlugin.init()` over a store that already holds values.
  Without either, there is nothing to index.
- Change: add `reindex: true`. The `remember-reindex` duty (one process per machine) writes the missing index entries,
  reads when each value was stored from the value itself, and records in the store that it ran. It never replaces an
  entry a 2.0 write set, so it is safe while the server serves, safe to run twice, and a stopped run continues on the
  next start. Later runs read one key; leave the option on, or remove it once the log says the reindex is done. To run
  it yourself, call `this.get(RememberReindexToken).reindex()`. Adding a scope to `retention` later runs it again for
  that scope.
- Limit: it runs on the `memory`, `redis` and `upstash` types, on `type: 'storage'` over memory, Redis, Upstash, SQLite,
  Cloudflare D1 or Durable Objects, and on custom stores with `setIfAbsent`. On another storage (Cloudflare KV, the
  filesystem, browser stores) it writes nothing and logs a warning: that storage has no atomic insert, so the reindex
  could replace an entry a write just set.
- Limit: a value a signed-in user stored in a session is indexed under that session, as its key names no user. Erase
  it with `eraseOwner({ sessionId })`, or let retention remove it. When that user writes the key again, the session's
  entry is removed, so retention counts the new value from its own write.
- Limit: a value it cannot decrypt or parse gets no index entry.
- Verify: the log shows `Remember reindex: wrote <n> index entries`, and a caller at its `quota.maxEntries` with
  values from 1.x gets `REMEMBER_QUOTA_EXCEEDED`.

<!-- TODO: what to check, what to change, how to verify -->

**Cache: concurrent misses (BC2-046).**

- **Check.** Find each `CachePlugin.init(...)` without `singleFlight`, and the cached tools whose concurrent identical calls must each run (a counter, a call with a side effect).
- **Change.** Nothing for most servers. Set `singleFlight: false` to keep every miss running, or `singleFlight: { waitMs }` to wait less than 10 seconds.
- **Verify.** Send three identical calls at once to a slow cached tool: it runs once, and each call gets its result.

**Cache: the key (BC2-047).**

- **Check.** Find each `CachePlugin.init(...)` and cached tool without `partition`, and any `keyBy: keyByGrants` you added on 1.15 (now redundant).
- **Change.** Nothing for most servers: entries are missed once after the upgrade. Set `partition: 'caller'` to keep the 1.x key, and drop `keyBy: keyByGrants`.
- **Verify.** Call a cached tool as one user with two sets of scopes: each gets its own result, and a repeat call with the same scopes is a hit.

### Observability and health

Trace export and the health routes.

- [BC2-048](BREAKING_CHANGES.v2.md#bc2-048-otel_exporter_otlp_endpoint-alone-exports-traces): OTEL_EXPORTER_OTLP_ENDPOINT alone exports traces
- [BC2-021](BREAKING_CHANGES.v2.md#bc2-021-healthenabled-false-keeps-get-health): health.enabled: false keeps GET /health

- **BC2-048:** with tracing on, no TracerProvider registered and `OTEL_EXPORTER_OTLP_ENDPOINT` (or
  `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) set, the server exports its spans there over OTLP/HTTP. Check: is the
  variable set for this process? Change: install `@opentelemetry/exporter-trace-otlp-http` and
  `@opentelemetry/sdk-trace-base`, or set `observability.tracing.exportFromEnv: false`. Verify: startup logs
  `observability: exporting traces over OTLP to <endpoint>`.
- **BC2-021:** with `health.enabled: false`, `GET /health` answers 200; `health.keepLegacyRoute: false` keeps the 404.
  Verify: `curl -i <server>/health`.

### Agents and workflows

The Anthropic adapter, step scheduling and run errors.

- [BC2-049](BREAKING_CHANGES.v2.md#bc2-049-the-anthropic-adapter-keeps-a-thinking-models-thinking-blocks): The Anthropic adapter keeps a thinking model's thinking blocks
- [BC2-050](BREAKING_CHANGES.v2.md#bc2-050-ready-workflow-steps-start-without-waiting-for-their-batch): Ready workflow steps start without waiting for their batch
- [BC2-035](BREAKING_CHANGES.v2.md#bc2-035-job-and-workflow-errors-have-their-own-classes): Job and workflow errors have their own classes

- **BC2-049:** the Anthropic adapter keeps a thinking model's `thinking` blocks and resends a request refused because of
  `temperature` without it. Set `keepThinking: false` to keep the 1.x behaviour.
- **BC2-050:** a workflow step starts as soon as its dependencies are done. Check that a step that must wait for
  another names it in `dependsOn`. Set `startStepsWhenReady: false` to keep the 1.x batches.

<!-- TODO: what to check, what to change, how to verify -->

### CLI

`frontmcp dev`, `frontmcp install`, `frontmcp build` and the CLI config.

- [BC2-022](BREAKING_CHANGES.v2.md#bc2-022-one-port-precedence-with-the-process-environment-first): One port precedence, with the process environment first
- [BC2-166](BREAKING_CHANGES.v2.md#bc2-166-frontmcp-install-skips-unconfirmed-native-addons-without-a-terminal): frontmcp install skips unconfirmed native addons without a terminal
- [BC2-172](BREAKING_CHANGES.v2.md#bc2-172-a---target-vercel-build-fails-when-its-runtime-dependencies-do-not-install): A --target vercel build fails when its runtime dependencies do not install

- **BC2-022:** `frontmcp dev` passes `--port`, or the `PORT` it found, to the server as `PORT`, and
  `transport.http.port` as `FRONTMCP_HTTP_PORT`, which a hard-coded `http.port` wins over. A port `--auto-port` picked
  because the requested one was busy goes as `PORT`, and so does the port a `--tunnel` forwards to. A built node or distributed
  server reads a deployment's `server.http.port` as `FRONTMCP_HTTP_PORT` too. Remove `transport.http.preferEnvPort`.
- **BC2-162:** `frontmcp create` and `frontmcp create --nx` put the `frontmcp` CLI in `devDependencies`, so a production
  install leaves out the CLI and its build toolchain. Nothing to change in an existing project; to trim it the same
  way, run `npm i -D frontmcp`, unless a production process of your own runs the `frontmcp` command.
- **BC2-164:** `frontmcp create` no longer adds `@frontmcp/adapters`, which the project it writes never imports. Run
  `npm i @frontmcp/adapters` before you add an adapter such as `OpenapiAdapter`.
- **BC2-166:** without a terminal, `frontmcp install` skips the app's native addons other than `better-sqlite3`
  unless `--yes` is passed, and prints the `npm install -- …` command that adds them. CI that installs an app with
  such addons, and needs them, passes `--yes`. Remove `--confirm-addons`: it has no effect and prints a notice.
- **BC2-172:** `frontmcp build --target vercel` fails when npm cannot install a runtime dependency the project
  declares (`esbuild`, `@swc/core`, `openai`, `@anthropic-ai/sdk`), instead of deploying the function without it. Build
  on 1.15.5 first: a `Could not install` warning there names what to fix (the version, the registry access, or a
  dependency the server does not use).

### Servers in the browser

Keys a server running in a page keeps in browser storage.

- [BC2-076](BREAKING_CHANGES.v2.md#bc2-076-browser-key-records-in-indexeddb-are-encrypted-at-rest): Browser key records in IndexedDB are encrypted at rest

Key records in IndexedDB (BC2-076):

- What to check: pages that call `createKeyPersistence()` with `type: 'auto'` or `'indexeddb'`, pages served over
  plain `http://` (other than localhost, where WebCrypto is missing), code that reads `frontmcp:keys:*` from the
  `frontmcp` IndexedDB database itself, and `KeyPersistence` objects built on `new IndexedDBStorageAdapter()`.
- What to change: nothing for a page over HTTPS: the first 2.0 load encrypts the 1.x records and deletes the clear
  ones. Over plain `http://`, pass `encryptionKey` (32 bytes kept outside browser storage) or serve over HTTPS. Read
  keys through `createKeyPersistence()`, not from IndexedDB. Give an `IndexedDBStorageAdapter` that holds keys an
  `encryptionKey`; `requireEncryptedStorage: true` refuses one without it.
- How to verify: load the page once, then in the browser's developer tools the `frontmcp` database's `kv` store holds
  only `frontmcp:keys-v2:*` entries with an empty `v` and an `_enc` field, and the page still reads its keys.

### Removed options and APIs

What no longer exists, and its replacement. The 1.15 `future` flags are gone too: an unknown key under `future` logs one warning naming its entry.

- [BC2-008](BREAKING_CHANGES.v2.md#bc2-008-skills-serve-only-the-mcp-skills-extension-sep-2640): Skills serve only the MCP Skills extension (SEP-2640)
- [BC2-043](BREAKING_CHANGES.v2.md#bc2-043-servingmode-hybrid-is-removed): servingMode 'hybrid' is removed
- [BC2-052](BREAKING_CHANGES.v2.md#bc2-052-vercel-kv-storage-is-removed): Vercel KV storage is removed
- [BC2-053](BREAKING_CHANGES.v2.md#bc2-053-the-pre-10-session-options-and-transportsessionmode-are-removed): The pre-1.0 session options and transport.sessionMode are removed
- [BC2-054](BREAKING_CHANGES.v2.md#bc2-054-error-classes-nothing-throws-are-removed): Error classes nothing throws are removed
- [BC2-055](BREAKING_CHANGES.v2.md#bc2-055-the-orchestrated-auth-option-aliases-are-removed): The Orchestrated auth option aliases are removed
- [BC2-157](BREAKING_CHANGES.v2.md#bc2-157-authreopenendedsessions-is-removed): auth.reopenEndedSessions is removed. `frontmcp upgrade` deletes it from `auth`; a JS or JSON config that still sets it does not start, with `auth.reopenEndedSessions is removed (BC2-157)`.
- [BC2-180](BREAKING_CHANGES.v2.md#bc2-180-providerscopesession-and-providerscoperequest-are-removed): ProviderScope.SESSION and ProviderScope.REQUEST are removed
- [BC2-181](BREAKING_CHANGES.v2.md#bc2-181-a-tools-hidefromdiscovery-is-removed): A tool's hideFromDiscovery is removed
- [BC2-182](BREAKING_CHANGES.v2.md#bc2-182-availablewhenplatform-and-runtimecontextplatform-are-removed): availableWhen.platform and RuntimeContext.platform are removed
- [BC2-183](BREAKING_CHANGES.v2.md#bc2-183-createredisclient-is-removed): createRedisClient() is removed
- [BC2-184](BREAKING_CHANGES.v2.md#bc2-184-codecalls-vmmaxsteps-and-the-error-fields-it-never-sets-are-removed): CodeCall's vm.maxSteps and the error fields it never sets are removed
- [BC2-185](BREAKING_CHANGES.v2.md#bc2-185-agentcontent-agentsearch-and-useapiclients-fetch-option-are-removed): AgentContent, AgentSearch and useApiClient's fetch option are removed
- [BC2-186](BREAKING_CHANGES.v2.md#bc2-186-the-jwks-orchestrator-key-and-the-113-authorization-record-fields-are-removed): The JWKS orchestrator key and the 1.13 authorization record fields are removed
- [BC2-187](BREAKING_CHANGES.v2.md#bc2-187-the-old-names-of-sendtosubscribedsessions-and-resettelemetrysnapshotfortesting-are-removed): The old names of sendToSubscribedSessions() and resetTelemetrySnapshotForTesting() are removed
- [BC2-188](BREAKING_CHANGES.v2.md#bc2-188-parseargs-the-nx-build-executors-adapter-and-mcpb-includenodemodules-are-removed): parseArgs(), the Nx build executor's adapter and mcpb includeNodeModules are removed
- [BC2-189](BREAKING_CHANGES.v2.md#bc2-189-openaimetafields-buildmanifestresultsize-and-typefetchresultcontent-are-removed): OpenAIMetaFields, BuildManifestResult.size and TypeFetchResult.content are removed

- The 1.15 `future` flags `reservedClaims`, `finalizeHookAnswers`, `uniqueFlowNames`, `finalizeAfterStream`,
  `strictAvailableWhen`, `uniqueEntryNames` and `strictThrottleStorage`: delete them. A JS or JSON config that still
  sets one logs `future.<flag> is no longer an option ...` with a link to its entry; a typo under `future` logs
  `future.<key> is not a FrontMCP option`.
- `reservePrincipalClaims()` from `@frontmcp/auth` takes the claims alone (`ReservePrincipalClaimsOptions` is gone), and
  `createGuardManager()` from `@frontmcp/guard` no longer takes `rejectUnknownStorageKeys`.

- `transport.http.preferEnvPort` (frontmcp.config) and ConfigPlugin's `applyPort`: removed by BC2-022, ignored with a
  notice.

**Vercel KV storage (BC2-052).** Vercel moved every KV store to Upstash Redis, and FrontMCP 2.0 removes its Vercel KV
storage. A config that still names it stops the server at startup with a message naming BC2-052. Use Upstash, over the
same REST API: replace `'vercel-kv'` with `'upstash'`, a `vercelKv` block with `upstash`, and install
`@upstash/redis`. Upstash reads `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`; a store Vercel migrated keeps
its URL and token in `KV_REST_API_URL` and `KV_REST_API_TOKEN`, so pass those as `url` and `token`, or set the same
values under the Upstash names. `frontmcp upgrade` makes these edits where the config is a literal. A production server that
left its store to auto-detection with only `KV_REST_API_URL` and `KV_REST_API_TOKEN` set no longer starts. Install
`@upstash/redis` and set `type: 'upstash'` with the same values copied to `UPSTASH_REDIS_REST_URL` and
`UPSTASH_REDIS_REST_TOKEN` or passed as `upstash: { url, token }` (the Upstash store does not read the `KV_REST_API_*`
variables), or set `type: 'memory'` where process memory is what you want.

```typescript
// 1.x
@FrontMcp({ redis: { provider: 'vercel-kv' } })
RememberPlugin.init({ type: 'vercel-kv' })
await createStorage({ type: 'vercel-kv' })

// 2.0
@FrontMcp({ redis: { provider: 'upstash', url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] } })
RememberPlugin.init({ type: 'upstash' }) // UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN
await createStorage({
  type: 'upstash',
  upstash: { url: process.env['KV_REST_API_URL'], token: process.env['KV_REST_API_TOKEN'] },
})
```

To check: start the server once. The keys stay where they were (same `keyPrefix`), so sessions and cached entries are
read as before. A server that reaches Redis over TCP can use `redis: { url: process.env.REDIS_URL }` instead.

<!-- TODO: what to check, what to change, how to verify -->

- **BC2-053:** run `frontmcp upgrade`, or delete `session` and `transport.sessionMode` from `@FrontMcp({...})` by hand; nothing changes at runtime. Serve without sessions with `transport.protocol: 'stateless-api'`. Verify: the server starts; a leftover key fails validation naming BC2-053.
- **BC2-054:** search for `InvalidResourceUriError`, `SessionMissingError`, `JobRunNotCancellableError` and the six removed `Remote*Error` classes; drop the checks or use the class FrontMCP throws (`UnauthorizedError`, `InvalidInputError`, `ResourceNotFoundError`), and read a run's state where you checked `JOB_RUN_NOT_CANCELLABLE`. Verify: the project compiles.
- **BC2-055:** run `frontmcp upgrade`, or import `localAuthSchema`, `remoteAuthSchema`, `LocalAuthOptions`, `RemoteAuthOptions` and `LocalOrRemoteAuthOptions` instead of the `Orchestrated*` names. Verify: the project compiles.

- **BC2-180:** run `frontmcp upgrade`, or replace `ProviderScope.SESSION` and `ProviderScope.REQUEST` with `ProviderScope.CONTEXT`; nothing changes at runtime. Verify: the project compiles, and a JavaScript provider with `scope: 'session'` fails naming BC2-180.

  ```typescript
  // 1.x: deprecated aliases of CONTEXT
  @Provider({ name: 'cart', scope: ProviderScope.SESSION })

  // 2.0: one instance per request context, as before
  @Provider({ name: 'cart', scope: ProviderScope.CONTEXT })
  ```

- **BC2-181:** run `frontmcp upgrade`, or replace a tool's `hideFromDiscovery: true` with `visibility: 'hidden'` and delete `hideFromDiscovery: false`. Leave it on skills, jobs, workflows, agents and events, where it stays. Verify: the server starts, and `tools/list` leaves out the same tools as before.

  ```typescript
  // 1.x: deprecated alias of visibility: 'hidden'
  @Tool({ name: 'admin_reset', inputSchema: {}, hideFromDiscovery: true })

  // 2.0: not listed, still callable by name
  @Tool({ name: 'admin_reset', inputSchema: {}, visibility: 'hidden' })
  ```

- **BC2-182:** run `frontmcp upgrade`, or rename `platform` to `os` in `availableWhen`, and read `.os` instead of `.platform` off `getRuntimeContext()` and `this.runtimeContext`. Rename it by hand in a SKILL.md's `availableWhen` frontmatter, which the fix does not edit. Verify: the server starts, and `tools/list` lists the same tools as before.

  ```typescript
  // 1.x: deprecated alias of os
  @Tool({ name: 'notes', inputSchema: {}, availableWhen: { platform: ['darwin'] } })
  const onMac = getRuntimeContext().platform === 'darwin';

  // 2.0
  @Tool({ name: 'notes', inputSchema: {}, availableWhen: { os: ['darwin'] } })
  const onMac = getRuntimeContext().os === 'darwin';
  ```

- **BC2-183:** replace `createRedisClient(options)` with `createRedisConnection(options).client` (both from `@frontmcp/utils`), and `CreateRedisClientOptions` with `CreateRedisConnectionOptions`. Verify: the project compiles.

  ```typescript
  // 1.x: deprecated since 1.14
  // 2.0: the same client, from createRedisConnection()
  import { createRedisClient, createRedisConnection } from '@frontmcp/utils';

  const redis = createRedisClient({ url: process.env['REDIS_URL'] });

  const redis = createRedisConnection({ url: process.env['REDIS_URL'] }).client;
  ```

- **BC2-184:** run `frontmcp upgrade`, or rename CodeCall's `vm.maxSteps` to `vm.maxToolCalls`, and drop reads of `error.stack`, `error.toolInput` and `error.details` in `codecall.execute` results. Verify: the server starts; a `maxSteps` left fails naming BC2-184.

  ```typescript
  // 1.x: deprecated old name of maxToolCalls
  CodeCallPlugin.init({ vm: { preset: 'secure', maxSteps: 50 } });

  // 2.0
  CodeCallPlugin.init({ vm: { preset: 'secure', maxToolCalls: 50 } });
  ```

- **BC2-185:** wrap the components an `AgentContent` rendered with `mcpComponent()`, show `AgentSearch` results with `mcpComponent(null, { columns })`, and pass `client: createFetchClient(fetch)` to `useApiClient()` instead of `fetch`. Verify: the app compiles, and the model still lists the component tools.

  ```tsx
  // 1.x: deprecated
  <AgentContent name="show_weather" description="Show the weather" render={(data) => <WeatherCard {...data} />} />;
  useApiClient({ baseUrl, operations, fetch: authedFetch });

  // 2.0
  const Weather = mcpComponent(WeatherCard, {
    name: 'show_weather',
    description: 'Show the weather',
    schema: z.object({ city: z.string() }),
  });
  useApiClient({ baseUrl, operations, client: createFetchClient(authedFetch) });
  ```

- **BC2-186:** publish `getPublicJwks()` and sign with `signKey` instead of the orchestrator key methods; drop `orchestratorAlg` and `rotateDays`; a store of your own drops `issuedRefreshToken` and `previousToken`. Verify: the project compiles.

  ```typescript
  // 1.x: a key FrontMCP never signs with
  const jwks = await new JwksService({ orchestratorAlg: 'ES256' }).getOrchestratorJwks();

  // 2.0: the keys this server's tokens verify with
  const jwks = await jwksService.getPublicJwks();
  ```

- **BC2-187:** call `sendToSubscribedSessions()` and `resetTelemetrySnapshotForTesting()` instead of `sendToAllCapableSessions()` and `resetMetricSnapshot()`. Verify: the project compiles.

  ```typescript
  // 1.x: deprecated names
  channelNotifications.sendToAllCapableSessions(content, meta);
  resetMetricSnapshot();

  // 2.0
  channelNotifications.sendToSubscribedSessions(content, meta);
  resetTelemetrySnapshotForTesting();
  ```

- **BC2-188:** rename `adapter` to `target` in each `@frontmcp/nx:build` target of project.json, delete `includeNodeModules` from an `mcpb` deployment, and build programs with `createProgram()` instead of `parseArgs()`. Verify: `nx build` and `frontmcp build --target mcpb` pass.

  ```jsonc
  // 1.x project.json and frontmcp.config: deprecated options
  { "executor": "@frontmcp/nx:build", "options": { "adapter": "vercel" } }
  { "target": "mcpb", "includeNodeModules": true }

  // 2.0
  { "executor": "@frontmcp/nx:build", "options": { "target": "vercel" } }
  { "target": "mcpb" }
  ```

- **BC2-189:** use `UIMetaFields` instead of `OpenAIMetaFields`, `htmlSize` instead of `size`, and a type fetch result's `files` instead of `content`. Verify: the project compiles, and the browser editor resolves the fetched types.

  ```typescript
  // 1.x: one string of every .d.ts
  const { results } = await fetcher.fetchBatch({ imports });
  monaco.languages.typescript.typescriptDefaults.addExtraLib(results[0].content);

  // 2.0: each file at its own path
  const { results } = await fetcher.fetchBatch({ imports });
  for (const file of results[0].files)
    monaco.languages.typescript.typescriptDefaults.addExtraLib(file.content, file.path);
  ```

## New in 2.0, nothing to change

<!-- TODO: additive 2.0.0 work, e.g. #1707 (flows config, run tokens, embedding search, remote DCR, ...),
#1632 (Cloudflare-native storage), #1614 (agent auth) -->

### Schemas from any library (#1627)

The `inputSchema` and `outputSchema` of a tool, job or agent, and a workflow's `inputSchema`, take a Zod raw shape or
schema as before, any Standard Schema (Valibot, ArkType, Effect Schema, ...), a TypeBox schema or a plain JSON Schema
object. Zod stays the default and needs no new package.

- Validation runs through the library's own `~standard.validate`, sync or async. Invalid arguments answer the same
  `INVALID_INPUT` result for every library, each issue with its `path` and `message`.
- `tools/list` lists the library's Standard JSON Schema. Valibot gives one through `toStandardJsonSchema()` from
  `@valibot/to-json-schema`. For a schema with none, set `inputJsonSchema` / `outputJsonSchema`; without it the server
  does not start (`ENTRY_SCHEMA_INVALID`).
- `execute()` is typed from the schema (`StandardSchemaV1.InferOutput`). A plain JSON Schema gives a record; wrap it in
  `jsonSchema<T>()` to type it.
- An output schema that is not Zod validates synchronously, and its undeclared keys follow the library, not
  `output.undeclaredKeys`.
- TypeBox schemas are JSON Schema (#1841): they validate through the JSON Schema validator and list without TypeBox's
  markers. A TypeBox 0.34 schema types the handler from `Static`; type a TypeBox 1.x schema with
  `jsonSchema<Static<typeof Forecast>>(Forecast)`.
- A prompt's `argsSchema` takes the same schemas (#1841, BC2-140): `prompts/list` lists its properties as the
  arguments, `prompts/get` validates them, and `execute()` gets the value the schema gives. MCP sends every argument as a
  string, so a field that wants a number coerces it (`z.coerce.number()`).
- A resource template's `paramsSchema` takes the same schemas (#1841, BC2-141): `resources/read` validates the values
  taken from the URI, and `execute()` gets the value the schema gives.
- `this.elicit()` takes the same schemas for its form (#1841, BC2-142): the client gets the library's JSON Schema, and
  the answer is checked with the library's validator. A form is a flat object.

## After you upgrade

<!-- TODO: checks to run, rollback -->
