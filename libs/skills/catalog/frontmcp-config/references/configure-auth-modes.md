---
name: configure-auth-modes
description: Detailed comparison of public, static, transparent, local, and remote auth modes
---

# Auth Modes Detailed Comparison

## Public Mode

No authentication required. All requests get anonymous access.

```typescript
auth: {
  mode: 'public',
  sessionTtl: 3600,
  anonymousScopes: ['read', 'write'],
  publicAccess: { tools: 'all', prompts: 'all', resources: 'all' },
}
```

**Use when:** Development, internal tools, public APIs.

A server with no `auth` serves in public mode in development and tests. In production (`NODE_ENV=production`) a server that serves HTTP refuses to start without `auth` (`AUTH_MODE_REQUIRED`, since 2.0): write `auth: { mode: 'public' }` to keep it open. A `splitByApp` server needs `auth` on every app instead. Stdio, `createDirect()` and the CLI are not checked.

Anonymous callers hold `anonymousScopes`. With `publicAccess`, they list, call and complete (`completion/complete`) only the named tools/prompts (in a list, a bare name two apps share matches neither app's entry: list each by its app-qualified name, e.g. `billing.search`, and a startup warning names them; `'all'` admits both apps' entries of that name), and list, read, subscribe to and complete only the named resources (`resources`: a resource by its URI or name, a template by its URI template or name, e.g. `['docs://readme', 'catalog://{sku}']`; a name two apps share matches neither, as for tools) (others answer `PUBLIC_ACCESS_DENIED`: an `isError: true` result from `tools/call`, -32003/403 elsewhere), within `rateLimit` (default 60) calls and reads a minute per IP; callers with a verified token are not restricted. An agent an anonymous caller may call does not offer its model an inherited tool that `publicAccess` leaves out; the agent's own tools come with the agent. Left out, `resources` follows `tools`: every resource with `tools: 'all'`, none when `tools` is a list, so list the resources anonymous callers may read (or set `resources: 'all'`). A tool's widget (`ui://`) follows its tool; the files of skills follow the skills rules, and any other `skill://` resource is one of `resources` (BC2-496).

A JWT bearer is still verified against this instance's own key: HS256 with `JWT_SECRET`, or the `signKey` option (the same as local mode's `local.signKey`, with `jwks` beside it). A bearer that is **not** a JWT is ignored and the request is served anonymously — public mode has no issuer or JWKS to verify it against, and a credentialed request must never fare worse than an anonymous one. A foreign JWT (from an issuer this instance does not know, which it cannot verify) is served anonymously by default (`foreignTokens: 'auto'`), exactly as a request without a token: none of its claims count. When `publicAccess` admits no tool, no prompt and no resource, `'auto'` answers it 401 with `WWW-Authenticate` instead; `'anonymous'` always serves it anonymously and `'reject'` always answers 401. A JWT of this instance's own that fails a check (signed with its key but for another resource, expired, or naming another issuer; or naming this instance as its issuer without verifying) is invalid, not foreign: 401 with `WWW-Authenticate: Bearer error="invalid_token"` under every setting, as the MCP authorization spec requires (servers reject tokens not issued for them). For a first-class shared secret, use static mode below.

