---
name: auth-providers
description: authProviders shorthand vs full mapping, scopes, alias, credential vault basics.
---

# `authProviders`

Declare which OAuth (or static-credential) providers a tool requires. Credentials are loaded **before** `execute()` runs — by the time your code runs, the headers / tokens are already available via `this.authProviders.headers(name)`.

## Registering providers

`this.authProviders` reads the providers the server registers in `@FrontMcp({ authProvidersVault })`. Each one has a
`name`, a `scope`, a `loading` strategy and the `factory` that acquires its credential:

```typescript
@FrontMcp({
  info: { name: 'github-tools', version: '1.0.0' },
  apps: [MainApp],
  authProvidersVault: {
    providers: [
      {
        name: 'github',
        scope: 'user', // 'global': one for the server; 'user': per signed-in user; 'session': per session
        loading: 'lazy',
        factory: async ({ userSub }) => {
          const token = userSub ? await githubTokenOf(userSub) : undefined;
          return token ? { type: 'bearer', token } : null; // null: not available
        },
        refresh: async ({ userSub, existingCredential }) => renewGithubToken(userSub, existingCredential), // optional
      },
    ],
  },
})
export default class Server {}
```

- The factory of a `user` or `session` provider gets the caller's `userSub`, `userEmail`, `userName` and `sessionId`,
  and returns a credential (`bearer`, `oauth`, `api_key`, `basic`, `custom`, …) or `null`.
- A `global` provider holds one credential for the server, such as an API key, so its `factory` and `refresh` get no
  caller: only `vault`, `metadata` and, on refresh, `existingCredential` (since 2.0, BC2-071). They also run outside
  every request, so code they call finds no caller in the request context either. Read the secret from the environment
  or a secret manager, never from who calls. The `factory` and `refresh` of a `user` or `session` provider run in the
  request of the caller they load for.
- The factory runs on first access whatever `loading` says: `loading: 'eager'` and a provider's own `required` are
  accepted but not applied yet, and startup names a provider that sets them. A tool's
  `authProviders: [{ name, required }]` is what refuses a call without the credential. Likewise
  `this.authProviders.get(name, { scopes, timeout })` applies only `forceRefresh`, and says so once when given the
  others (since 1.15.2).
- The server keeps each credential the factory returns and serves it to the later requests of its
  scope: a `global` one to every caller, a `user` one to that signed-in user in any session, a `session` one to that
  verified session. A signed-in caller without a verified session gets one `session` credential for all its requests.
  So the factory runs once per scope, not once per call.
- A kept credential lasts until it expires (its `expiresAt`). One without an expiry lasts for the provider's
  `cacheTtl`, which defaults to `authProvidersVault.defaultCacheTtl` (one hour). Then the factory runs again.