Public and static mode have no authorization server: `/.well-known/oauth-authorization-server` answers 404 and the protected resource metadata omits `authorization_servers` (local/remote serve their own metadata and name themselves; transparent names `provider` in `authorization_servers`, and its own `/.well-known/oauth-authorization-server` redirects to the provider's).

## Static Mode

A fixed shared secret on every request — the shape non-OAuth MCP hosts expect (ChatGPT's custom-app connector calls it "Access token / API key"). No OAuth, no JWT, no JWKS.

```typescript
auth: {
  mode: 'static',
  tokens: [process.env.MCP_AUTH_TOKEN!],
  // header: 'authorization',   // default
  // scheme: 'Bearer',          // default; '' for a bare-token header like x-api-key
  // scopes: ['static'],        // default
  // realm: 'mcp',              // default, used in the WWW-Authenticate challenge
}
```

Tokens are compared in constant time over SHA-256 digests, so neither the value nor its length leaks by timing. A match yields a session whose `sub` is `static:<12 hex chars>` — a non-reversible digest prefix of the matching token, so audit logs can tell configured tokens apart without the secret appearing anywhere. Anything else, including a missing credential, is a `401` with a `WWW-Authenticate: Bearer realm="…"` challenge.

Public, anonymous-transparent and static callers get their claims from `anonymousCallerClaims(options, anonymousId)` in `@frontmcp/auth` (one shape whether the caller starts a session, resumes one, or sends a sessionless MCP 2026-07-28 request). Options: `issuer` (required, the `iss` claim), `scopes` (default `['anonymous']`, space-joined into `scope`), and `subject`. Without `subject` the result is `{ sub: 'anon:<anonymousId>', name: 'Anonymous' }`; with it (static mode passes `static:<12 hex chars>`) `sub` is that subject and `name` is `'Static token'`. Pass a unique `anonymousId` per caller (FrontMCP uses the session `uuid`, the same one when the session starts and on every resume, so an anonymous caller keeps one `sub` for the whole session; or a fresh UUID for a sessionless request) so anonymous callers never share a `sub`-keyed partition. Up to 1.8.4 a new anonymous session's first request got a different `sub` from the rest of the session.

**Use when:** one shared secret is the right granularity and standing up OAuth 2.1 is not. Rotate by deploying with both the old and new token in `tokens`, then dropping the old one.

**Do not use when:** you need per-user identity, revocation, or progressive auth — use `local` or `remote`.

## Transparent Mode

Server validates tokens from an upstream identity provider. Does not issue or refresh tokens.

```typescript
auth: {
  mode: 'transparent',
  provider: 'https://auth.example.com',
  expectedAudience: 'my-api',
  // clientId is OPTIONAL and unused for pure JWT validation — transparent mode
  // never runs an OAuth code exchange, it only verifies tokens against the
  // provider's JWKS. Omit it unless you have a specific reason to set it, such
  // as publishing it to clients with resourceMetadata.
}
```

To tell clients which client id and audience to sign in with at the provider, set `resourceMetadata: { clientId: true, audience: true }`: the protected resource metadata then carries `client_id` (`auth.clientId`, or the string you give) and `audience` (the audience the token check accepts, or the string you give). Neither is published by default (see `configure-auth.md`).

**Use when:** Behind an API gateway or reverse proxy that handles auth.

Set `provider` to the provider's issuer identifier exactly as its metadata's `issuer` spells it (a trailing slash included): the protected resource metadata names it in `authorization_servers`, so an MCP client fetches the authorization server metadata from the provider and checks that `issuer` against it (RFC 8414 §3.3). Up to 1.11.2 it named the MCP server itself, whose metadata path redirects to the provider's document, so a strict client refused the mismatched `issuer`.

> Transparent also accepts `allowAnonymous` (default `false`) + `anonymousScopes` (default `['anonymous']`) to admit tokenless requests as anonymous, and `requiredScopes` to reject tokens missing a scope (read from the `scope` and `scp` claims, which `this.auth.scopes` also merges). Without `providerConfig.jwks`/`jwksUri`, keys come from `<provider>/.well-known/jwks.json`, else the discovered `jwks_uri`; they are cached for 6 hours, and a token whose `kid` the cache lacks triggers a refetch first (at most once a minute per provider), so rotated keys work immediately. A client's own token without `sub` takes its subject from `client_id`, else `azp`: one that names the client-credentials grant (`gty`), an app token (`idtyp: 'app'`), or one that carries none of the claims a person's sign-in adds (`sid`, `auth_time`, `email`, `preferred_username`). Any other token without a string `sub` is refused with 401 `invalid_token`, never served as anonymous or as its client. So is a token whose subject (its `sub`, or the client id a client's own token is named by) starts with `anon:`, the namespace FrontMCP keeps for the callers it serves without a token, unless `allowAnonymous` is `true`: then it is served as an anonymous caller (`this.auth.isAnonymous` is `true`, and `publicAccess` applies), as a FrontMCP server in local mode's anonymous tokens are by the transparent servers that trust it. `expectedAudience` is shared across transparent/local/remote, not transparent-only.

### Person or machine: the principal

Every request carries the principal its token speaks for: `this.auth.principal` in tools, resources, prompts and agents, `principal` on the request's authorization (`req.authSession.principal` on an `http.routes` route with `auth: true`), and `user.principal` in authorities rules. Every transport gives the flows the same caller (`extra.principal` on the request's `AuthInfo`): streamable HTTP and legacy SSE sessions, stateless HTTP, a widget's `ui/callServerTool`, MCP 2026-07-28 and bearer routes.

| Field       | Holds                                                                                                                                  |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`      | `'person'` (someone signed in), `'machine'` (a client acting for itself) or `'anonymous'` (no one, or the `principal` resolver failed) |
| `sub`       | The token's subject: `sub`, else, for a client's own token, `client_id` or `azp`                                                       |
| `clientId`  | The OAuth client the token was issued to: `client_id`, else `azp`, else `cid`                                                          |
| `authTime`  | When the person signed in, in epoch seconds: the token's `auth_time`; undefined without one or when it is over 60 seconds after `iat`  |
| `grantType` | The grant the token names (`gty`), `client_credentials` for Auth0's `client-credentials`                                               |

The tokens of `local` and `remote` mode carry the time of the sign-in in `auth_time` (from 2.0), the same after each refresh, where the server knows it: in remote mode when the provider's ID token or userinfo names it, and not for a refresh token stored by 1.x.

A token is a machine's when it names the client-credentials grant (`gty`), when Microsoft Entra marks it an app token (`idtyp: 'app'`), or when its subject is its client (`sub` equal to `client_id`, `azp`, `cid` or `appid`, as RFC 9068 §2.2 has it, and as it is for a client's own token without `sub`); else a person's. A static key caller (`mode: 'static'`) is a machine. The claims `auth_time`, `azp` and `client_id` are typed on the request's user (`UserClaim`) too; a value of the wrong type is dropped. `authTime` is never the token's `iat`, which moves with every refresh: a check that wants a recent sign-in treats a missing `authTime` as not recent.

A machine whose token marks it none of these ways (a Keycloak service account has a `sub` of its own) reads as a `'person'`, so an authorities rule for people only (`match: { 'user.principal': 'person' }`) admits it. For such a provider, set `principal` on the transparent, local or remote auth options. It gets the token's claims and the detected principal, returns the fields to change or `undefined`, and may be async. Its `{ kind: 'anonymous' }` is kept. One that throws or rejects, or answers what FrontMCP cannot use as a principal (not an object, a kind that is not one of the three, or a `clientId`, `authTime` or `grantType` of the wrong type), makes the caller `'anonymous'` and logs an error, so a rule on `user.principal` admits neither people nor machines until it answers again:

```typescript
auth: {
  mode: 'transparent',
  provider: 'https://keycloak.example.com/realms/acme',
  principal: (claims) =>
    String(claims['preferred_username']).startsWith('service-account-') ? { kind: 'machine' } : undefined,
}
```

New in 1.14: the principal, the `principal` option, and the typed `auth_time`, `azp` and `client_id`. Up to 1.13 every token without `sub` took its client as its subject; since 1.14 only a client's own token does, and a person's token without `sub` is refused (see BC-067).

`this.auth.mode` is `'public'` for a caller no one signed in as (public mode, `allowAnonymous`, `allowDefaultPublic`), as `this.auth.isAnonymous` is `true`; up to 1.13 it read `'authenticated'` for those callers outside public mode's own anonymous JWT.

> **Claim validation (transparent):** a valid JWKS signature alone does not bind a token to this server — every service behind the same IdP shares the signing keys. FrontMCP therefore validates the token `iss` against `provider` (plus any `providerConfig.additionalIssuers`, each matched with/without a trailing slash) **by default**, and validates `aud` against `expectedAudience`. A token that carries no `aud` is refused (401) unless `requireAudience: false` is set, for an IdP that issues tokens without one (the server warns at startup while it is; up to 1.13 such tokens were accepted by default). Without `expectedAudience` the audience is the pinned `FRONTMCP_PUBLIC_URL`, else the request's address when its host is listed in `security.dnsRebindingProtection.allowedHosts` (or `FRONTMCP_ALLOWED_HOSTS`) and the protection is on. The allowed hosts give the audience only when they name one host (ports and loopback names left out): a transparent server whose allowed hosts name several refuses to start without `expectedAudience` or `FRONTMCP_PUBLIC_URL` (`TRANSPARENT_AUDIENCE_REQUIRED`, since 2.0, BC2-212), since each listed host would be an audience it accepts; loopback names beside one host, or alone, start as before. With none of the three, a server accepts tokens that carry an `aud` only for its loopback address on `http.port` when `NODE_ENV` is `development` or `test`, and refuses them otherwise (401), including with `NODE_ENV` unset; the server says which at startup. In each of these cases an app with an endpoint of its own (`splitByApp`, `standalone`) also accepts a token for the address its protected resource metadata names (`https://mcp.example.com/billing`), which no other endpoint accepts. `audienceFromRequestHost: true` keeps checking against whatever host the request names, as 1.12 did, among several allowed hosts too, for migrating only: the client chooses that host, and the server warns at startup while it is set. This blocks replay of a token minted by the same IdP for a different issuer or audience. Set `providerConfig.additionalIssuers: ['https://gateway.example']` to trust a known extra issuer. Its users are callers of their own, known by issuer and subject everywhere a caller is named, authorities rules on `user.sub` included, and it places them only in the tenants `auth.issuerTenants` lists for it (see [configure-auth](./configure-auth.md)). `providerConfig.verifyIssuer: false` **disables the issuer check entirely** (accepts any issuer signed by the JWKS) — only for a trusted gateway whose re-minted issuer you cannot enumerate, and always paired with a strict `expectedAudience`.

## Local Mode

Built-in OAuth 2.1 server that signs its own JWT tokens. Full control over token lifecycle.

```typescript
auth: {
  mode: 'local',
  local: {
    issuer: 'https://mcp.example.com', // optional; request-host-derived otherwise
  },
  expectedAudience: 'my-api',
  // 'memory' (default, lost on restart) | { sqlite: { path } } | { redis: { ... } }
  tokenStorage: { sqlite: { path: './data/auth.sqlite' } },
  consent: { enabled: true }, // tool-selection screen at login + call-time enforcement
  incrementalAuth: { enabled: true }, // app-level gating + progressive expansion (opt-in)
}
```

Signing is **HS256 with a symmetric `JWT_SECRET`** unless `local.signKey` names a private JWK (RSA, EC or Ed25519), whose public half `/.well-known/jwks.json` then publishes; without one that endpoint serves `{ "keys": [] }`. Set a stable `JWT_SECRET` or tokens are invalidated on every restart. The tokens a server issues name it (`frontmcp_server`, its `info.name`), and a server refuses a token that names another server, or none, unless it sets `local.issuer`. A token your own code signs with `JWT_SECRET` or `signKey` needs that claim too (since 2.0). Servers meant to accept each other's tokens set the same `local.issuer` (since 2.0; in 1.x `FRONTMCP_PUBLIC_URL`, `expectedAudience` or allowed hosts let such tokens in too, BC2-211). The token's `aud` must still name the server's resource URL or an `expectedAudience` entry, so servers at different addresses list each other's resource URLs in `expectedAudience`. Replicas of one server (one `info.name`) keep accepting each other's tokens. On a listener that accepts any Host from the network (`FRONTMCP_BIND_ADDRESS=all` without allowed hosts) and no configured address, local and remote mode refuse to start (`SERVER_ADDRESS_REQUIRED`, BC2-170): set `FRONTMCP_PUBLIC_URL`. For a single operator (e.g. Claude Code), add `requireEmail: false` to skip the email prompt (a stable `sub` is derived from `anonymousSubject`, default `'local-operator'`).

Local mode also accepts `allowDefaultPublic` (default `false` — set `true` to admit tokenless requests as anonymous instead of returning 401), `anonymousScopes` (default `['anonymous']` — scopes for those anonymous sessions), and `expectedAudience` (reject tokens minted for a different `aud`).

> **Client registration (security):** `requireRegisteredClients` defaults to `true` (local/remote): every client must be registered (DCR / `dcr.clients`) or a CIMD client-id URL, so `redirect_uri` is exact-matched (OAuth 2.1) — this prevents auth-code interception via an attacker-chosen redirect. Set it to `false` only for local development. The server grants only the scopes in `allowedScopes` (default: the OpenID scopes). Confidential clients (`token_endpoint_auth_method: client_secret_basic`/`client_secret_post`) are authenticated with a constant-time `client_secret` check on both the code-exchange and refresh grants (Basic header or body param); a refresh token issued to one is refused where its runtime registration is not known (after a restart, or on another instance; see `configure-auth.md`). A CIMD client whose document declares `private_key_jwt` is authenticated on both grants by a client assertion (RFC 7523) signed with a key from its `jwks` / `jwks_uri` (see `configure-auth.md`).

> **Public origin (security):** pin `FRONTMCP_PUBLIC_URL` in production. The issuer / resource / OAuth-discovery URLs and the transparent expected audience derive from it rather than from request headers; `X-Forwarded-Host`/`X-Forwarded-Proto` are ignored unless `FRONTMCP_TRUST_PROXY=1` (a trusted proxy that strips client-supplied forwarded headers), and even then `X-Forwarded-Proto` counts only when it is `http` or `https`, and `X-Forwarded-Host` only when it holds none of `/ ? # @ \` or whitespace; otherwise the request's own scheme and `Host` are used. The Web fetch handler (`createFetchHandler`, Workers) takes the address from the request URL, never from a `Host` header that disagrees with it.

**Progressive / incremental authorization** (opt-in via `incrementalAuth`): when enabled, the minted token carries an `authorized_apps` claim and a `tools/call` for an app NOT in that claim resolves to a `CallToolResult` with `isError: true`, a text that tells the model what to ask the user (`Authorize slack to use slack:send_message: <authUrl>`), and `_meta.code === 'AUTHORIZATION_REQUIRED'` (fields: `app`, `tool`, `authUrl`, `requiredScopes` — the scopes the tool's `authProviders` ask for, omitted when none — and `signInRequired: true` instead of `authUrl` on a stateless session). A client that declared URL-mode elicitation with an absolute `authUrl` is asked to open it instead (`-32042` on 2025-11-25, an `input_required` result with the input request `authorize-<app>` on 2026-07-28). The client declares the initial grant on `/oauth/authorize?…&apps=crm` (omit `apps` to grant all apps) and expands it later by **following the `authUrl` from the failed call** — that URL carries a framework-signed, single-use `ticket` naming the target app and the prior grant, and the new token's claim is the **union** of the prior apps plus the target (the user identity — `sub`, `email` and `name`, which the ticket carries sealed — and already-granted apps are preserved; the upstream tokens of the grant stay server-side and are readable with the new token too, unless the user or tenant who signs in at the link is another one). A sign-in through the provider picker (apps with their own `auth`, or `auth.providers`) grants the same apps except those whose own provider the user skipped or declined; those are authorized later through `authUrl`. Do NOT hand-assemble `…&mode=incremental&app=slack`: since 1.7.2 (GHSA-2c4g-9c8x-6m8g) an authorize without a valid ticket is an ordinary login and runs the full credential gate, and `/oauth/callback` ignores an `incremental=true` parameter entirely. In `remote` mode the `authUrl` signs the user in at the identity provider, in every browser, and `requireSignIn: false` has no effect. In `local` mode it adds the app without a sign-in in the browser that signed this user in; elsewhere `incrementalAuth.requireSignIn` (true by default since 2.0) shows the sign-in page and runs the configured login. With `requireSignIn: false` whoever opens it first, within its 5 minutes, adds the app without signing in, and the server says so in a startup warning. In `local` mode a link leads to no provider: with `auth.providers`, `this.orchestration.getToken()` fails with `TOKEN_NOT_AVAILABLE` for the new token until the user signs in again from the client and links the provider. A sign-in adds the app only when the user who signed in is the user the link was made for; anyone else gets an error page and no code, and the link stays used. In local mode a link for a user that a provider named is refused, as the sign-in page cannot sign that user in. For an access token that 1.15.5 or later issued before an upgrade to 2.0, the link asks for an ordinary sign-in. Single use is enforced with a conditional write against the configured session storage, so a **multi-instance deployment needs shared storage** (Redis, or any adapter supporting `ifNotExists`) for that guarantee to hold across instances; a server on a token storage without conditional writes (Cloudflare KV) does not start (since 2.0), unless `clientAssertions: { allowPerInstanceReplay: true }` accepts that each instance keeps a record of its own. The claim covers every entry of an app (BC2-254): `resources/read`, `resources/subscribe`, `prompts/get` and `frontmcp/skills/load` of an app not in it answer `AUTHORIZATION_REQUIRED` with the same `authUrl`, a completion has no values, its jobs answer `JOB_NOT_AUTHORIZED` and their runs as unknown ones, its events `Forbidden`, the messages of its channels are not sent, and its skills are left out of the skill lists and search. `tools/list`, `resources/list` and `prompts/list` keep listing them, and an entry `@FrontMcp` declares outside every app, a job tool such as `list_jobs` and an agent's own tool need no grant. A resource, prompt or skill that several apps have needs the grant of any one of them; a job, event or channel that several apps declare with one class needs that of the app that declares it last, whose providers it runs with. Without an `incrementalAuth` block, no claim is minted and there is **no** app-level gating (allow-all preserved). `incrementalAuth.allowSkip: false` stops a sign-in through the provider picker from leaving an app with its own `auth` for later: its provider is shown checked and required, and leaving it out or declining it refuses the sign-in. `incrementalAuth.showAllAppsAtOnce: false` makes the provider picker ask one provider per page (Continue, Skip, Back), with the same checks on every step, and the last step finishes the sign-in. `consent` (tool-level) and `incrementalAuth` (app-level) are independent.

To collect and verify your own credentials, add a declarative `login` (custom page fields / title / subject strategy) and an `authenticate(input, ctx)` verifier that returns `{ ok: true, sub?, claims? }` (custom claims are embedded in the token; reserved claims are stripped, and with `future: { reservedClaims: true }` so are `gty`, `idtyp`, `client_id`, `azp`, `cid` and `appid`, which FrontMCP reads to tell a person from a machine) or `{ ok: false, message }` (re-renders the login page; no code issued). Both are optional and default to the built-in email login. See `configure-auth.md` for a full example.

To orchestrate **multiple upstream OAuth providers** (GitHub, Slack, Jira, …) declare a `providers` array — FrontMCP federates them at `/oauth/authorize`, refuses to mint a JWT until `federatedAuth.minProviders` (default `1`) are linked, stores each provider's tokens encrypted server-side, and exposes them to tools via `this.orchestration.getToken(id)`:

```typescript
auth: {
  mode: 'local',
  providers: [
    { id: 'github', authorizeUrl: '…', tokenUrl: '…', clientId: '…', scopes: ['repo'] },
    { id: 'slack', authorizeUrl: '…', tokenUrl: '…', clientId: '…' },
  ],
  federatedAuth: { minProviders: 1, requiredProviders: ['github'] }, // no JWT until linked
}
```

`federatedAuth.minProviders` or `requiredProviders` with no provider to link (no `providers` and no app with its own `auth`) makes `/oauth/authorize` show an error page instead of signing the user in. See `configure-auth.md` → "Multi-provider orchestration" for the full provider schema and the `this.orchestration` tool API.

**Use when:** Standalone servers with full auth control, development with local OAuth, orchestrating several upstream OAuth providers behind one MCP server.

## Remote Mode

FrontMCP runs a local OAuth 2.1 server that **proxies user authentication to one
mandatory upstream IdP**. `GET /oauth/authorize` redirects **straight to the
upstream IdP** — there is no FrontMCP login page and no provider-selection page.
After the IdP returns to `/oauth/provider/{id}/callback`, FrontMCP exchanges the
code, stores the upstream tokens encrypted (server-side), derives the session
identity (`sub`/`email`/`name`) from the **upstream user**, and mints its own
session token, signed with HS256 and `JWT_SECRET`, or with `local.signKey` when
set. Tools read the upstream token via
`this.orchestration.getToken('<provider-id>')`.

```typescript
auth: {
  mode: 'remote',
  provider: 'https://auth.example.com',
  clientId: 'my-client-id', // pre-registered (or omit it and set providerConfig.dcrEnabled)
  clientSecret: process.env.AUTH_SECRET,
  scopes: ['openid', 'profile', 'email'],
  tokenStorage: { redis: { host: process.env['REDIS_HOST'] ?? 'localhost', port: 6379 } },
  // The provider id defaults to the `provider` hostname; pin a stable id (and/or
  // override non-standard endpoints) with providerConfig:
  providerConfig: { id: 'idp' },
}
```

The endpoints `providerConfig.{authEndpoint,tokenEndpoint,userInfoEndpoint,jwksUri}`
does not set are read from the provider's RFC 8414 or OpenID metadata at startup
(the document whose `issuer` is `provider`); startup fails without one (BC2-024).
With all four set, nothing is fetched. `providerConfig.discoveryEnabled: false`
derives them from `provider` with the standard OIDC paths (`/authorize`,
`/token`, `/userinfo`, `/.well-known/jwks.json`) instead, as 1.x did.
The code exchange and the refresh at the token endpoint follow no redirect (a
redirect answers `provider_error`), and the userinfo request follows one only
within its origin, so set these to the provider's final addresses. Up to 1.13
they followed every redirect.

FrontMCP's token takes the provider's `sub`, `email` and `name`, and from 2.0
its `auth_time`, when the user signed in there. Other claims of its id_token or
userinfo (a tenant, groups, roles) are added only when
`providerConfig.forwardClaims` lists them (since 1.15.2): `['tenant']` adds a
claim under its own name, `{ roles: 'idp_roles' }` under another, which
`authorities.claimsMapping` can then read. A claim FrontMCP sets itself (`sub`,
`iss`, `aud`, `exp`, `scope`, `roles`, …) is never overwritten. Without the
option no other claim is added (2.0 keeps this default, so identity-provider
data stays out of FrontMCP's tokens), and a debug line names the option.

**Client approval:** the IdP signs the user in under FrontMCP's own `clientId`, so
its screen (if it shows one) names FrontMCP, not the MCP client. Before a code goes
to an MCP client the operator did not list, FrontMCP shows its own approval page
once the IdP returns: the client's name, the host its code returns to, the host of
its client ID metadata document, and "Not listed by this server". Approve sends
the code to the client; Deny sends it `error=access_denied`. The approval is kept
per user (and tenant, with `auth.tenant`), client and host the code returns to (in
`tokenStorage`) while `consent.rememberConsent` holds (the default), so each user is
asked once for the three; every loopback address counts as one host. With
`consent.enabled` the tool consent screen is the approval. List the clients you know by their metadata
document URL in `cimd.trustedClientIds` to skip the page for them. A client
registered through `/oauth/register` can't be listed: its users approve it once.
Up to 1.13 remote mode sent any client its code right after the IdP's sign-in.

```typescript
auth: {
  mode: 'remote',
  provider: 'https://auth.example.com',
  clientId: 'my-client-id',
  cimd: { trustedClientIds: ['https://app.example.com/oauth/client.json'] },
}
```

> **MCP client registration:** `requireRegisteredClients` defaults to `true` in remote mode too (it was `false` in 1.8.2 and earlier). Without `dcr`, FrontMCP's own `/oauth/register` is on in development only, for loopback redirect URIs, so a production remote server with the defaults admits only MCP clients that use a CIMD client-id URL; an unregistered plain `client_id` gets a 400 `Unknown client_id` page. Since 2.0 remote mode takes the same `dcr` block as local mode, the registration policy for production: `enabled: true`, `allowedRedirectUris` (exact or `*` glob), `initialAccessToken` (RFC 7591 §3, a `Bearer` on every registration), pre-registered `clients`, `maxDynamicClients`, and `rateLimit: { maxRequests, windowMs }` (registrations per client IP, 429 with `Retry-After` past it, counted in the `throttle` storage when there is one). Or migrate clients to CIMD, or set `requireRegisteredClients: false` for local development only (an unregistered client's `redirect_uri` can't be checked).

````typescript
auth: {
  mode: 'remote',
  provider: 'https://idp.example.com',
  clientId: process.env.IDP_CLIENT_ID,
  dcr: {
    enabled: true,
    allowedRedirectUris: ['https://claude.ai/api/mcp/auth_callback', 'http://127.0.0.1:*/callback'],
    initialAccessToken: process.env.DCR_INITIAL_ACCESS_TOKEN,
    rateLimit: { maxRequests: 10, windowMs: 60_000 },
  },
}
``` FrontMCP grants only the scopes in `allowedScopes` (default: the OpenID scopes), unrelated to `scopes` (what it asks the IdP for).

Upstream tokens are renewed with the provider's refresh token once expired (or
within `refresh.skewSeconds`, default 60; `refresh.enabled: false` turns it off),
and move to the new token when the client refreshes FrontMCP's own. The IdP
controls only the upstream tokens' lifetime: FrontMCP's own access token lasts an
hour and its refresh token 30 days (rotated on each use), up to 90 days after the
sign-in, when the client signs in again.

Stored upstream tokens are bound to the authorization server that issued them: the
provider's `issuer`, or its token endpoint when it has none. Under another `issuer`
(or, without one, another token endpoint), a provider's stored tokens are no longer
used or renewed: the user's next request deletes them, and the user authorizes that
provider again. Replace all instances that share a `tokenStorage` at once when you
change an issuer, as each deletes the tokens of the other's. Tokens stored up to 1.12.2 name no issuer: they
are bound to the provider's issuer when they are next renewed, so don't change an
`issuer` in the same deploy as the upgrade.

**Dynamic client registration** (`providerConfig.dcrEnabled`): without a `clientId`,
FrontMCP registers itself with the provider (RFC 7591) at startup and signs in
with that client. It registers at `providerConfig.registrationEndpoint`, or at the
`registration_endpoint` of the provider's metadata
(`/.well-known/oauth-authorization-server`, then `/.well-known/openid-configuration`,
whose `issuer` must be `provider`). The provider must allow open registration (no
initial access token). The redirect URI it registers is
`<public address>/oauth/provider/<id>/callback`, so set `FRONTMCP_PUBLIC_URL` (or `local.issuer`) to your public URL.
With a persistent `tokenStorage` the client is kept there (secret encrypted with
`JWT_SECRET`) and every instance and restart reuses it; with memory storage the
server registers again on each start. A refused or failed registration fails
startup with `UPSTREAM_CLIENT_REGISTRATION_FAILED`. A set `clientId` wins over `dcrEnabled`.

```typescript
auth: {
  mode: 'remote',
  provider: 'https://auth.example.com',
  scopes: ['openid', 'profile', 'email'],
  local: { issuer: 'https://mcp.example.com' },
  tokenStorage: { redis: { host: process.env['REDIS_HOST'] ?? 'localhost', port: 6379 } },
  providerConfig: { dcrEnabled: true },
}
````

**Use when:** Enterprise deployments delegating user authentication to a single
centralized IdP that may not support DCR, while keeping FrontMCP-issued sessions,
upstream-token access in tools, and an optional consent layer.

## Comparison Table

| Feature                  | Public                     | Static               | Transparent     | Local                            | Remote                           |
| ------------------------ | -------------------------- | -------------------- | --------------- | -------------------------------- | -------------------------------- |
| Token issuance           | Anonymous JWT              | None (opaque secret) | None (upstream) | Self-signed                      | Self-signed                      |
| Signing                  | `JWT_SECRET`, or `signKey` | n/a                  | Upstream JWKS   | `JWT_SECRET`, or `local.signKey` | `JWT_SECRET`, or `local.signKey` |
| Session-token refresh    | No                         | No                   | No              | Yes                              | Yes                              |
| Upstream-token refresh   | n/a                        | n/a                  | n/a             | On demand (`refresh`)            | On demand (`refresh`)            |
| Identity source          | Anonymous                  | Configured token     | Upstream token  | Login form / `authenticate()`    | Upstream IdP user                |
| PKCE support             | No                         | No                   | No              | Yes                              | Yes                              |
| Token persistence        | n/a                        | n/a                  | n/a             | memory / sqlite / redis          | memory / sqlite / redis          |
| Consent (tool selection) | No                         | No                   | No              | Optional (screen + enforcement)  | Optional (screen + enforcement)  |
| Upstream OAuth providers | No                         | No                   | No              | 0..N (declared `providers[]`)    | Exactly 1 (mandatory)            |

> "Remote" still issues its own session token to the MCP client, signed with HS256 and `JWT_SECRET`, or with `local.signKey` when set; it delegates **user authentication** to a single upstream IdP rather than delegating token signing. `GET /oauth/authorize` redirects straight to that IdP (no in-tree login page), FrontMCP asks the user to approve a client it does not list when the IdP returns, and tools read the upstream token via `this.orchestration.getToken(id)`.

## Examples

| Example                                                                                                        | Level        | Description                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`local-minimal`](../examples/configure-auth-modes/local-minimal.md)                                           | Basic        | Stand up the built-in local OAuth 2.1 server with the minimum configuration: HS256 signing via JWT_SECRET and in-memory token storage.                                                                      |
| [`local-self-signed-tokens`](../examples/configure-auth-modes/local-self-signed-tokens.md)                     | Intermediate | Configure a local-mode server that signs its own HS256 JWTs and persists auth state across restarts with SQLite or Redis.                                                                                   |
| [`local-single-operator`](../examples/configure-auth-modes/local-single-operator.md)                           | Basic        | Run local mode for a single operator (e.g. Claude Code) by skipping the email prompt and minting a stable anonymous subject.                                                                                |
| [`local-consent-enforcement`](../examples/configure-auth-modes/local-consent-enforcement.md)                   | Intermediate | Enable consent in local mode to render a tool-selection screen at login and enforce the chosen tools at call time, keeping essential tools always available via excludedTools.                              |
| [`local-behind-tunnel`](../examples/configure-auth-modes/local-behind-tunnel.md)                               | Intermediate | Expose a local-mode server through a tunnel or TLS proxy by aligning the token issuer with the public URL clients actually reach.                                                                           |
| [`local-multi-provider-orchestration`](../examples/configure-auth-modes/local-multi-provider-orchestration.md) | Advanced     | Orchestrate multiple upstream OAuth providers (GitHub + Slack) in local mode, gate the JWT until they are linked, and read downstream tokens in tools via this.orchestration.                               |
| [`local-dcr-control`](../examples/configure-auth-modes/local-dcr-control.md)                                   | Intermediate | Lock down the built-in Dynamic Client Registration endpoint with the auth.dcr control surface: disable open registration, allowlist redirect URIs and client ids, and seed a pre-registered trusted client. |
| [`remote-enterprise-oauth`](../examples/configure-auth-modes/remote-enterprise-oauth.md)                       | Advanced     | Proxy authentication to one mandatory upstream IdP, mint a FrontMCP session, and read the upstream token in tools.                                                                                          |
| [`transparent-jwt-validation`](../examples/configure-auth-modes/transparent-jwt-validation.md)                 | Basic        | Validate externally-issued JWTs without managing token lifecycle on the server.                                                                                                                             |

> See all examples in [`examples/configure-auth-modes/`](../examples/configure-auth-modes/)