- `authProvidersVault.storage` picks the store in any auth mode, `transparent` included: `'memory'`, `{ redis }`,
  `{ upstash }`, `{ sqlite }`, or `{ adapter }` (a `StorageAdapter` you built and close, such as
  `@frontmcp/edge`'s Durable Object store). It wins over `auth.tokenStorage` and `useSharedStorage`, and is encrypted
  the same way.
- Without `storage`, with a Redis or SQLite `auth.tokenStorage` (`local` and `remote` modes), the credentials go to that store,
  encrypted with a key derived from `VAULT_SECRET` (or `authProvidersVault.keys`), so every instance on the store and
  a restart find them. Set the same secret on every instance. The key never comes from `JWT_SECRET` (BC2-025): without
  `VAULT_SECRET`, a production server with a shared store refuses to start (`VAULT_SECRET_REQUIRED`), and development
  and tests use a key random to the process, with a startup warning. A `storage: 'memory'` vault needs no secret. To
  change the secret without losing stored credentials, see "Rotating the vault secret" below. Each server on
  a store has credentials of its own: `authProvidersVault.namespace` names the server by default (`authproviders:<hash>:`,
  in 1.x `authproviders:`). Servers with the same `namespace` share them. Without a shared
  store, or with `authProvidersVault.useSharedStorage: false`, each server instance keeps its own, in memory.
- `this.authProviders.refresh(name)` runs once per caller and provider, across requests and instances that share the
  store: the first takes a lock in the vault store (set only when absent, with a TTL) and calls the provider's
  `refresh` (else its `factory`) with a copy of the credential the vault keeps as `existingCredential`; the others wait
  and answer what it kept. The result is written only while the vault still keeps the credential it was refreshed
  from (one compare-and-set step on memory, Redis, Upstash and SQLite stores), so a later refresh never
  replaces a newer refresh token, and a `set()`, `rotate()` or `revoke()` that lands meanwhile wins. A lock lasts at
  most `lockTtl` (default 15 seconds), an optional constructor option of `AuthProvidersVault`, not an `@FrontMcp` or
  `authProvidersVault` setting; a waiter refreshes without the lock after twice that. On a store without an atomic
  set-if-absent (Cloudflare KV, or an adapter without `expireIfEquals`), refreshes run one at a time per instance only,
  with a debug log.
- A request can't refresh a `global` provider's shared credential: `refresh(name)` and
  `get(name, { forceRefresh: true })` throw `CredentialChangeRefusedError` and leave the stored credential as it was,
  unless the provider sets `refreshableByCaller: true` (since 2.0, BC2-071). The factory still runs when the
  credential is missing or expired.
- `origins: ['https://api.example.com', 'https://*.example.com']` on a provider limits where
  `this.fetch(url, { credentials: { provider } })` sends its credential: any other origin, or a loopback, private,
  link-local, cloud metadata or other address that is not public and not listed exactly, is refused with `CredentialOriginNotAllowedError`. On Node.js a host a
  wildcard entry names is resolved first: one resolving to such an address, or to one a `fetch.egress.deny` entry lists,
  is refused too, and the request connects only to the addresses checked, whatever its body is and also when it is a
  `Request`, whose body can have 10 MiB there (a stream in `init.body` any length). A request with a `dispatcher` of its
  own needs the exact origin in the list. Since 2.0 a provider without `origins` sends its credential
  nowhere through `this.fetch`: the first such request is refused with `CredentialOriginNotAllowedError`
  (`CREDENTIAL_ORIGIN_NOT_ALLOWED`), naming `origins` (BC2-010). A provider read only through `get()` or `headers()`
  needs no `origins`, and an empty `origins` list is refused the same way. `fetch.egress` applies on top: a private origin listed here also needs an egress rule.
  Actions of `@frontmcp/plugin-skilled-openapi` that send the provider's credential (its `authProviders` option) are held
  to the listed `origins` too, and a service that only a wildcard entry allows must be at a public address; there, a
  provider without `origins` sends it to the service of the bundle (BC2-301).
- A `session` credential of an anonymous caller without a verified session isn't kept, since no later request can
  belong to that session.
- A provider name listed twice is refused at startup (`CredentialProviderAlreadyRegisteredError`), and so is a
  provider entry with a field it doesn't take.
- On a server without `authProvidersVault`, `this.authProviders.get(name)` and `headers(name)` throw
  `AuthProvidersNotConfiguredError`, naming the provider. Left uncaught, the call fails with the code
  `AUTH_PROVIDERS_NOT_CONFIGURED` and that message, which says to register the provider in `authProvidersVault`.
- A name the vault doesn't register answers `null` (`headers()`: `{}`), so the session credential vault can answer
  for it instead (see "Credential vault" below).

## String shorthand (single required provider)

```typescript
@Tool({
  name: 'create_issue',
  description: 'Create a GitHub issue',
  inputSchema,
  outputSchema,
  authProviders: ['github'],
})
class CreateIssueTool extends ToolContext {
  async execute(input: CreateIssueInput) {
    const headers = await this.authProviders.headers('github');
    const response = await this.fetch('https://api.github.com/repos/.../issues', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ title: input.title, body: input.body }),
    });
    return response.json();
  }
}
```

`headers('github')` returns `{ Authorization: 'Bearer …' }` (or similar, depending on the provider). The framework handles refresh, expiration, and storage.

## Full mapping form

For scopes, required-vs-optional, or aliases:

```typescript
@Tool({
  name: 'deploy_app',
  description: 'Deploy a service to cloud',
  inputSchema,
  outputSchema,
  authProviders: [
    { name: 'github', required: true, scopes: ['repo', 'workflow'] },
    { name: 'aws', required: false, alias: 'cloud' }, // optional; injected as `cloud`
  ],
})
class DeployAppTool extends ToolContext {
  async execute(input: DeployInput) {
    const githubHeaders = await this.authProviders.headers('github');
    // `cloud` is the alias for the optional `aws` provider. `headers()` yields
    // an empty object `{}` when the optional credential isn't available:
    const cloudHeaders = await this.authProviders.headers('cloud');
    const hasCloud = Object.keys(cloudHeaders).length > 0;
    // …
  }
}
```

### Fields

| Field        | Type       | Default  | Meaning                                                                                                                                                                                                                                             |
| ------------ | ---------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`       | `string`   | —        | A provider in `@FrontMcp({ authProvidersVault })`, or a key of the session credential vault (`this.credentials`)                                                                                                                                    |
| `required`   | `boolean`  | `true`   | If `true`, the tool fails before `execute()` runs when no credentials are available (call-time gate). If `false`, the call proceeds; `this.authProviders.headers(name)` returns `{}` (empty) when absent — check with `Object.keys(...).length > 0` |
| `scopes`     | `string[]` | —        | Required OAuth scopes. Advertised in the server's Protected Resource Metadata (`scopes_supported`, RFC 9728) so clients know to request them                                                                                                        |
| `alias`      | `string`   | = `name` | Local name for the provider — useful when two tools want the same provider under different labels                                                                                                                                                   |
| `connection` | `string`   | —        | One of the caller's named connections with a provider that has `connections: true`, such as `'work'` (see [Several accounts per provider](#several-accounts-per-provider)). The gate checks that connection and links its connect page              |

`required` and `scopes` are independent axes: **`required` gates at call time** (a missing credential aborts the call before `execute()`), while **`scopes` feed PRM advertising** so the OAuth client knows which scopes the server's tools need.

## When auth is missing

For a `required: true` provider with no credentials, the framework's call-tool
flow runs a credential gate **before** `execute()`:

1. The framework aborts the call BEFORE `execute()` runs with `ToolCredentialsRequiredError`.
2. The answer depends on the client, so the user always sees what to do:
   - **The client declared URL-mode elicitation** (`capabilities.elicitation.url`), the server enables elicitation
     (`elicitation: { enabled: true }`), the caller is signed in, and every missing provider has a complete absolute
     `http(s)` connect URL: it is asked to open the connect page. On a 2025-11-25 session that is JSON-RPC error
     **`-32042`** (URLElicitationRequiredError), whose `data.elicitations` lists one URL-mode elicitation per provider
     (`mode: 'url'`, `elicitationId`, `url`, `message`); the client opens the page and retries the call. On protocol
     2026-07-28 it is an `input_required` result whose input request `connect-<provider>` is a URL-mode
     `elicitation/create`; the client's retry carries the answer, and the gate checks the credential again. A retry
     that still has no credential (the user declined, or accepted without connecting) gets the result below instead
     of a new question.
   - **Any other client, or a caller who isn't signed in, or a provider without such a URL**: an `isError` result
     whose text tells the model what to ask the user, and `_meta` with the same fields:

   ```json
   {
     "isError": true,
     "content": [
       { "type": "text", "text": "Connect github to use deploy_app: https://your-server/oauth/connect?token=…" }
     ],
     "_meta": {
       "code": "TOOL_CREDENTIALS_REQUIRED",
       "tool": "deploy_app",
       "providers": ["github"],
       "authUrl": "https://your-server/oauth/connect?token=…",
       "errorId": "err_…",
       "timestamp": "…"
     }
   }
   ```

   - `tool` — the tool that was gated.
   - `providers` — every required provider whose credential is missing.
   - `authUrl` — the connect page of the first one, when the framework can mint one for the session.
   - `signInRequired: true` — set instead of `authUrl` when the caller isn't signed in: no connect URL works before
     sign-in, so none is given, and the text says `Sign in to this server, then connect github to use deploy_app.`

   In `local` and `remote` mode the connect link opens only in a browser signed in to the server as the link's user
   (see [A connect page for a user credential](#a-connect-page-for-a-user-credential)), so it may pass through the
   model. In `transparent` and `static` mode, and with `auth.connect.requireSignedInBrowser: false`, no browser binds
   it, and its page asks for a confirmation code only the user is shown: set `elicitation: { enabled: true }`, or no
   link is given and the text says what to do. It stays out of the error's own `message`, which reaches logs, spans and request logs.

3. The user opens the URL and connects the credential. A signed-in caller who has no credential vault yet gets one
   created there.
4. The client retries the tool call — the gate now passes and `execute()` runs.

A tool that throws `ToolCredentialsRequiredError` itself, or passes it to `this.fail()`, gets the same answer. For a
page that asks for a confirmation code it passes `confirmations: { [provider]: { url, code } }`, and a client that shows
forms is shown the code first; on 2026-07-28 the retry that answers that form doesn't run `execute()` again. A
resource or prompt that raises it is asked the same way with URL-mode elicitation, and otherwise answers JSON-RPC
`-32003` with the same `data`. Any other method (a list hook, `completion/complete`) answers `-32003` on 2026-07-28,
which has no `input_required` there, and `-32042` to a URL-mode client on a 2025-11-25 session. A task stores the `isError` result: a stored outcome can't ask the client.
FrontMCP never answers it with `-32001`.

This is handled by the framework — you don't write any of this in `execute()`.

> The gate is a no-op (no new errors) for tools with no `authProviders`, for
> `required: false` providers, and on a server with neither `authProvidersVault` nor
> the session credential vault (local / remote modes) — so adding `authProviders`
> never changes behavior unless one of them is configured and a required credential
> is genuinely missing. It checks the `authProvidersVault` provider of that name
> first, then the session credential vault's key.

`@frontmcp/plugin-skilled-openapi` reads the same providers for a bundle's auth
bindings: `SkilledOpenApiPlugin.init({ authProviders: { 'billing-token': 'billing' } })`
sends each caller the credential they connected as `billing`, and a caller who
hasn't connected it gets the same answer, from the action that needed it.
A `vaultRef` listed in both its `credentials` and `authProviders` is refused at
startup (`VaultRefListedTwiceError`).

## Reading auth in execute()

Prefer the pattern that keeps the credential out of your code. In order:

### A. Let `this.fetch()` send it (preferred)

```typescript
const response = await this.fetch('https://api.github.com/user', { credentials: { provider: 'github' } });
```

The tool never holds the token, and it goes only to the origins the provider lists (`origins`, BC2-010).

### B. Pre-formatted headers

```typescript
const headers = await this.authProviders.headers('github');
const response = await this.fetch(url, { headers });
```

`headers(name)` returns a plain `Record<string, string>` (NOT a `Headers` object — read values with `headers['x-foo']`, not `headers.get(...)`). It never throws: when no credential is available it returns an empty object `{}`. For a `required: true` provider the framework already guaranteed creds before `execute()` ran, so it's non-empty; for a `required: false` provider, guard with `Object.keys(headers).length > 0`.

### C. The raw credential (non-HTTP transports — gRPC, WebSocket, custom signing)

```typescript
const resolved = await this.authProviders.get('github');
// resolved is `ResolvedCredential | null`:
//   { credential, providerId, acquiredAt, expiresAt?, isValid, scope }
// The token lives under `.credential`. For an oauth provider:
const accessToken = resolved?.credential.type === 'oauth' ? resolved.credential.accessToken : undefined;
```

## Credential values never reach the client (2.0, BC2-072)

- A credential value `get()`, `getMany()`, `headers()`, `refresh()` or `this.fetch({ credentials })` resolved during
  the request is replaced with `[REDACTED]` wherever the tool's answer carries it: `content` text,
  `structuredContent`, `_meta`, and the message, stack and `data` of an error it throws or passes to `this.fail()`.
  The server logs one warning per request naming the tool and the provider, never the value.
- Values shorter than 8 characters are not looked for, and a request that resolved no credential is not scanned.
- The credential `get()` returns serializes redacted: `JSON.stringify(resolved)` and loggers show `[REDACTED]`.
  Reading a member gives the value; a spread (`{ ...resolved.credential }`) is a plain copy. Hash a spread copy, not
  `JSON.stringify(resolved.credential)`, when you build a cache key from it: the redacted text is the same for everyone.
- Values a custom `toHeaders` derives (a signature, say) are not tracked: keep them out of results yourself.
- A server whose tools must answer with a credential (a token-minting tool) sets
  `authProvidersVault: { redactToolResults: false }`.

## When a factory, refresh or source throws (2.0, BC2-073)

Upstream errors can carry tokens, keys or personal data in their message, so their message never reaches the client
and is logged only at debug level.

- `get()`, `headers()`, `this.fetch({ credentials })`, `revoke()` and `revokeAll()` throw `CredentialProviderFailedError`
  (from `@frontmcp/auth`, code `CREDENTIAL_PROVIDER_FAILED`, status 502) in place of the error a provider's `factory`
  or `authProvidersVault.source` threw. It has `provider`, `stage` (`'factory'`, `'refresh'` or `'source'`) and
  `failure`: the original's `{ name, code, status }`.
- The client gets a fixed message with the error ID, in production and development alike:
  `The credential of auth provider "crm" could not be loaded (error ID: err_3f9c...)`.
- `refresh()` still answers `null` when the refresh throws; `getMany()` leaves a failed
  provider out.
- What is logged, at warn level: the same text with the error ID, and `{ name, code, status }`; never the message:

  ```text
  WARN The credential of auth provider "crm" could not be loaded [err_3f9c...] { name: 'Error', code: 'E_UPSTREAM', status: 401 }
  ```

- To see the message, run with `FRONTMCP_LOG_LEVEL=debug` (or `@FrontMcp({ logging: { level: LogLevel.Debug } })`).
  The debug line has the same error ID, and credential values replaced with `[REDACTED]`: those of the credential a
  refresh was given, and values that look like one (`Bearer ...`, a JWT, a URL's password, `api_key=...`,
  `"token": "..."`). Other values are not recognised, so keep production at `info`.
- The vault's own storage errors are logged the same way.
- To answer the user something specific, catch the error and read `failure.status`:

  ```typescript
  try {
    await this.authProviders.get('crm');
  } catch (error) {
    if (error instanceof CredentialProviderFailedError && error.failure.status === 401) this.fail('Reconnect the CRM');
    throw error;
  }
  ```

## When the credential store fails

`authProvidersVault.onStoreError` decides what `get()`, `headers()`, `this.fetch({ credentials })`, `refresh()` and
`has()` do when the store that keeps credentials (`authProvidersVault.storage`, or `auth.tokenStorage`) can't be read
or written:

- `'reacquire'` (default): the error is logged and the call goes on as if nothing were kept. The provider's `factory`
  runs again, and a credential the store could not keep is still used.
- `'fail'`: the call throws `CredentialStoreUnavailableError` (from `@frontmcp/auth`, code
  `CREDENTIAL_STORE_UNAVAILABLE`, status 503). On a read error the `factory` never runs; a credential the store could
  not keep is not handed out. Use it where a store outage must not re-acquire credentials or let calls go on without
  the vault.

```typescript
@FrontMcp({
  authProvidersVault: {
    storage: { redis: { host: 'cache.internal' } },
    onStoreError: 'fail',
    providers: [crm],
  },
})
```

- The client gets a fixed message with the error ID, and `_meta` (or JSON-RPC `data`) has `provider`, `store`,
  `operation` (`read` or `write`) and `retryable: true`:
  `The credential store (redis) could not be read for auth provider "crm". Retry shortly (error ID: err_3f9c...)`.
- `store` is `memory`, `redis`, `sqlite`, `upstash`, `vercelKv`, `adapter` (a `StorageAdapter` you gave) or
  `auth.tokenStorage`. The store's own error is logged as the factory errors above: `{ name, code, status }` at warn
  level with the error ID, the message only at debug level.
- With `audit`, each one is a `store-error` line (reason `read` or `write`).
- A write includes the caller's index entry (see [Revoking upstream](#revoking-upstream)). `refresh()` throws it too,
  where it answers `null` for a refresh that throws; `getMany()` leaves the provider out.
- In either mode, `authProvidersVault.source` errors throw `CredentialProviderFailedError`, and `set()`, `rotate()`,
  `revoke()` and `revokeAll()` throw the store's error.

## Changing the caller's credential

`set`, `rotate`, `revoke` and `revokeAll` change what is kept for the caller, on every instance that shares
`authProvidersVault.storage`:

```typescript
await this.authProviders.set('crm', { type: 'api_key', key, headerName: 'X-Api-Key' }); // keep it for this caller
await this.authProviders.rotate('crm', { type: 'api_key', key: newKey, headerName: 'X-Api-Key' }); // replace it
await this.authProviders.revoke('crm'); // delete it; the next get() runs the factory again
const revoked = await this.authProviders.revokeAll(); // every user and session credential; global ones stay
```

- A `user` provider's credential is kept for the signed-in user, a `session` one for the verified session. A `global`
  provider, an unknown name, or a caller the credential can't be kept for throws `CredentialChangeRefusedError`.
- On account deletion, `this.get(AUTH_PROVIDERS_VAULT).deleteUser({ sub, issuer?, tenantId?, principalIssuer? })`
  (from `@frontmcp/auth`) deletes every `user` credential of that user. With `auth.tenant`, pass the token's `iss`
  exactly as it is and the tenant, since the same `sub` in another tenant is another user. For a user whose tokens come from an issuer in
  `additionalIssuers`, or whom a host names in process with the `iss` of another issuer (`authContext`,
  `setAuthInfo()`), pass it as `principalIssuer`, with or without a
  slash at its end: their credentials are kept under it. A user whose token has no `iss` has `principalIssuer: ''`.
- Each change is reported to `this.get(CREDENTIAL_CHANGES).on(listener)` (from `@frontmcp/sdk`) as
  `{ type: 'set' | 'rotated' | 'revoked' | 'user-deleted', providers, caller, at }`. Events name providers, never a
  credential. Uses are reported to `onUse(listener)` (see [Audit log](#audit-log)).
- Each request reads the kept credential again, so a revoke on another instance is seen by the next request.
- `revokeAll()` and `deleteUser()` find the caller's credentials through an index the vault keeps per caller (a set
  under `<vault key>#index`) and the registered providers' names, never by listing keys: one read on Redis, Redis
  Cluster, Upstash, SQLite and memory. See [Revoking upstream](#revoking-upstream) for credentials kept
  before 2.0.
- The four methods are part of `AuthProvidersAccessor`, the type of `this.authProviders`, so a test double typed as it
  implements them too (BC2-009). `AuthProvidersLifecycleAccessor` is a deprecated alias of it.

## Revoking upstream

Deleting FrontMCP's copy leaves the token valid at the provider. `onRevoke` revokes it there too, such as at an OAuth
server's RFC 7009 revocation endpoint:

```typescript
{
  name: 'github',
  scope: 'user',
  loading: 'lazy',
  factory: async () => null,
  onRevoke: async (credential, { signal }) => {
    if (credential.type !== 'oauth') return;
    const response = await fetch('https://auth.example.com/oauth/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${clientAuth}` },
      body: new URLSearchParams({ token: credential.refreshToken ?? credential.accessToken, token_type_hint: 'refresh_token' }),
      signal,
    });
    if (!response.ok) throw Object.assign(new Error('revocation refused'), { status: response.status });
  },
  strictRevoke: false, // default
}
```

- It runs on `revoke()`, `revokeAll()` and the vault's `deleteUser()`, for each credential the vault keeps, expired or
  not, before `authProvidersVault.source` and the vault delete their copies. Nothing kept, nothing called.
- The context has `provider`, `scope`, `reason` (`'revoke'`, `'revoke-all'`, `'user-deleted'`), `caller`, the
  provider's `metadata`, and a `signal` aborted after 10 seconds, when the run counts as failed.
- A failure is logged at warn level without its message, as in BC2-073 (`The credential of auth provider "github"
could not be revoked upstream [err_...] { name, code, status }`), reported as a `revoke-error` use (and audit line),
  and the copies are still deleted.
- With `strictRevoke: true`, a failure keeps every credential the call would delete and throws
  `CredentialProviderFailedError` (stage `revoke`); calling again retries, so `onRevoke` must accept a token it
  already revoked (RFC 7009 answers 200 for one). `deleteUser()` with a `principalIssuer` hands it a credential twice
  when the source goes by `sub` alone.
- A `global` provider is never revoked by a caller, so its `onRevoke` never runs.
- Credentials kept before 2.0 are not in the index. Those of registered providers are still found (by name), and any
  credential read is indexed. To also find those of providers you removed, set
  `authProvidersVault: { legacyKeyScan: true }` until they expire (your longest `storedTtl`, else `defaultCacheTtl`):
  it lists keys by pattern as 1.x did. A store without sets (Cloudflare KV, the file system, a custom adapter without
  `addToSet`) is always listed that way.

## A connect page for a user credential

A `user` provider can declare `connect`, so a caller without a credential gets a page to enter one, in every auth mode
with a signed-in user (`transparent` and `remote` included):

```typescript
{
  name: 'crm',
  scope: 'user',
  loading: 'lazy',
  factory: async () => null, // nothing to acquire: the user connects it
  connect: {
    label: 'CRM API key',
    verify: async ({ value, userSub, tenantId }) =>
      (await crm.isValidKey(value))
        ? { ok: true, credential: { type: 'api_key', key: value, headerName: 'X-Api-Key' } }
        : { ok: false, message: "That isn't a CRM API key." },
  },
}
```

- A tool that lists `crm` in `authProviders` and has none is refused with a URL-mode elicitation when the client takes
  one, else an `isError` result whose text and `_meta.authUrl` give `<server>/oauth/connect?token=…` (where the page
  asks for a confirmation code, once a form elicitation showed it; see below). A caller who isn't signed in gets `signInRequired: true` and no link.
- The link is signed for the caller (subject, issuer and tenant) and the provider, works once, and lasts ten minutes.
  `{ ok: false, message }` shows the page again with the message and leaves the link usable. What `verify` returns is
  kept with `set()`, so the change is reported and the cache plugin drops the caller's entries.
- Links are signed with a key derived for them alone from `VAULT_SECRET`, else a `JWT_SECRET` of 32 bytes or more; with neither, a
  random key of the process (startup warns). Unlike stored credentials, a link may use `JWT_SECRET`: it lives ten minutes.
  The link names the URL the request reached, or `FRONTMCP_PUBLIC_URL`: set it in production.
- `connect` on a `global` or `session` provider stops the server from starting.

Two guards decide who can use a link (#1694):

- **Signed-in browser** (`local` and `remote` mode, on by default). The page opens only in a browser that signed in to
  the server as the link's user: the sign-in sets an HttpOnly cookie that names its users (with `auth.tenant`, each
  with their issuer and tenant, so the same subject in another tenant is another user). In any other browser it
  answers 403 `signed_in_browser_required`, takes no attempt, and the link still works for its user. It guards against
  a link that reaches someone else (through the model, a log or a forwarded message), and against a user entering their
  secret on another user's link. Turn it off with `auth: { connect: { requireSignedInBrowser: false } }` only when users
  never sign in in a browser (client-credentials or other-issuer tokens). `transparent` and `static` mode have no
  browser sign-in, so their links are never bound. The confirmation code guards those links instead.
- **Confirmation code** (`authProvidersVault.confirmationCode`; on by default where links are not bound: `transparent`
  and `static` mode, `requireSignedInBrowser: false`). A client that declared URL-mode elicitation shows a code with the page it
  opens (`... The page asks for this confirmation code: K7QM-2XRA`), and the page takes a value only with it; a wrong
  code uses one of the five attempts. It proves the person on the page is the one the MCP client asked. It needs
  `elicitation: { enabled: true }`; without it, no client can show the code, so none gets a link, and startup warns.
  - Where links are not bound, every link asks for the code. A client without URL-mode elicitation that shows forms is
    shown the code in a form elicitation first (an empty form; on 2026-07-28 an `input_required` round whose retry
    keeps the same link). Once the user accepts it, the `isError` result gives the model the link, which takes a value
    only with that code. A decline, a client that shows no elicitation, or a task gets no link.
  - On a host that keeps no sessions (`createFetchHandler()`, a Worker without Durable Object sessions,
    `transport.protocol: 'stateless-api'`) the server knows only what a 2026-07-28 client can show, as each of its
    requests says it. A client of 2025-11-25 or older gets no link there, whatever it can show: serve it from a host
    with sessions, or set `confirmationCode: false`. Startup warns for `'stateless-api'`; a fetch handler can't tell.
  - The connect page of `this.credentials` asks for the code there too, with an option of its own,
    `auth.connect.confirmationCode` (see `configure-auth`).
  - `confirmationCode: false` turns the code off there: whoever opens an unused link then connects a credential for its
    user, so use it only where nobody else can read the link. Startup warns.
  - `confirmationCode: true` asks for the code where links are bound to a signed-in browser too. The URL elicitation
    opens its own link, which asks for the code; the link an `isError` result gives the model asks for none. That is
    the answer for a client without URL-mode elicitation, and for one that has it when the answer asks it nothing: a
    2026-07-28 retry that already carries its answer, a tool whose other provider has no connect page, or a task.

## Several accounts per provider

A user can connect more than one account with the same service, such as a personal and a work one (#1678). Set
`connections: true` on a `user` or `session` provider, then name the connection:

```typescript
{ name: 'github', scope: 'user', loading: 'lazy', connections: true, factory: async () => null, connect: { verify } }

@Tool({ name: 'work_repos', inputSchema: {}, authProviders: [{ name: 'github', connection: 'work' }] })
class WorkReposTool extends ToolContext {
  async execute() {
    const work = await this.authProviders.get('github', { connection: 'work' });
    const personal = await this.authProviders.headers('github', { connection: 'personal' });
    await this.fetch('https://api.github.com/user/repos', { credentials: { provider: 'github', connection: 'work' } });
    // ...
  }
}
```

- `get()`, `headers()`, `has()`, `refresh()`, `invalidate()`, `set()`, `rotate()`, `revoke()` and
  `this.fetch({ credentials: { provider, connection } })` take the connection. Without one (or with `'default'`) they
  use the default connection, which keeps the credential and the key a provider had before: nothing changes for
  credentials already kept.
- `FetchCredentialMiddleware` from `@frontmcp/auth` (the standalone middleware that sends a token from a
  `TokenAccessor`) takes the origins of each provider as its third argument, `originsOf`, sends the token to those only,
  and nowhere without them. It sends the default connection only: `credentials: { provider, connection: 'work' }` throws
  `AuthInvalidInputError` (`AUTH_INVALID_INPUT`) before it reads a token. Send a named connection with `this.fetch` in
  a tool, or outside one with `providerHeadersCredentials()`, which resolves the headers of the connection it is given.
- A connection id is 1 to 64 letters, digits, `_` or `-`, starting with a letter or a digit (`CREDENTIAL_CONNECTION_PATTERN`
  from `@frontmcp/sdk`, for a tool input that names one). Another value throws `AuthInvalidInputError`; a named
  connection on a provider without `connections: true` throws `CredentialChangeRefusedError`.
- Each named connection is kept under `<vault key>:<provider>:<connection>` and revoked on its own: `revoke('github',
{ connection: 'work' })` leaves the personal one. `revokeAll()` and `deleteUser()` delete every connection.
- A tool's `authProviders: [{ name, connection }]` refuses the call until that connection is connected. The answer
  names it `github:work` in `providers`, and its connect page keeps what the user enters for that connection
  (`Connect github (work)`).
- The factory, refresh, `onRevoke`, `authProvidersVault.source` and the change and use events (and audit lines) are
  given the `connection`. A `delete()` of `revokeAll()` for such a provider has `allConnections: true`.
- A `global` provider can't take connections (the server refuses to start): its credential is the server's.
- Provider names can't hold `:` (BC2-075), which separates the provider from its connection in keys.

## Audit log

`authProvidersVault: { audit: true }` writes one `credential.audit` line, at info level, for each change to a
caller's credentials and each use of one, on servers with `authProvidersVault`. It is off by default.

```text
INFO credential.audit {"type":"connect-refused","providers":["crm"],"outcome":"refused","reason":"signed_in_browser_required","issuer":"5e0c...","subject":"9051...","at":"2026-12-07T10:15:02.114Z"}
```

| `type`            | When                                                                             | `outcome` | `reason`                               |
| ----------------- | -------------------------------------------------------------------------------- | --------- | -------------------------------------- |
| `set`             | `set()`, or a connect page kept what the user entered                            | `success` |                                        |
| `rotated`         | `rotate()`                                                                       | `success` |                                        |
| `revoked`         | `revoke()`, `revokeAll()`                                                        | `success` |                                        |
| `user-deleted`    | the vault's `deleteUser()`                                                       | `success` |                                        |
| `acquired`        | a provider's `factory` gave the caller a credential                              | `success` |                                        |
| `source-hit`      | `authProvidersVault.source` gave the caller's credential                         | `success` |                                        |
| `refreshed`       | a provider's `refresh` gave a new credential                                     | `success` |                                        |
| `factory-error`   | a `factory`, `refresh` or the source threw (`CredentialProviderFailedError`)     | `failure` | `factory`, `refresh`, `source`         |
| `revoke-error`    | a provider's `onRevoke` failed (see [Revoking upstream](#revoking-upstream))     | `failure` | `revoke`, `revoke-all`, `user-deleted` |
| `store-error`     | the store failed with `onStoreError: 'fail'` (`CredentialStoreUnavailableError`) | `failure` | `read`, `write`                        |
| `connect-used`    | a connect page kept the credential (after its `set` line)                        | `success` |                                        |
| `connect-refused` | a connect page refused to open or to take a value                                | `refused` | see below                              |

- Fields: `type`, `providers`, `outcome`, `reason`, `errorId` (a `factory-error`'s or `store-error`'s error ID, as the client and the
  warning show it), `issuer`, `subject`, `sessionId` (the session the server verified), `tenant` (with `auth.tenant`),
  and `at` (ISO 8601). For a connect page, the caller is the user the link was made for.
- `connect-refused` reasons: `signed_in_browser_required`, `used`, `exhausted`, `expired`,
  `confirmation_code_mismatch`, `value_rejected` (by `connect.verify`), `no_connect_page`. A link whose signature
  doesn't check is not logged: it names no provider or user.
- Reads the vault or the request's cache answers are not logged: only a factory, the source or a refresh giving a
  credential is.
- No line carries a credential value, an error message, or a value a user entered.
- `issuer`, `subject` and `sessionId` are hashed by default: the first 32 hex characters of HMAC-SHA-256 under a key
  derived from the vault secret (`authProvidersVault.keys[0]`, else `VAULT_SECRET`, else a random key of the process,
  which changes on restart). Find a user's lines with `credentialAuditId(sub, secret)` from `@frontmcp/sdk`.
  `audit: { identifiers: 'clear' }` logs them as they are. `tenant` is never hashed.
- The line is logged as the message `credential.audit` and the record as JSON, so a custom log transport can pick it
  out by `record.message` and parse `record.args[0]`. Keep the log level at `info` or lower to see it.
- To send events elsewhere, listen yourself: `this.get(CREDENTIAL_CHANGES).onUse(listener)` gets
  `{ type, providers, caller, at, reason?, errorId? }` (a `CredentialUseEvent`) without waiting for the listener;
  `on(listener)` gets the changes.

## Credentials kept outside the vault

`authProvidersVault.source` reads credentials from a connection platform (such as Nango) or a secret manager (such as
HashiCorp Vault or OpenBao) through an object you write; FrontMCP ships no vendor SDK:

```typescript
import type { CredentialSource } from '@frontmcp/auth';

const nangoSource: CredentialSource = {
  // { provider, scope, user?: { sub, issuer?, tenantId? }, sessionId }
  get: async ({ provider, user }) => (user ? await connectionTokenOf(provider, user.sub) : null),
  delete: async ({ provider, user }) => {
    if (user) await deleteConnection(provider, user.sub); // optional
  },
};

@FrontMcp({ authProvidersVault: { providers: [crm], source: nangoSource } })
```

- `get()` is asked when the vault has no credential, before the provider's factory; what it returns is kept as a
  factory's credential is. An expired credential counts as none. For a `global` provider it runs outside every request,
  as the factory does. `user` and `sessionId` still name the caller whose call asked first, while every caller gets the
  credential, so do not choose a `global` credential by them.
- `set()` (optional) gets the caller's `set()` and `rotate()` after the vault keeps the credential. When it fails, the
  credential stays in the vault and in use, and the call throws `CredentialStorageError`: set it again to store it in
  the source too. Without `set()` only the vault changes.
- `delete()` (optional) gets the caller's `revoke()` and `revokeAll()` before the vault does. Without it, a revocation
  is refused with `CredentialChangeRefusedError`, before any `onRevoke` runs and with the vault unchanged, when `get()`
  still answers a live credential for the caller: the next read would take it from the source again, or any credential
  of a provider with `onRevoke` (an expired one may still hold a refresh token): `onRevoke` gets no credential only the
  source keeps, which the source would keep after it was revoked upstream. When `delete()` fails for some
  providers on `revokeAll()`, the others are revoked and the failure is thrown, so it can be retried.
- `deleteIf(request, expected)` (optional, beside `delete()`) is for a source that rotates its own credentials. For a
  provider with `onRevoke`, `revoke()` and `revokeAll()` call it in place of `delete()`, once per connection, with the
  credential `onRevoke` was given from the source (null when it kept none). It deletes only while the source still
  keeps `expected` and answers whether it did. `expected` is a copy taken when FrontMCP read it, and `onRevoke` gets another
  copy of the same value, so compare it by value (the token, or a version the source keeps in the credential), never
  by reference. A member that can't be copied, such as a function, is in both as the source handed it out. A credential the source rotated in since, or one `get()` failed to read
  so `onRevoke` never saw it, is kept; every other connection is still tried, then the call throws
  `CredentialStorageError`, and calling again revokes the kept ones upstream too. With `deleteIf()`, `onRevoke` is
  also given the source's credential when it differs from the copy the vault keeps, and both are tried even when one
  fails. `revokeAll()` of a provider with `connections: true` and `onRevoke` needs `listConnections()` too: without
  it the call is refused with `CredentialChangeRefusedError` before anything changes. A source with `deleteIf()` and no
  `delete()` is refused at startup.
- `deleteUser()` (optional) gets the vault's `deleteUser()` before the vault does, once for each way to write a
  `principalIssuer`, without and with a slash at its end, so it resolves for a user the source keeps nothing for. When
  it fails for either, the call throws before the vault deletes anything, and can be made again: the source is then asked
  for both once more. With a `tenantId` only the issuer as you write it counts: call the vault's `deleteUser()` for each
  way it was written. Without `deleteUser()` only the vault changes,
  and with `listConnections()` the vault's `deleteUser()` is refused with `CredentialChangeRefusedError`, before any
  `onRevoke` runs, while the source lists a connection of the user whose credential is live, or one `onRevoke` would
  revoke.
- `listConnections()` (optional, for providers with `connections: true`) answers the connection ids the source keeps for
  the caller (`['work', 'personal']`), and `[]` for a user it keeps none for. `revokeAll()` and `deleteUser()` then run `onRevoke` for each connection only
  a source with `delete()` (for `deleteUser()`, with `deleteUser()`) keeps (taking its credential with
  `get({ connection })`) before `delete()` and `deleteUser()`, and a source
  without `delete()` (`deleteUser()`) is checked for each before `revokeAll()` (`deleteUser()`) goes ahead. Without it, only the connections the vault
  lists are. When it throws, or `get()` for one of its connections does, `deleteUser()` fails before anything is deleted,
  and `revokeAll()` does for a provider with `strictRevoke`. Calling again hands `onRevoke` the credentials once more.
  For `deleteUser()`, a source that has it is asked only for providers with `onRevoke`.
- One caller's changes run one after another on an instance, so the source and the vault keep the same credential.

## Rotating the vault secret

Credentials in a shared store are encrypted with a key derived from the vault secret. A key ring lets you change it
without asking every user to connect again: the first secret encrypts, and every secret decrypts.

- `VAULT_SECRET_PREVIOUS`: a comma-separated list of earlier secrets, read only to decrypt.
- `VAULT_SECRET_PREVIOUS` needs a current secret: without `VAULT_SECRET`, startup fails rather
  than encrypt with a random key no restart could read.
- Or `authProvidersVault.keys: [{ kid, secret }]`, in place of both variables: the first entry is the current secret,
  which encrypts, and later entries are previous secrets, which only decrypt. `kid` is optional and defaults to a hash
  of the key. Use it for a secret that contains a comma, or to load secrets from your
  own configuration.
- On a store with compare-and-set (memory, Redis, SQLite), a credential read with an earlier secret is encrypted
  again under the current one, keeping its expiry; a credential that changed after it was read is not overwritten. On
  other stores, and whenever that write fails, the credential stays under the earlier secret, so a successful read
  never means it moved.
- A credential no secret decrypts reads as missing, so its user connects again. The vault logs one warning the first
  time, naming the likely cause (the secret changed) and the setting that fixes it, and counts the rest
  (`AuthProvidersVault.undecryptableCount`). Logs never contain a credential, a secret or a stored value.
- With only `VAULT_SECRET` set, nothing changes: credentials keep the key id earlier releases wrote,
  so instances on an earlier 1.15 release read what newer ones write.

Runbook, with every instance on this release or later:

1. Generate the new secret, for example `openssl rand -base64 32`.
2. Deploy every instance with `VAULT_SECRET=<old>` and `VAULT_SECRET_PREVIOUS=<new>`. Every instance now decrypts
   with both, and still encrypts with the old one. You can skip this step when every instance restarts at once;
   otherwise an instance still on the old secret can't read what the others write with the new one, and its users
   connect again there.
3. Deploy every instance with `VAULT_SECRET=<new>` and `VAULT_SECRET_PREVIOUS=<old>`. Credentials written under the
   old secret are still read, and each one read is encrypted again under the new one.
4. Keep the old secret in `VAULT_SECRET_PREVIOUS` until every credential written under it has expired: at least the
   longest credential lifetime you use (`defaultCacheTtl`, a provider's `cacheTtl`, or a credential's own
   `expiresAt`), longer for credentials kept until revoked. A read does not prove a credential moved: one whose
   re-encryption failed, or that sits on a store without compare-and-set, is still under the old secret.
5. Remove it. A credential still under it now reads as missing, and the warning above says so.

Moving from `JWT_SECRET` to `VAULT_SECRET` (1.x derived the key from `JWT_SECRET` when `VAULT_SECRET` was unset, and
2.0 never does): set `VAULT_SECRET` to the value of `JWT_SECRET`, which derives the same key, then rotate as above if
you want a new secret.

```typescript
@FrontMcp({
  authProvidersVault: {
    providers: [/* … */],
    keys: [
      { kid: '2026-12', secret: process.env.VAULT_SECRET_2026_12! }, // encrypts
      { kid: '2026-06', secret: process.env.VAULT_SECRET_2026_06! }, // decrypts only
    ],
  },
})
export default class Server {}
```

## Credential vault

For session-specific secrets the user types in (vs credentials the server acquires), use the session credential
vault, `this.credentials`. Local mode's `authenticate()` fills it, and `authProviders` gates on its keys:

```typescript
@Tool({
  name: 'send_to_slack',
  authProviders: ['slack-webhook'], // a key the caller connected at sign-in
})
class SendToSlackTool extends ToolContext {
  async execute(input: { message: string }) {
    const webhook = await this.credentials.get('slack-webhook'); // { secret, metadata } | undefined
    // webhook.secret is the URL the user pasted in: 'https://hooks.slack.com/services/…'
    // …
  }
}
```

The vault is encrypted at rest (per-session AES-256-GCM key) and never leaves the server. See
[`15-tool-with-credential-vault`](../examples/15-tool-with-credential-vault.md) for the `authenticate()` that stores
the webhook, and the `configure-auth` reference for `requireConnect()` and the encryption key.

## See also

- [`13-tool-with-single-auth-provider`](../examples/13-tool-with-single-auth-provider.md)
- [`14-tool-with-multiple-auth-providers`](../examples/14-tool-with-multiple-auth-providers.md)
- [`15-tool-with-credential-vault`](../examples/15-tool-with-credential-vault.md)
- `configure-auth` reference — the session credential vault, OAuth flows
