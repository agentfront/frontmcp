---
name: configure-auth
description: Set up authentication modes, credential vault, and OAuth flows for FrontMCP servers
---

# Configure Authentication for FrontMCP

This skill covers setting up authentication in a FrontMCP server. FrontMCP supports four auth modes, each suited to different deployment scenarios. All authentication logic lives in the `@frontmcp/auth` library.

## When to Use This Skill

### Must Use

- Adding authentication to a new FrontMCP server for the first time
- Switching between auth modes (e.g., moving from `public` to `remote` for production)
- Configuring the credential vault to access downstream APIs on behalf of authenticated users

### Recommended

- Setting up multi-app auth where different `@App` instances need different security postures
- Configuring OAuth local dev flow for development against `remote` or `transparent` modes
- Adding audience validation or session TTL tuning to an existing auth setup

### Skip When

- You need to manage session storage backends (Redis, Upstash) -- use `configure-session` instead
- You are building a plugin that extends auth context -- use `create-plugin` instead

> **Decision:** Use this skill whenever you need to choose, configure, or change the authentication mode on a FrontMCP server.

## Auth Modes Overview

| Mode          | Use Case                                   | Token Issuer        |
| ------------- | ------------------------------------------ | ------------------- |
| `public`      | Open access with optional scoping          | None                |
| `transparent` | Validate externally-issued JWTs            | External provider   |
| `local`       | Server signs its own tokens                | The FrontMCP server |
| `remote`      | Full OAuth 2.1 flow with external provider | External provider   |

## Mode 1: Public

Public mode allows all connections without authentication. Use this for development or open APIs where access control is handled elsewhere.

```typescript
@App({
  auth: {
    mode: 'public',
    sessionTtl: 3600,
    anonymousScopes: ['read'],
  },
})
class MyApp {}
```

- `sessionTtl` -- lifetime in seconds (a positive whole number, default 3600) of the anonymous tokens `/oauth/token` issues (`expires_in` and `exp`), and of the anonymous session id a client resumes its session with (`mcp-session-id`, or the legacy SSE `?sessionId=`): a request under an older id is answered as an unknown session (`404`), and the client initializes a new one. Raise it for clients that keep one session for longer. Up to 1.12.2 session ids did not expire.
- `anonymousScopes` -- scopes granted to all unauthenticated clients (`this.auth.scopes`).
- `publicAccess` -- `{ tools, prompts, resources, rateLimit }`: the tools and prompts an anonymous caller may list and call (`'all'` by default), the resources it may list, read and subscribe to (by URI, URI template or name; left out, `'all'` when `tools` is `'all'` and none when `tools` is a list), others answering `PUBLIC_ACCESS_DENIED`, and its calls and reads per IP per minute (default 60).

## Mode 2: Transparent

Transparent mode validates JWTs issued by an external provider without initiating an OAuth flow. The server fetches the provider's JWKS to verify token signatures.

```typescript
@App({
  auth: {
    mode: 'transparent',
    provider: 'https://auth.example.com',
    expectedAudience: 'my-api',
  },
})
class MyApp {}
```

- `provider` -- the authorization server URL. FrontMCP fetches JWKS from `{provider}/.well-known/jwks.json`.
- JWKS, discovery and CIMD client-id fetches are SSRF-guarded: a host that is, or resolves to, a loopback, private, link-local or cloud-metadata address is refused in any IPv4 or IPv6 spelling (IPv4-mapped, -translated, -compatible, NAT64 and 6to4 forms included; the local-use NAT64 prefix `64:ff9b:1::/48` is refused outright), every redirect hop is re-checked, and an opaque (status-0) redirect is refused. On Node.js each fetch connects only to the addresses the check approved, so a second DNS answer is never used (up to 1.12.2 the fetch resolved the name again); on a Worker or in a browser, which have no lookup hook, the check covers the name's answer at check time. When `fetch` has a dispatcher of its own (one set with undici's `setGlobalDispatcher`, such as a proxy or an `Agent` with a SOCKS connector or a CA, or `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY` or `HTTP_PROXY`), the fetches go through it as before, and a warning says once that pinning needs Node's default dispatcher. A `localhost` IdP is allowed outside production.
- `expectedAudience` -- the `aud` claim value that tokens must contain. Supported in **transparent, local, AND remote** modes (it lives on the shared/orchestrated auth options), so set it wherever FrontMCP verifies bearer tokens — not transparent-only. In transparent mode without it, the audience is `FRONTMCP_PUBLIC_URL`, else the request's address when its host is listed in `security.dnsRebindingProtection.allowedHosts` (or `FRONTMCP_ALLOWED_HOSTS`) and the protection is on, as long as those name one host: a transparent server whose allowed hosts name several (ports and loopback names left out) needs `expectedAudience` or `FRONTMCP_PUBLIC_URL` to start (`TRANSPARENT_AUDIENCE_REQUIRED`, BC2-212); with none of them a production deployment on Vercel takes the address Vercel names (`deploy-to-vercel.md`), and any other server accepts tokens carrying an `aud` only for its loopback address on `http.port` when `NODE_ENV` is `development` or `test`, and refuses them otherwise. `audienceFromRequestHost: true` restores the 1.12 check against the request's `Host`, for migrating only (startup warning). Up to 1.12 the request's `Host` decided it.
- `allowAnonymous` (default `false`) -- when `true`, requests without a token get an anonymous session (scoped by `anonymousScopes`, default `['anonymous']`) instead of a 401.
- `resourceMetadata` (default: unset) -- tells clients how to sign in at the provider, in the protected resource metadata (`/.well-known/oauth-protected-resource`) beside `authorization_servers`. `clientId` is published as `client_id`: the client id to use at the provider, or `true` for `auth.clientId` (a startup warning when that is unset). `audience` is published as `audience`: the audience to request tokens for, or `true` for the one the token check accepts (`expectedAudience`, its first entry that is not empty for a list; else the server's address from `FRONTMCP_PUBLIC_URL` or an allowed host, as above; nothing when none is configured in production). A client reads the provider's endpoints from its metadata, at `authorization_servers[0]`. Up to 1.13.1 the document carried neither field.

```typescript
auth: {
  mode: 'transparent',
  provider: 'https://tenant.auth0.com/',
  clientId: 'lens-cli', // a public client registered at the provider
  expectedAudience: 'https://api.lens.example',
  resourceMetadata: { clientId: true, audience: true },
}
// GET /.well-known/oauth-protected-resource
// { "resource": "...", "authorization_servers": ["https://tenant.auth0.com/"], "bearer_methods_supported": ["header"],
//   "client_id": "lens-cli", "audience": "https://api.lens.example" }
```

Use transparent mode when clients already have tokens from your identity provider and the server only needs to verify them.

### Workload tokens in transparent mode

A transparent server runs no Workload Authorization Grant code (`assertionGrants` is a config error here): when the upstream authorization server accepts WAGs, the agent redeems its grant there and calls this server with the upstream's access token, which is verified like any other. When the upstream's metadata lists `urn:ietf:params:oauth:grant-profile:wag` in `authorization_grant_profiles_supported`, the server logs one info line, on the first metadata fetch it makes to find the upstream's keys (none when the keys are at `{provider}/.well-known/jwks.json`); startup makes no request for it.

Such a token is a `person` principal unless `auth.principal` says otherwise. Mark it a `machine` from a claim the upstream sets itself on the tokens it issues for workloads, such as its client or service-account claim, and never from one it copies from the grant (`platform`, `gty`, `agent_id`), which the platform chooses. A `gty` naming the WAG profile marks a machine only on a token this server issued, so an upstream token carrying it stays a person.

```typescript
import type { PrincipalResolver } from '@frontmcp/sdk';

/** Marks as machines the tokens that carry `claim`, set by the upstream itself; others keep the detected principal. */
function workloadPrincipal(claim: string): PrincipalResolver {
  return (claims) => {
    const value = claims[claim];
    return typeof value === 'string' && value !== '' ? { kind: 'machine' } : undefined;
  };
}

auth: {
  mode: 'transparent',
  provider: 'https://auth.example.com',
  expectedAudience: 'https://mcp.example.com',
  principal: workloadPrincipal('workload_client'),
}
```

Examples, not yet tested against a running provider:

```typescript
// Keycloak: its service-account tokens carry client_id, which its tokens for people do not
principal: workloadPrincipal('client_id'),
// Okta: every token carries cid, so compare it with the app the workloads redeem their grants through
principal: (claims) => (claims['cid'] === process.env.OKTA_WORKLOAD_APP_ID ? { kind: 'machine' } : undefined),
```

What the server keeps per caller outside a verified session (session-scoped `authProvidersVault` credentials, `userId` rate limits) is keyed by the token's `sub`; both add the issuer when it is not `provider` (an `additionalIssuers` issuer), or when the server's apps sign users in in more than one way, and the tenant when `auth.tenant` names one. With `auth.tenant`, a token whose tenant claim is missing, empty, or not a string or number is refused (401) since 2.0 (BC2-218); `tenantRequired: false` serves it without a tenant. An additional issuer places its users only in the tenants `auth.issuerTenants` lists for it (BC2-241), e.g. `issuerTenants: { 'https://partner.example': ['globex'] }`, or a function `(issuer, tenant) => boolean`. List the tenant as `auth.tenant` returns it: for a function that maps the claim, the mapped value. A token of such an issuer that names another tenant is one without a tenant, and the server log says which. A token without an `iss` (`verifyIssuer: false`) has the issuer `''`, for which only a function can name tenants. In remote mode the claim must be in `providerConfig.forwardClaims`, else the server refuses to start. Two providers' agents can share a raw subject (`agent/1`), so the upstream must issue a provider-qualified `sub` for workloads (WAG §4). `authorities.claimsMapping.userId` changes `this.auth.user.sub` and what authorities rules see, not that key, so it does not keep them apart.

## Mode 3: Local

Local mode runs a built-in OAuth 2.1 authorization server and signs its own JWT tokens. This is useful for internal services or environments where an external identity provider is not available.

```typescript
@FrontMcp({
  info: { name: 'internal-api', version: '1.0.0' },
  auth: {
    mode: 'local',
    local: {
      issuer: 'https://mcp.internal.example.com', // optional; auto-derived from request host otherwise
    },
  },
})
class Server {}
```

- `local.issuer` -- the issuer named everywhere (a trailing slash is dropped): discovery's `issuer` and `authorization_servers`, the RFC 9207 `iss` on every authorization response (errors included), and the tokens' `iss`. Without it: `FRONTMCP_PUBLIC_URL` (plus the entry path) when pinned, else the `FRONTMCP_PUBLIC_HOST` boot-time issuer (`http://<host>:<port>`), else the request's origin -- the same on the Node server and under `createFetchHandler()`. The server answers `/.well-known/oauth-authorization-server` where the issuer leads a client (RFC 8414), also when `local.issuer` leaves out the entry path (since 2.0; before, such a server answered 404 there), and `jwks_uri` has the entry path in it then. An app with its own sign-in (`splitByApp`) keeps its path in its `local.issuer`.
- `local.signKey` -- the key tokens are signed with in place of `JWT_SECRET`. An RSA, EC (P-256/384/521) or Ed25519 **private JWK** signs with its `alg` (default RS256, ES256/384/512 by curve, EdDSA), names its `kid` (default: its RFC 7638 thumbprint) in each token, and its public half is published at `/.well-known/jwks.json`, so other services can verify the tokens. A `Uint8Array` or an `oct` JWK is an HMAC key (HS256, or the `oct` key's HS384/HS512; at least as long as the hash) and is never published. A public key, a key with `use: "enc"`, or an alg its key type can't sign with stops the server at startup (`SIGNING_KEY_INVALID`).
- `local.jwks` -- public keys published beside the `signKey` and accepted on verification: keep a retired key's public half here while its tokens expire. It needs an asymmetric `signKey`, and holds public RSA/EC/OKP keys only; anything else stops the server at startup.
- The protected resource metadata's `scopes_supported` is what the mode grants: `allowedScopes` (local/remote), `anonymousScopes` (public), `scopes` (static), `requiredScopes` then `scopes` (transparent), plus `authProviders` scopes outside local/remote mode.
- An MCP 2026-07-28 request has no session: anonymous and static-key callers get none minted, so `MCP_SESSION_SECRET` is needed only for session clients; `this.context.verifiedSessionId` is `undefined` there.
- A session client's `mcp-session-id` (or legacy SSE `?sessionId=`) is served only when `session:verify` verified it: in `public`, `static` and anonymous `transparent` mode it must decrypt under `MCP_SESSION_SECRET` with the mode's signature (static: of the token that opened it); in authenticated modes it must also belong to the caller's token. Any other id gets HTTP 404 (`-32000`) and the client re-initializes -- the raw id is never used to look up a transport, since anonymous sessions share an empty token and the id is their only credential. Run every instance with the same `MCP_SESSION_SECRET`; any instance then serves a session another one minted.
- An `initialize` that names an anonymous session's id goes on with that session while it is open (held by the server it reaches, or kept in the session store), and otherwise gets a new session with a new id: a client reads `mcp-session-id` from the answer to each `initialize`. `GET /sse` with the id of a session that is not open gets `404`. **Since 2.0**.

Without `local.signKey`, token signing uses **HS256, a symmetric secret** read from the `JWT_SECRET` environment variable, and `/.well-known/jwks.json` serves an empty key set (`{ "keys": [] }`): an HMAC secret is never published. Generate a stable secret (`JWT_SECRET=$(openssl rand -hex 32)`); if it is unset, FrontMCP falls back to a random per-process secret and all tokens are invalidated on restart. `JWT_SECRET` stays required in production even with a `signKey`: it also encrypts stored upstream tokens and signs the sign-in and incremental-auth state.

Key local-mode options:

- `tokenStorage` -- where authorization codes / refresh tokens / federated sessions persist, and where the use of connect links, "authorize this app" links and client assertions is recorded, which work once. In local and remote mode the server does not start on a storage without a conditional write (Cloudflare KV, or an adapter without `ifNotExists`), unless `clientAssertions: { allowPerInstanceReplay: true }` accepts one use per instance (since 2.0). Defaults to `'memory'` (lost on restart). Use `{ sqlite: { path } }` for single-node persistence or `{ redis: { ... } }` for multi-instance. This is honored in local mode. Two servers on one store get a `keyPrefix` (Redis) or a database file (SQLite) each; all instances of one server share the store and have the same `info.name`, which these records carry. A federated session, which holds the tokens of the providers already linked during a multi-provider sign-in, is stored encrypted with the `JWT_SECRET`, as the upstream tokens are once the sign-in completes; up to 1.12.2 it was stored as plain JSON, and such a record is still read, and stored encrypted at its next update. Each authorization code, pending authorization and refresh token is kept in a row named by a keyed hash of the value, `oauth:<type>:<HMAC-SHA256(k, value)>`, never by the value: storage encryption (`sqlite.encryption`) seals values, not keys, and so a listing of the keys (the SQLite file, a Redis `SCAN`, a backup) shows no code or token. The value of a row holds no code or refresh token either, encrypted or not: a code row keeps the family of the refresh token issued for it, and a refresh token row not the token it replaced. `k` is derived with HKDF-SHA256 from the SQLite `encryption.secret` when the storage has one, else from `JWT_SECRET`; with neither (development only: production requires `JWT_SECRET` in local and remote mode), the names are hashed under a fixed key, and still stay the same across restarts. Changing that secret renames the rows, so the refresh tokens stored before it are not found and their users sign in again. Up to 1.13 the rows were named by the value; see [Upgrading to 1.14](#upgrading-to-114).
- `requireEmail` (default `true`) -- when `false`, the login callback mints a code without prompting for an email, deriving a stable `sub` from `anonymousSubject` (default `'local-operator'`). Use for single-operator setups (e.g. Claude Code).
- `consent` -- enables an **interactive tool-selection screen** during login AND **call-time enforcement**. When `consent.enabled` is `true`, `/oauth/callback` renders a consent screen (after authentication) listing the available tools; the user's checked tools are GET-submitted back to `/oauth/callback`, embedded in the token's `consent` claim, and enforced on every `tools/call` — a call to an unselected tool is answered with an `isError: true` result whose `_meta.code` is `TOOL_NOT_CONSENTED`. Honored flags: `groupByApp` (default `true`), `showDescriptions` (default `true`), `allowSelectAll` (default `true`), `requireSelection` (default `true` — rejects an empty submit), `customMessage`, `rememberConsent` (default `true`), `excludedTools` (never offered, always available), `defaultSelectedTools` (pre-checked). Federated logins show the screen after the last provider links. Tokens minted without consent (disabled, or via the test factory) carry no claim and stay all-tools-allowed. `rememberConsent` persists each user's selection per client and host the client's code returns to (keyed by `consent:{userSub}:{host}:{clientId}`, sharing the configured `tokenStorage` backend; every loopback address counts as one host; a user with a tenant (`auth.tenant`) is keyed by tenant and subject; a user the provider names from another issuer than its own, such as one of `providerConfig.additionalIssuers`, is keyed by issuer and subject, and so is every user of a server whose apps sign users in in more than one way, since they may share the storage) and reuses it on the next login: the screen is skipped when no new tool appeared, or re-shown pre-filled when a NEW tool was added (a newly-added tool is never silently granted). Set `rememberConsent: false` to always re-show the screen. In remote mode the screen also approves the client (see the Remote Mode section of `configure-auth-modes.md`), and `rememberConsent` keeps that approval too. An agent is offered as its `invoke_<agent>` tool. The tools declared inside an `@Agent` and its nested agents are never offered, and the consent given to the agent covers them; the other agents and server tools an agent calls (`swarm`, `execution.inheritParentTools`) are offered and need their own consent.
- `login` -- customize the built-in login page: `title` / `subtitle` / `logoUri`, declarative `fields` (each `{ type: 'text'|'password'|'email'|'select'|'hidden'; label?; required?; placeholder?; options? }`), a full HTML `render(ctx)` override, and a `subject` strategy (`{ fromField, strategy: 'per-session'|'per-account', ignoreCase? }`). Omitting `login` keeps the default email/name page.
- The built-in login, consent, provider-picker, connect and error pages inline their stylesheet and use a system font stack. They load no third-party script, style or font, and their Content-Security-Policy names no third-party host for those (`script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'`), so they render the same with no network beyond the server. The one exception is a logo at an HTTPS URL, such as `login.logoUri`: the policy allows HTTPS images (`img-src 'self' data: https:`), so the browser loads it from its host, and it doesn't show without that network. Up to 1.13.1 they loaded the Tailwind script from jsDelivr (major version only, no `integrity`) and Inter from Google Fonts. A page of your own built with `baseLayout` from `@frontmcp/auth` is styled the same way by default, and `builtInAuthPageHeaders()` sends it the built-in pages' policy (`INLINE_AUTH_PAGE_CSP`), so the two match. A page that needs Tailwind classes the built-in pages don't use, or Inter, sets `baseLayout(..., { inlineStyles: false })` and sends `builtInAuthPageHeaders({ csp: 'cdn' })` (`BUILT_IN_AUTH_PAGE_CSP`, which allows jsDelivr and Google Fonts); `{ csp: false }` leaves the policy to the page. Up to 1.13 these were the other way round: see [Upgrading to 1.14](#upgrading-to-114).
- A `render(ctx)` page gets `clientId`, `clientName`, `logoUri`, `scopes`, `pendingAuthId` (submit it back), `callbackPath` (the form's target), `fields`, `error` and `values` (on a page shown again after a failed `authenticate`), plus `redirectUri` (the client's validated `redirect_uri`), `clientListed` (whether the client is in `dcr.clients` or `cimd.trustedClientIds`) and `formTargets` (its origin as a CSP source, or a native app's scheme). Show the host of `redirectUri` beside the name, and say when the client is not listed: the built-in pages (sign-in, provider picker, consent) show the redirect host, the host of a client ID metadata document URL and "Not listed by this server", and isolate the name in `<bdi>`. `clientName` is the client's CIMD `client_name`, else the `client_name` it registered (DCR, or `clientName` in `dcr.clients`), else its `clientId`, on the first page and on a page shown again; the consent screens name the client the same way. The client sends that name itself, so escape it (`escapeHtml`): FrontMCP cuts it to 64 characters for display, drops control and invisible formatting characters, and falls back to the `clientId` for a name with no letter, digit, punctuation or symbol left (Hangul fillers and blank Braille patterns count as spaces), but leaves HTML as text. Up to 1.13.2 a DCR client was named by its `client_id`, and so was every client on a page shown again and on the consent screens. FrontMCP sends the page no Content-Security-Policy. A page that writes its own must put `ctx.formTargets` in `form-action` beside `'self'`, e.g. `form-action 'self' ${escapeHtml(ctx.formTargets?.join(' ') ?? '')}`: browsers apply `form-action` to the callback's redirect back to the client too, so with `'self'` alone the sign-in succeeds on the server but the browser stays on the page (Chrome's console names the form's own URL, not the redirect). Keep `Referrer-Policy: same-origin`, which FrontMCP sends with the page: under `no-referrer` (a header or `<meta name="referrer">`) the form posts `Origin: null`, which the callback refuses as cross-origin. Up to 1.13.1 the context had no `redirectUri` or `formTargets`.
- The `subject` strategy applies when `authenticate` returns `{ ok: true }` without a `sub`: `per-session` (the default) gives each login a fresh `sub`, and `per-account` hashes the `fromField` value, as it was submitted, into a stable `sub` (a login without that value gets a fresh one). Two values that differ in letter case are two accounts since 2.0 (BC2-242); when `authenticate` takes them for one, as an email often is, set `ignoreCase: true`, which hashes the lower-case form as 1.x did. A verifier with any other rule for what is one account returns `sub`. `anonymousSubject` is only for `requireEmail: false` without `authenticate`. Up to 1.11.2, such a login without a `per-account` value got the `sub` of `anonymousSubject`, the same for every user.
- `authenticate(input, ctx)` -- custom verification run at the login callback **before** a token is minted. `input.fields` carries the submitted login fields (reserved OAuth params excluded); `ctx` is `{ get, fetch, logger, clientId?, clientName? }` (`clientName` as the sign-in page shows it). Return `{ ok: true, sub?, claims? }` to mint a token (custom `claims` are embedded in the JWT; `email` and `name` among them are the token's; reserved claims like `sub`/`iss`/`exp`/`scope` are stripped) or `{ ok: false, message, retryField? }` to re-render the login page with the error (no code issued). When set, the email requirement no longer applies. From 2.0, an email typed in a field of the form is in the token with `email_verified: false` when the verifier returns no `email`, and a submitted `email` or `name` that is no field of the form is not in the token (BC2-536). `this.auth.user.email` is that typed email too, which nobody checked: return the account's own `email` with `email_verified: true`, and have a rule or tool that reads `email` read `claims.email_verified` (`this.auth.claims['email_verified']`) as well, as in [Rules on an email](../../frontmcp-authorities/references/rbac-abac-rebac.md#rules-on-an-email). FrontMCP reads `gty`, `idtyp`, `client_id`, `azp`, `cid` and `appid` to tell a person from a machine, so a verifier that copies claims from elsewhere (an upstream token, say) can make a person's token read as a machine's: `{ ok: true, sub: 'ada', claims: { client_id: 'ada' } }` signs Ada in as a `'machine'`. In 1.x these claims still reach the token, and the first verifier that returns one logs a notice once per process naming them (`auth.authenticate returned the claim "client_id". FrontMCP reads client_id to tell a person from a machine. ...`). `future: { reservedClaims: true }` in `@FrontMcp` drops them from `claims` before the token is issued, so the principal comes only from claims FrontMCP sets, and gives no notice; FrontMCP's own `client_credentials` tokens keep their `gty` and `client:<id>` subject. 2.0 makes that the default; until then, give such claims a name of your own (`upstream_client_id`).
- Failed attempts are limited since 2.0: after 50 within five minutes from one client IP, the next sign-in that `authenticate()` would judge gets a 429 page, and the next request for a client whose `client_secret` was wrong gets a 429 (`too_many_requests`) at `/oauth/token`, both with `Retry-After`. Wrong secrets are counted per client and IP. An attempt counts from its start and is taken back when it succeeds, so one IP has at most 50 open at a time. Each instance counts its own, in memory. Behind a load balancer, set `FRONTMCP_TRUST_PROXY=1`, or all callers share the proxy's count.
- `providers` -- declarative upstream OAuth providers (GitHub, Slack, Jira, …) to orchestrate. When set, FrontMCP federates them at `/oauth/authorize`, stores each provider's tokens **encrypted server-side**, and exposes them to tools via `this.orchestration.getToken(id)`. See [Multi-provider orchestration](#multi-provider-orchestration-providers--federatedauth) below.
- `federatedAuth` -- gates JWT issuance during federated login: `minProviders` (default `1` when `providers` are set — "no JWT until ≥1 linked"), `requiredProviders` (ids that must all be linked), `stateValidation` (`'strict'` default), and `subjectFrom`: `'provider'` (the default since 2.0, BC2-217, without `authenticate`) names the user by the provider account linked at sign-in, `'email'` by the email typed on the sign-in page, as 1.x did. With `minProviders` (at least `1`) or `requiredProviders` set but no provider to link (no `providers` and no app with its own `auth`), `/oauth/authorize` shows an error page instead of signing the user in; up to 1.12.0 these settings were ignored there.
- `incrementalAuth` -- app-level grants and progressive authorization (see [configure-auth-modes](./configure-auth-modes.md)). `allowSkip: false` makes a sign-in through the provider picker link the provider of every app with its own `auth`: the picker shows them checked and required, and the sign-in is refused when one is left out or declined. `showAllAppsAtOnce: false` makes the picker ask one provider per page, in the picker's order: Continue links the provider, Skip leaves it for later, and Back answers the previous step again. Each step is checked server-side (the CSRF token, the `Origin`, and a refusal to skip a provider `allowSkip: false` or `federatedAuth.requiredProviders` requires, or one that leaves fewer than `minProviders` to link), and the answer is kept on the pending authorization. The last step carries the email field, and finishes the sign-in as the one-page picker does. A custom `ui.federated` page gets the step in `extras.step` (see `frontmcp-auth-ui`). `requireSignIn` (true by default since 2.0, BC2-219) makes opening an "authorize this app" link ask for a sign-in as the user it was made for, unless it is opened in the browser that signed that user in; a link works only for the client whose session got it, and `requireSignIn: false` adds the app without a sign-in, as 1.x did. In `remote` mode the link always signs the user in at the provider, and `requireSignIn: false` has no effect (see [configure-auth-modes](./configure-auth-modes.md)).
- `dcr` -- declarative control surface for the built-in Dynamic Client Registration endpoint (`POST /oauth/register`) and the `/oauth/authorize` client allowlist. All fields optional; omitting `dcr` preserves today's behavior (DCR on in dev, off in prod). See [Dynamic Client Registration](#dynamic-client-registration-dcr) below.
- `anonymousScopes` (default `['anonymous']`) -- scopes assigned to anonymous sessions (used when `allowDefaultPublic` lets an unauthenticated request through).
- `allowDefaultPublic` (default `false`) -- when `true`, requests without a token are allowed through as anonymous instead of being rejected with a 401. Keep `false` to require auth on every request.
- `expectedAudience` -- the `aud` claim value tokens must carry. Also valid in local/remote mode (not just transparent); set it when FrontMCP must reject tokens minted for a different audience.
- `requireAudience` (transparent, default `true`) -- refuse a provider token that carries no `aud` claim. Set `false` for an identity provider that issues tokens without one; such tokens are then accepted, whichever service they were issued for, and the server warns at startup. Up to 1.13 the default was `false`.

### Multi-provider orchestration (`providers` + `federatedAuth`)

Declare upstream providers to make multi-provider orchestration a turnkey local default. No JWT is minted until the `minProviders` threshold (and every `requiredProviders` id) is met; linked providers' tokens are read by tools via `this.orchestration`.

```typescript
@FrontMcp({
  info: { name: 'internal-api', version: '1.0.0' },
  auth: {
    mode: 'local',
    providers: [
      {
        id: 'github',
        // `authorizeUrl`/`tokenUrl` are accepted aliases for
        // `authorizationEndpoint`/`tokenEndpoint`.
        authorizeUrl: 'https://github.com/login/oauth/authorize',
        tokenUrl: 'https://github.com/login/oauth/access_token',
        clientId: process.env.GITHUB_CLIENT_ID!,
        clientSecret: process.env.GITHUB_CLIENT_SECRET,
        scopes: ['read:user', 'repo'],
      },
      { id: 'slack', authorizeUrl: '…', tokenUrl: '…', clientId: '…', scopes: ['users:read'] },
    ],
    federatedAuth: { minProviders: 1, requiredProviders: ['github'] },
  },
})
class Server {}
```

`UpstreamProviderOptions` fields: `id` (required; used in `getToken(id)`), `authorizationEndpoint`/`authorizeUrl` (required), `tokenEndpoint`/`tokenUrl` (required), `clientId` (required), `clientSecret?`, `scopes?`, `name?`, `userInfoEndpoint?`, `jwksUri?`, `issuer?`, `additionalIssuers?`. Each provider sends people back to `<public address>/oauth/provider/<id>/callback`: register that URL with it. The public address is `local.issuer`, else `FRONTMCP_PUBLIC_URL`, else, in production on Vercel without `FRONTMCP_PUBLIC_HOST`, the address Vercel names, else `http://<FRONTMCP_PUBLIC_HOST or localhost>:<port>`, and never the request's origin, because the provider must know it beforehand. The entry path is not in it (`/oauth/...` is at the root), but the path of an app with its own sign-in is. Prefer `FRONTMCP_PUBLIC_URL`: the authorize and token endpoints that discovery names follow it too, while with `local.issuer` alone they follow the request's host. In production a server warns at startup when neither of the two is set; on Vercel it logs the address it uses instead. Up to 2.0.0-rc.3 it ignored `FRONTMCP_PUBLIC_URL` and had the entry path in it. Set `verifiesEmail: true` for a provider that checks the addresses of its users and never sends `email_verified`, or its tokens say `email_verified: false` and no rule goes by their `email`.

In production every provider address must be `https:`, or `http:` on a loopback host (from 2.0, BC2-263). Startup refuses another one with `AUTH_CONFIGURATION_ERROR` and names it: the endpoints of `providers`, remote and transparent mode's `provider` and remote mode's `providerConfig` endpoints, and the keys of `skillsConfig.jwt`. `auth` reads no keys from a loopback address in production: with a provider there, set `providerConfig.jwks`. In transparent mode these keys are also what `/.well-known/jwks.json` lists, so the server starts with public keys only there (BC2-549). A remote app with `remoteAuth: { mode: 'oauth' }` asks for no token when its own URL, `tokenUrl` or, without a `tokenUrl`, the `issuer` or the token endpoint it publishes is another one.

A provider's RSA key needs at least 1024 bits to verify a token (from 2.0, BC2-264): a token under a shorter one gets a 401, and the log names the key's length. A key below 2048 bits still verifies, with a warning.

The provider's identity comes from its `id_token` only when it verifies against `jwksUri` with `iss` = the provider's `issuer` (or `additionalIssuers`), `aud` containing `clientId`, and a valid `exp`. A provider with no `issuer` never has its `id_token` used (one IdP key set can sign many tenants' tokens); FrontMCP asks `userInfoEndpoint` instead, and with neither the sign-in fails. A provider that names users through other issuers too (`additionalIssuers` with another issuer, or `verifyIssuer: false`) names a user only through an `id_token` that verifies; when the user would come from `userInfoEndpoint`, which names no issuer, the sign-in fails. With `issuer` set, a callback whose RFC 9207 `iss` names another server gets a 400. Set `issuer` for OIDC providers. Unless the provider says `email_verified: true`, the token that carries its `email` says `email_verified: false`, and so does `/oauth/userinfo`, in remote mode too (from 2.0, BC2-261).

The token FrontMCP issues keeps the provider's `sub`. When a provider named the user, the token also names the issuer that named them in `sub_id`, an RFC 9493 subject identifier: `{ "format": "iss_sub", "iss": "<issuer>", "sub": "<sub>" }`; a user local mode named itself (its login form, `authenticate()`, a subject made from the email) gets `{ "format": "opaque", "id": "<sub>" }`. FrontMCP reads `sub_id` only from a token it signed itself. A user of the server's own issuer (remote mode's `provider`) is still the caller `<sub>`. A user of another issuer (one of `providerConfig.additionalIssuers`, any issuer with `verifyIssuer: false`, or in local mode any provider that named the subject) is that issuer and `<sub>` together: `principalIssuer` on the request, and the issuer in every per-caller key (CodeCall, `this.credentials`, Remember, the cache, idempotency, jobs, tasks, questions and persistent sessions). In a rule of `authorities` it is `user.sub` with the issuer, `issuer-principal:<encoded issuer>:<sub>`, and `user.subject` without it (BC2-240). Such an issuer places its users in the tenants `auth.issuerTenants` lists for it, and in no other (BC2-241). A refreshed token, and one an incremental authorization issues, keeps the issuer; `sub_id` in the claims of `authenticate()` or `forwardClaims` is dropped. A refresh token or code stored by an earlier release names neither. In remote mode it is read as `provider`'s user, unless the provider names users through other issuers too, and then the user signs in again. In local mode with `providers` the user signs in again too, since the grant may hold a provider's user; without `providers` it is used as before. An incremental authorization started with a token whose grant would be refused this way is a full sign-in. An access token issued by an earlier release names no issuer either, so until it expires its user is still the caller `<sub>`. In local mode a provider without `issuer` is named in `sub_id` by its token endpoint, since its `id_token` is never used. What was kept for a user under the bare `<sub>` (`this.credentials`, approvals, Remember and other per-caller state) is not found once they are named by issuer and `<sub>`, and signing in again does not bring it back.

Tools read downstream tokens through the `this.orchestration` context extension (available in `local`/`remote` mode):

```typescript
@Tool({ name: 'github_repos' })
class GitHubReposTool extends ToolContext {
  async execute() {
    if (!this.orchestration.isAuthenticated) return { error: 'not authenticated' };
    const token = await this.orchestration.getToken('github'); // throws if not linked
    const maybe = await this.orchestration.tryGetToken('slack'); // null if skipped
    const res = await fetch('https://api.github.com/user/repos', {
      headers: { Authorization: `Bearer ${token}` },
    });
    return { repos: await res.json() };
  }
}
```

Tokens stay server-side and AES-256-GCM-encrypted at rest — never placed in the JWT or exposed to the model. No login PII is stored (only provider tokens + non-PII provider ids).

### Dynamic Client Registration (`dcr`)

The built-in `POST /oauth/register` (RFC 7591) endpoint lets clients self-register. By default it is **enabled in development and disabled in production** (`NODE_ENV=production` short-circuits it), holds clients in memory (and in a Redis or SQLite `tokenStorage`, see below), and enforces no allowlist. The optional `dcr` block makes that a declarative control surface. **Omitting `dcr` preserves the default behavior exactly.**

```typescript
@FrontMcp({
  info: { name: 'internal-api', version: '1.0.0' },
  auth: {
    mode: 'local',
    dcr: {
      enabled: false, // force off regardless of NODE_ENV (register → 404; metadata omits registration_endpoint)
      allowedRedirectUris: ['https://app.example.com/callback', 'http://localhost:*/callback'], // exact or `*` glob
      allowedClientIds: ['dashboard'], // only these client_ids may use /oauth/authorize
      initialAccessToken: process.env.DCR_INITIAL_ACCESS_TOKEN, // require `Authorization: Bearer <token>` on register
      clients: [
        // pre-registered trusted clients — accepted WITHOUT a DCR round-trip
        { clientId: 'dashboard', redirectUris: ['https://app.example.com/callback'], clientName: 'Internal Dashboard' },
      ],
    },
  },
})
class Server {}
```

`LocalDcrConfig` fields:

- `enabled` -- when `false`, `/oauth/register` responds `404` and `registration_endpoint` is omitted from `/.well-known/oauth-authorization-server`. When unset, defaults to on in dev / off in prod.
- `allowedRedirectUris` -- exact or simple-`*`-glob allowlist. A `redirect_uri` not on it is rejected at **register** (`400 invalid_redirect_uri`) and at **authorize** (error page — the unlisted URI is never redirected to, an open-redirect guard). An empty list permits none (from 2.0, BC2-262); leave the option out for no allowlist.
- `allowedClientIds` -- only these `client_id`s may be used at `/oauth/authorize`; an empty list permits none (from 2.0, BC2-262). CIMD URL client ids are validated by the CIMD layer and are exempt. With it set, `/oauth/register` refuses every registration (`400 access_denied`), since a minted `client_id` is never on it: list the clients in `clients`. Up to 1.11.2, with `clients` set too, it answered `201` with a `client_id` the allowlist then refused.
- `initialAccessToken` -- when set, `/oauth/register` requires a matching `Authorization: Bearer <token>` (constant-time compared); otherwise `401 invalid_token`.
- `clients` -- pre-registered trusted clients (`{ clientId, redirectUris, clientName?, clientSecret?, tokenEndpointAuthMethod?, grantTypes?, responseTypes?, scope? }`) seeded at startup; accepted by the authorize/token flows **without** a DCR round-trip. Lets you disable DCR and still ship known clients. `grantTypes` defaults to `['authorization_code', 'refresh_token']` (it was documented as `['authorization_code']`, which nothing enforced).

What a client declared is enforced, for a registered client (DCR or `clients`) as for a CIMD document (RFC 7591): its `scope` limits the scopes it is granted (a request for others is narrowed, as `allowedScopes` narrows it; a scope taken out of either later leaves an earlier grant at its next refresh, which is refused with `invalid_grant` and ends the grant when none of its scopes is left, so the client signs in again (BC2-551)), and its `grant_types` limit the token endpoint: without `refresh_token` it gets no refresh token and a refresh is refused (`400 unauthorized_client`), and without `authorization_code` a code exchange is refused the same way. A DCR registration or a CIMD document that leaves out `grant_types` gets both grants, and the registration response says so. Up to 1.11.2 none of this was enforced.

With a Redis or SQLite `tokenStorage`, a client registered through `POST /oauth/register` is kept there too (`oauth:client:<client_id>`), so a restart or another instance sharing it authorizes the same `client_id`: ChatGPT and Claude, which register once and keep their `client_id`, go on working without the connector being added again. The record holds the client's metadata and only a SHA-256 digest of a confidential client's `client_secret`. A registration no token was issued to is kept for an hour; after a token grant to the client it is kept for a refresh token's lifetime (30 days), and for another one after each grant. Up to 1.13 every registration was kept for 30 days. Pre-registered `clients` are not written there: they are seeded at every start. With `dcr.enabled` off (or unset in production), the stored clients are not read, so turning DCR off still leaves only `clients` and CIMD clients registered. A stored client is read back only when `POST /oauth/register` would accept it now: its fields have the shape and size a registration has, it names a supported `token_endpoint_auth_method`, the `authorization_code` grant and the `code` response type, and every redirect URI follows the rule in force (on `allowedRedirectUris` when set, else loopback); a row that doesn't is treated as no client, so a registration made under a looser allowlist stops working once the allowlist is tightened. A store that cannot be read finds no client, and one that cannot be written leaves the client known to the process that registered it; both are logged. With the memory `tokenStorage` (the default), clients live in memory as before, and a restart forgets them. Up to 1.13.1 they lived in memory with every `tokenStorage`.

An `@OAuthRegisterHook.Did('registerClient')` hook (`FlowHooksOf('oauth:register')`) reads the accepted registration from `ctx.state.registered` (a `RegisteredClient`: `client_id`, a confidential client's `client_secret`, `redirect_uris`, `grant_types`, ...), to audit or mirror it; it is unset when the registration was refused. Up to 1.13.1 the registration was not in the state.

Refresh tokens are rotated: each refresh returns a new refresh token and refuses the one it replaced. The token issued for an authorization code and every token that replaced it form one family. Presenting a token of the family after it was replaced revokes the whole family (RFC 9700 §4.14.2): the token that replaced it is refused too (`400 invalid_grant`), and the client signs in again. Presenting an authorization code again revokes the family issued from it, also after refreshes. A client that sends two refreshes with one token at the same moment gets one answer with tokens and one `invalid_grant`, and the family goes on: a refresh that found the token live when it first read it leaves the family alone. A refresh that first reads the token after another replaced it ends it, whatever the clocks of the instances say, and so does one whose token's row is gone (a refresh token's value starts with its family). The family of the token issued for a code is known from the code, so presenting the code again ends it even while that token is being issued. Up to 1.13 a replaced token was refused and the token that replaced it kept working, and a code presented again revoked only the first refresh token issued from it.

The refresh tokens of one sign-in end with its grant, 90 days after the sign-in on this server (from 2.0, BC2-229): each lasts 30 days, and one issued near the end only the time that is left. A refresh after that answers `400 invalid_grant` as for any expired token, and the client starts a sign-in, which starts a new grant. Adding an app without a sign-in (`incrementalAuth`) stays in the grant, and its link asks for a sign-in once the grant has ended; a code redeemed after the end answers `400 invalid_grant` too. The tokens name the grant's start in `frontmcp_grant_start`, which only the server writes. When the user signed in is another claim, `auth_time`, read as `this.auth.principal.authTime`, and present only where the server knows it: the sign-in on this server, the earlier `auth_time` `authenticate()` returns among its `claims` (a number of seconds; any other value is replaced), or the `auth_time` of the provider that names the user (remote mode, or a linked provider), without `forwardClaims`. An earlier `auth_time` does not shorten the grant. A refresh token stored by 1.x counts from when it was issued, and its tokens have no `auth_time` until the user signs in again. A client that runs unattended uses `client_credentials` or `assertionGrants`, not a person's refresh token.

A refresh token records how its client authenticates (`token_endpoint_auth_method`): where the client's registration is not known (with the memory `tokenStorage`, after a restart or on another instance), a refresh token issued to a confidential client (`client_secret_basic` / `client_secret_post`) is refused (`400 invalid_client`), and one issued to a public client (`none`) still refreshes. The method is recorded when the authorization starts (on the pending authorization, then the code), so a confidential client's sign-in finished, or code exchanged, on an instance without its registration is refused the same way. A grant issued to a confidential client keeps requiring its credentials, also after its registration changes to `none` (it signs in again). Refresh tokens stored up to 1.12.2 record no method, so for a client the server has no registration for they are refused the same way: the client registers again and signs in. Pre-registered `clients` and CIMD clients are known on every instance, and are not affected. Up to 1.12.2 such a refresh token was redeemed with its `client_id` alone.

A successful registration responds `201 Created`. Client metadata that fails validation responds `400 invalid_client_metadata` (`400 invalid_redirect_uri` for a `redirect_uris` entry that is not a URL), with each field and its problem in `error_description`; up to 1.12.0 it responded `500 server_misconfigured`. A registration is bounded: at most 10 `redirect_uris` of at most 2048 characters each (a longer one answers `400 invalid_redirect_uri`), a `client_name` of at most 256 characters and a `scope` of at most 1024, and at most 10 entries in `grant_types` and `response_types`; metadata fields the server does not know are dropped. Up to 1.13 only the HTTP body limit bounded them, and unknown fields were kept on the request.

`maxDynamicClients` (default `1000`; `0` disables dynamic registration) bounds the clients registered through DCR. A process keeps at most this many in memory. Once full, a registration no token was issued to for an hour makes way for a new one, oldest first; with a Redis or SQLite `tokenStorage` so does the least recently used client, which is read back from the storage when it is needed. A registration that finds no room answers `503 temporarily_unavailable`. With a Redis or SQLite `tokenStorage`, the instances on it accept at most `maxDynamicClients` registrations an hour between them, the same `503` beyond that; a refused registration counts toward no hour, and when the storage cannot take the count, the client is kept by the instance that registered it only, and not written to the storage. Clients read from the storage are held apart, at most `maxDynamicClients` of them. Pre-registered `clients` never count. Up to 1.13 the cap counted the clients each process registered and never freed a slot until a restart. The checks above come first: `404` with registration off, `401` without the initial access token. This `dcr` block governs the **local Authorization Server only** — it is unrelated to the upstream-provider `providerConfig.dcrEnabled` / `registrationEndpoint` fields (which register THIS server against an upstream IdP).

`/oauth/authorize` refuses a `state` or `scope` longer than 4,096 characters with the `400 invalid_request` error page. Clients send far less; up to 1.15.8 any length was kept with the waiting sign-in.

**Client credentials** (`clientCredentials`, RFC 6749 §4.4, from 1.15, in remote mode too from 2.0): an agent acting for itself, with no user, gets a token from `/oauth/token` with `grant_type=client_credentials`. Off by default; with `clientCredentials: true`, only a `dcr.clients` entry that lists `client_credentials` in `grantTypes` may use it, and it authenticates with its `clientSecret` (`client_secret_basic` or `client_secret_post`) or, with `tokenEndpointAuthMethod: 'private_key_jwt'` and `jwks` or `jwksUri`, with a client assertion checked as for CIMD clients below (which needs a configured server address, or a loopback one) (a `private_key_jwt` entry may list only `client_credentials` and the jwt-bearer grant below). Such an entry needs no `redirectUris`. Dynamically registered and CIMD clients can't use the grant.

```typescript
auth: {
  mode: 'local',
  clientCredentials: true,
  allowedScopes: ['reports:read', 'reports:write'],
  dcr: {
    clients: [
      {
        clientId: 'reporting-agent',
        clientSecret: process.env.REPORTING_AGENT_SECRET,
        tokenEndpointAuthMethod: 'client_secret_basic',
        grantTypes: ['client_credentials'],
        scope: 'reports:read reports:write',
      },
    ],
  },
},
```

The token's `sub` is `client:<client id>`, its `client_id` the client id and its `gty` `client_credentials`, so `this.auth.principal` is `{ kind: 'machine', sub: 'client:reporting-agent', clientId: 'reporting-agent', grantType: 'client_credentials' }` and an authorities rule matches it as `user.principal: 'machine'`; `publicAccess` limits anonymous callers only, so it doesn't apply. Everything kept per caller (Remember's user memory, `userId` rate limits, task and job ownership) is keyed by that subject, so an agent never shares a person's state, whatever their ids. The token carries the requested `scope`, or the client's whole `scope` when none is requested, always within `allowedScopes`. A requested scope outside that set is left out, and `scope` in the answer names what was granted; a request with none inside it answers `400 invalid_scope` (from 2.0, BC2-396; before, one scope outside was enough). Its audience is this server (a `resource` naming another answers `400 invalid_target`), it lives an hour or the entry's `accessTokenTtlSeconds` (at most 3600), and no refresh token is issued. A wrong secret, an unknown client or a refused assertion answers `401 invalid_client` (with a `Basic` challenge when the client used the `Authorization` header), a public client or one that didn't list the grant `400 unauthorized_client`, and a server without the option `400 unsupported_grant_type`. Discovery lists `client_credentials` in `grant_types_supported` only when it's on and a client can use it at that address; over HTTP, `server/discover` and `initialize` then announce the extension `io.modelcontextprotocol/oauth-client-credentials` in `capabilities.extensions`, and `io.modelcontextprotocol/enterprise-managed-authorization` when the server redeems ID-JAGs there.

Running such clients (from 2.0):

- **Apps, with `incrementalAuth`:** a client may use the apps its entry lists: `apps: ['reports']`, by app id. Without a list it may use an app whose entries declare scopes (`authProviders: [{ name, scopes }]`) when its token has all of them. The whole app is open to it then, also the entries that declare no scopes: give such a client a list, or keep those entries in another app. It gets no other app: the call is refused, without a sign-in page, since a client has nobody to sign in. A token ends when its app leaves the list.
- **Several instances:** a client with a key gets one token for each assertion, so all instances have to see which ones were used. With such an entry, a `serverless` or `distributed` server without a persistent `tokenStorage` does not start, and neither does one on a storage without a conditional write (Cloudflare KV) (BC2-399). Set a `tokenStorage` that all instances share, such as Redis. `clientAssertions: { allowPerInstanceReplay: true }` accepts one use per instance instead.
- **Replace a secret:** set `clientSecret: [newSecret, oldSecret]`. Both work until you remove the old one. Two equal values, a blank one or a third stop the start. A replaced secret ends no token.
- **Replace a key:** with `jwksUri` instead of `jwks`, the client publishes its own public keys. The address is https at a public host (http on a loopback host), is read without a redirect, in 5 seconds and 64 KiB at most, and is kept for ten minutes. An assertion with a `kid` the set lacks, or one without a `kid` that no known key signed, reads it again, at most every 30 seconds. Publish the new key beside the old one before the client signs with it. The same works with two keys in `jwks`. A client that sends no `kid`, such as one with the `PrivateKeyJwtProvider` of the MCP SDK, may use either. While the address does not answer, or answers 5xx, 408 or 429, the last set counts for an hour at most. An empty set, 404 or any other answer without a usable set ends the known keys at once, so a client withdraws a key by publishing a set without it. A set with a private or symmetric key is not used at all. Set `jwks` for a client at a private address, and on a server whose `fetch` goes through a proxy (`NODE_USE_ENV_PROXY`, or an undici dispatcher of its own): the address cannot be checked there, so no keys are fetched.
- **End a client:** its tokens, subscriptions, waiting tasks, open streams and runs that did not start yet end once its `dcr.clients` entry is gone, lacks the grant or one of the token's scopes, or changes between a secret and a key (BC2-392). Remove the entry and restart to lock a client out.
- **Machines beside people:** in remote mode the people of the provider are always persons, whatever claims it sends, and a provider's subject that starts with `client:` cannot sign in.

**Assertion grants** (`assertionGrants`, from 2.0, local and remote mode): `/oauth/token` redeems JWT authorization grants (RFC 7523, `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` and `assertion=<JWT>`) from the issuers listed in `assertionGrants.issuers`, one entry per issuer and grant profile. Each entry names its `profile`, with no default; `'id-jag'` takes identity assertions (SEP-990 Enterprise-Managed Authorization): an enterprise identity provider vouches for a user, and the client gets this server's token without a sign-in. The client exchanges the user's ID token for an ID-JAG at the provider (RFC 8693), then redeems it here. `requestIdJag()` and `redeemIdJag()` from `@frontmcp/auth` make both requests; they send only to an https token endpoint (or http on a loopback host) and never follow a redirect. In transparent, public and static mode `assertionGrants` is a config error: there the upstream authorization server redeems grants. `auth.idJag` is refused at startup with "auth.idJag was replaced by auth.assertionGrants.issuers with profile: 'id-jag'".

```typescript
auth: {
  mode: 'local',
  local: { issuer: 'https://mcp.example.com' }, // or FRONTMCP_PUBLIC_URL
  allowedScopes: ['chat.read', 'chat.history'],
  tenant: 'tenant',
  assertionGrants: {
    issuers: [
      {
        profile: 'id-jag',
        id: 'acme-idp',
        issuer: 'https://acme.idp.example',
        discovery: true, // or jwksUri, or jwks
        subjectPrefix: 'acme:',
        tenant: 'acme',
      },
    ],
  },
  dcr: {
    // Only for a client that is not known by the URL of its own document (CIMD)
    clients: [
      {
        clientId: 'chat-agent',
        clientSecret: process.env.CHAT_AGENT_SECRET,
        tokenEndpointAuthMethod: 'client_secret_basic',
        grantTypes: ['urn:ietf:params:oauth:grant-type:jwt-bearer'],
      },
    ],
  },
},
```

ChatGPT (managed authorization), Claude (auto-connect) and Okta (Cross App Access) are such providers. Copy the values from [ChatGPT's page](https://developers.openai.com/plugins/build/managed-authorization) and [Claude's page](https://claude.com/docs/connectors/building/enterprise-managed-auth), or from the customer's administrator, not from here:

```typescript
issuers: [
  // The Issuer URL of the customer's ChatGPT workspace; the client is https://chatgpt.com/oauth/client.json
  {
    profile: 'id-jag',
    id: 'acme-chatgpt',
    issuer: 'https://auth.openai.com/issuers/ws_example',
    discovery: true,
    subjectPrefix: 'acme-chatgpt:',
    tenant: 'acme',
    organization: 'acme',
  },
  // The Issuer URL that Claude's auto-connect setup shows; the client is https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client
  {
    profile: 'id-jag',
    id: 'acme-claude',
    issuer: 'https://identity.anthropic.com/issuers/<issuer-id>',
    discovery: true,
    subjectPrefix: 'acme-claude:',
    tenant: 'acme',
    organization: 'acme',
  },
  // The customer's own Okta signs, for either assistant
  {
    profile: 'id-jag',
    id: 'acme-okta',
    issuer: 'https://acme.okta.com',
    discovery: true,
    subjectPrefix: 'acme-okta:',
    tenant: 'acme',
    organization: 'acme',
  },
],
```

Both assistants are CIMD clients (on by default) with keys in their document, so nothing is registered here. An `aud_tenant` they send is the tenant ID the customer's administrator entered: leave it empty, or enter the entry's `tenant`. ChatGPT offers this in beta for selected published plugins only; Claude takes custom connectors on Team and Enterprise plans too. Set `allowedScopes` to the scopes your tools need (published as `scopes_supported`): unset, only `openid profile email offline_access` are granted, and a client that asks for others alone, as Claude may in its request, gets `invalid_scope`.

The server does not start with `assertionGrants` unless the issuer is pinned (`local.issuer`, `FRONTMCP_PUBLIC_URL` or `FRONTMCP_PUBLIC_HOST`) or `http.security.dnsRebindingProtection.allowedHosts` (or `FRONTMCP_ALLOWED_HOSTS`) lists the hosts it answers to; a production deployment on Vercel, which takes the address Vercel names, and a loopback issuer outside production are exempt, and the startup error names `FRONTMCP_PUBLIC_URL`. An assertion's `aud` is compared with one issuer: the pinned one, or, with only `allowedHosts` or the address Vercel names, the issuer of a request whose `Host` is one of those (a request on any other `Host` answers `400 invalid_grant`). The issued token's audience is the pinned resource, which the server accepts, besides the request's own resource URL, only on a token whose `gty` names an assertion grant.

The assertion's header is checked before any client check, entry lookup or key fetch: it is at most 16,384 characters and a signed JWT (three parts), its `alg` is asymmetric (`RS256/384/512`, `PS256/384/512`, `ES256/384/512`, `EdDSA`), it has no `crit`, `jku`, `jwk`, `x5u`, `x5c` or `b64` and no nested JWT (`cty: 'JWT'`), and its `typ` (normalized as RFC 7515 does: lowercase, `application/` prepended when there is no `/`) chooses the profile: `application/oauth-id-jag+jwt` (so `oauth-id-jag+jwt` too) is an ID-JAG. No `typ`, or any other, answers `400 invalid_grant` ("The assertion's typ names no grant profile this server accepts; the platform must issue a typed grant"). An entry's `id` (`[a-z0-9-]{1,64}`) is optional and unique; keys are cached per entry, never per issuer string. Entries that share an `issuer` must name the same keys (the same `jwks`, or the same `jwksUri`), and two `id-jag` entries on one issuer are refused at startup.

An ID-JAG request needs `client_id` (else `400 invalid_request`):

- **Client** (BC2-344). It authenticates as registered (`dcr.clients`, a DCR client) or as its CIMD document says, whose document may leave out the authorization code grant, and it must list the jwt-bearer grant (else `400 unauthorized_client`). A CIMD document is fetched only after the ID-JAG verified for that client. A client that does not authenticate gets `401 invalid_client`, for an issuer without an entry too, unless the ID-JAG is bound to a key it proves with DPoP (`cnf.jkt`), or its entry has `allowPublicClients: true`, with which whoever holds an unused ID-JAG can redeem it.
- **ID-JAG.** It is signed by a key of its entry (`jwks`, a `jwksUri` that is https or http on a loopback host, or `discovery: true`; only `jwks` works for a provider at a private address, or on a server whose `fetch` goes through a proxy), its `iss` matches that entry exactly, its `aud` is exactly the issuer above (as text or a list of one), it has `exp`, `iat`, `jti` and a non-empty string `sub`, it lives at most `maxAssertionLifetimeSeconds` (default 600, max 3600), its `iat` is not in the future (30 s tolerance), and its `client_id` is that client. Every `resource`, in the ID-JAG and in the request, is this server. Anything else answers `400 invalid_grant`, and a request `resource` of another server `400 invalid_target` (BC2-344).
- **Used once** (BC2-343). Each `iss` and `jti` is accepted once; no option turns this off. The use is recorded in the token storage after every other check. A storage without a conditional write, or memory in a `distributed` or `serverless` deployment, stops the start unless `assertionGrants.allowPerInstanceReplay: true` accepts a record per instance. A record in memory lasts as long as the process; use Redis or SQLite to keep it across a restart. A used ID-JAG and a storage outage both answer `400 invalid_grant` with the same text (the log says `already_used` or `use_not_recorded`): the client asks its provider for a new ID-JAG in both cases. No refresh token is issued; when the token ends, the client brings a new ID-JAG.
- **Person.** The token's `sub` is the ID-JAG's `sub` after the entry's `subjectPrefix`, and its `sub_id` names the entry's `issuer`: the person is a user of the provider, another caller than this server's user of the same `sub`, unless that provider is remote mode's own. With `subjects: 'server'` on the entry (default `'provider'`), for a provider that has the same person under the same subject as this server, the token has no `sub_id` and names this server's own user. One person who comes through two entries is two callers. With several `id-jag` entries, every entry but at most one needs a `subjectPrefix`, and no prefix may start another or overlap a reserved namespace (`anon:`, `client:`, `principal:`, `issuer-principal:`, `tenant-principal:`, `wag:`), else the server does not start; the prefix is part of the stored identity, so do not change it later. A subject from the unprefixed entry that starts with another entry's prefix, an `anon:` or `client:` subject, one starting with `wag:`, or one equal to the client id is refused. A person whose sign-in subject starts with `wag:` or `client:` (from `authenticate()`, the login page or an upstream provider) is refused too, whatever else is on (`client:` with `clientCredentials` off as well from 2.0, BC2-265).
- **Tenant** (BC2-344). Set at most one of: `tenant` (all people of the entry are in it), `audTenants` (a map from `aud_tenant` to your tenant; an unknown value, or none, is refused), `tenants` (the tenants the provider may name itself, in `tenant`, or in a claim the token keeps, `email`, `name` or `sub`, that a function `auth.tenant` reads). Each needs `auth.tenant`, which reads the tenant of a caller, or the server does not start (BC2-394): issuer, tenant and subject together say who a caller is, and a function `auth.tenant` has to answer a tenant of its own for each tenant of the provider. Two `audTenants` values with one tenant need `resolvePerson`. Two of the three on one entry stop the start. With none, an ID-JAG that names a tenant is refused, except by the provider of remote mode in such a kept claim. The token carries the tenant in the claim a string `auth.tenant` names, or in `assertionGrants.tenantClaim` when it is a function (default `tenant` for `tenants`); no other claim of the ID-JAG is copied there, so with `auth.tenant: 'org_id'` one that says `org_id` and not `tenant` names no tenant. A claim with another meaning stops the start: one tokens use for another value (`email`), or one that scopes, roles, permissions or the user are read from (`permissions`, `scp`, what `authorities.claimsMapping` names for them). An ID-JAG whose `tenant` a function `auth.tenant` does not read is refused. An `aud_tenant` or `tenant` that differs from the entry's tenant answers `400 invalid_grant`, and so does an ID-JAG that leaves its person without a tenant, unless `auth.tenantRequired` is `false`. With `auth.tenant: 'tenant'`, that tenant is the caller's (`this.auth.user.tenantId`).
- **Organization.** Two `id-jag` entries may name the same tenant, or the same `samlIssuer`, only when both have the same `organization` (the customer, in your own words): ChatGPT and Claude of one customer, or two workspaces. Otherwise the server does not start.
- **Sign-in and actor** (BC2-395). The identity provider writes every claim, so each holds for its own people only. `acr` (text), `amr` (at most 16 texts), `auth_time` (seconds, not in the future) and `act` (at most 4 nested actors with `sub` and `iss`; one without `iss` gets the provider's, one of this server's issuer is refused) are copied into the token. A claim of another type or over its limit is refused, never dropped (`invalid_claim` in the log), and so is a non-empty `authorization_details`. A rule asks for the provider beside them, as `mfa` means what that provider says: `conditions: [{ path: 'claims.id_jag.iss', op: 'eq', value: 'https://acme.okta.example' }, { path: 'claims.amr', op: 'contains', value: 'mfa' }]`. Rules see the current actor only (`claims.act.sub`, `claims.act.iss`); tools read all in `this.auth.claims`. `authorities.claimsMapping.roles`, `permissions`, `userId` and `tenantId` and `auth.tenant` must not read these claims, or the server does not start.
- **Token.** It carries the ID-JAG's `client_id`, `name` and `email` (with `email_verified: false` unless the provider said `true`), its `scope` within `allowedScopes` and the request's `scope` (a request for scopes of which none is left answers `400 invalid_scope` and does not use up the ID-JAG; an ID-JAG without `scope` gives a token without scopes), `gty` `urn:ietf:params:oauth:grant-type:jwt-bearer`, so `this.auth.principal.grantType` names the grant, and `id_jag`, the entry it was issued under. It lives `accessTokenTtlSeconds` (default and max 3600). With `incrementalAuth` on it reaches the entry's `apps`, by default none, and nothing adds to them: a call into another app is refused without a link to authorize it, except into an app with `auth: { mode: 'public' }`, which `incrementalAuth.skippedAppBehavior: 'require-auth'` closes too. A key-bound ID-JAG gives a token bound to the same key (see `auth.dpop`).
- **When the entry ends** (BC2-345). Each request compares the token with the configured entries. A removed entry ends its tokens at once, and so does a change of anything but `id` and the two lifetimes, such as another pinned key, or of `JWT_SECRET`; the client then brings a new ID-JAG. While instances with the old and the new entries run side by side, they refuse each other's tokens. Restoring the former entry, or going back to a release candidate, lets its unexpired tokens work again: change `JWT_SECRET` first.

Customers kept in a database, and people who already have an account here, need the two callbacks of `assertionGrants`:

```typescript
assertionGrants: {
  issuers: [],
  // The entry of an issuer that is not in `issuers`
  resolveIssuer: async (issuer) => {
    const connection = await db.connections.findOne({ issuer, active: true });
    if (!connection) return undefined;
    return {
      profile: 'id-jag',
      issuer: connection.issuer,
      discovery: true,
      subjectPrefix: `${connection.id}:`, // never reused, never changed
      tenant: connection.customerId,
      organization: connection.customerId,
    };
  },
  // Which user of this server the person is
  resolvePerson: async ({ issuer, tenant, subject, email, emailVerified, organization }) => {
    const link = await db.links.findOne({ issuer, tenant, subject });
    if (link) return { sub: link.userId, tenant: link.tenantId };
    // The first time: a verified email, in a domain that this customer proved to own, inside that customer
    const customer = await db.customers.findOne({ id: organization });
    const domain = email?.slice(email.lastIndexOf('@') + 1).toLowerCase();
    if (!customer || !emailVerified || !domain || !customer.verifiedDomains.includes(domain)) return false;
    const user = await db.users.findOne({ tenantId: customer.id, email });
    if (!user) return false;
    // An upsert: the callback may run twice at once for the same person
    await db.links.upsert({ issuer, tenant, subject }, { userId: user.id, tenantId: customer.id });
    return { sub: user.id, tenant: customer.id };
  },
},
```

- **`resolveIssuer(issuer)`** answers an entry, or `undefined` or `null`. It is asked with an `iss` nobody vouched for yet: an `https` URL of at most 512 characters, before any key is fetched. The entry is checked like a configured one, needs a `subjectPrefix`, and an `organization` when it names a tenant or a `samlIssuer`; one that cannot be used is refused and logged once, and is treated like an error, not like a removed customer. A configured entry always wins. Its tenants are for the tokens issued under it: a person who signs in at the same provider needs `auth.issuerTenants`. An entry is kept 60 seconds per instance and an unknown issuer 10, so a removed or changed customer ends within a minute, tokens included. An error, or no answer within 5 seconds, refuses (`issuer_not_resolved` in the log); the webhook subscriptions of such people stay, but an event published meanwhile is not delivered to them. It turns `rateLimit.perIp` on for ID-JAGs too (600 per minute by default).
- **`resolvePerson(person)`** answers `{ sub, issuer?, tenant?, scopes?, email?, name?, keepSignIn? }` (the user as they sign in here: the same caller for sessions, credentials, approvals, jobs, events, cached results and Remember), `false` (no account, `400 access_denied`) or `undefined` (as without the callback: a user of the provider, or of this server with `subjects: 'server'`). `issuer` is needed for a user who signs in through `auth.providers`, one or several (the `sub_id.iss` of their own token): in local mode `{ sub }` alone is a user of your own login, another caller. `scopes` only takes away. A tenant the entry or the ID-JAG names can only be confirmed, an entry's `tenants` limit any other, and without them only an answered `tenant` counts, not one `auth.tenant` reads from the answered `email`; a user of `auth.providers` also needs it in `auth.issuerTenants`, unless the ID-JAG came from that provider and its entry names it. An error or another answer refuses (`person_not_resolved` or `wrong_tenant` in the log). It gets the verified facts, never the ID-JAG, and may be asked more than once for one ID-JAG. Its answer stays in the token until that expires (an hour at most), also after a later `false`.
- **What it says of the sign-in.** For a user you name, `acr`, `amr` and `auth_time` are left out of the token unless you answer `keepSignIn: true`, which takes this provider's word for how your user signed in. `act` stays.
- **SAML and `aud_sub`** (BC2-395). `samlIssuer` on an entry is for people you know by the NameID of a SAML sign-in: each ID-JAG must name one in `sub_id` (`format: 'saml-nameid'`, exactly that `issuer`), and `resolvePerson`, without which the server does not start, gets `samlSubject` (`issuer`, `nameId` and every qualifier; compare all your SAML sign-in stored). Without `samlIssuer` a `sub_id` is ignored. `audSub` is your own identifier of the person as the provider has it (`aud_sub`): it may write anybody's, so look it up only among this customer's people and never answer it by itself.
- **Never answer a user because an email matches,** and answer the `email` of your own user record, never the one you were asked with. Whoever administers a provider writes any address into its ID-JAGs. Ask for `emailVerified` and a domain of that very customer once, store the link of `issuer`, `tenant` and `subject` (and `audTenant`, the ID-JAG's `aud_tenant`, where several `audTenants` values have one tenant: `undefined` is refused there), and use the link from then on. For a provider that does not say `email_verified`, store the links another way.

Discovery lists the grant in `grant_types_supported`, and the profiles of the listed entries in `authorization_grant_profiles_supported` (`'urn:ietf:params:oauth:grant-profile:id-jag'`), only with `assertionGrants` set.

**Workload Authorization Grants** (`profile: 'wag'`, experimental, from 2.0.0, local and remote mode): an agent that runs with no user presents a JWT its platform's Workload Identity Provider signed ([draft-carleton-workload-authz-grant-02](https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/), as the MCP Workload Identity Federation extension profiles it), and gets this server's token for itself. The server trusts the provider once, through a `wag` entry, instead of registering each agent as a client. Which grant fits:

| Caller                                                                  | Grant                                           | What the server holds                              |
| ----------------------------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------- |
| A person, through an enterprise identity provider, with no sign-in here | ID-JAG (`profile: 'id-jag'`)                    | An `id-jag` entry, and a client that authenticates |
| A workload on a platform that issues WAGs, with no user                 | WAG (`profile: 'wag'`)                          | One `wag` entry per provider; no client per agent  |
| A service you register yourself, with a secret or key                   | `client_credentials` (`auth.clientCredentials`) | A `dcr.clients` entry per service                  |

```typescript
auth: {
  mode: 'local',
  local: { issuer: 'https://mcp.example.com' }, // or FRONTMCP_PUBLIC_URL: the issuer must be pinned
  tenant: 'org_id', // the claim the token carries the entry's tenant in
  assertionGrants: {
    issuers: [
      {
        profile: 'wag',
        id: 'agents-acme', // required, immutable, never reused
        issuer: 'https://wip.platform.example/workspaces/acme',
        discovery: true, // or jwks / jwksUri: exactly one
        tenant: 'acme',
        scopes: ['tickets.read', 'tickets.write'], // default none
        policy: ({ claims }) => (claims['team'] === 'support' ? ['tickets.read'] : undefined),
        maxAgents: 50,
        rateLimit: { maxRequests: 120 },
      },
    ],
  },
},
```

- **Entries.** `id` (`[a-z0-9-]{1,64}`) is required on a `wag` entry, unique across entries, and bound at startup to its `issuer`, `match` and `tenant` in the token storage with one conditional write: a restart with that id on other values fails. A storage without conditional writes (KV) fails startup unless `allowPerInstanceReplay: true`, which checks the binding without a lock and warns once. Keys come from exactly one of `jwks`, `jwksUri` or `discovery: true` (the issuer's OpenID configuration, then its RFC 8414 metadata). `allowLoopback: true` allows an http issuer and key URLs on a loopback host outside production. Every discovery and key fetch goes through one pinned, address-checked fetcher with no redirect, and the host lookup counts toward the fetch's deadline; on a Cloudflare Worker, which has no DNS lookup hook, that check covers literal IP addresses only. Unlike the other JWKS and CIMD fetches, a `wag` entry's `jwksUri` or discovery fetch is refused when `fetch` has a dispatcher of its own (a proxy, `NODE_USE_ENV_PROXY=1` with a proxy variable, or an `Agent` with its own connector or CA): the token endpoint answers `503`, so give such an entry a static `jwks`. `algorithms` (default `['ES256', 'RS256']`) applies to keys without their own `alg`.
- **Several entries on one issuer.** A hosted platform often signs every customer's grants with one issuer. `match: { claim, value }` tells its entries apart: the claim must be one the platform sets itself, such as `tenant` (never a registered claim, `nickname` or `aud_tenant`). An assertion matches at most one entry. `audTenants: { '<aud_tenant>': '<tenant>' }` maps the grant's `aud_tenant` to a tenant instead of a fixed `tenant` (not both); an unmapped value answers `invalid_grant`.
- **Tenant.** The token's tenant comes from the entry, never from the grant. It is written to the claim a string `auth.tenant` names, or to `assertionGrants.tenantClaim` when `auth.tenant` is a function. A tenanted entry without either fails startup, and so does a resolver that does not read the entry's tenant back from a sample token, or a claim with another meaning (as for an ID-JAG, BC2-344; the registry is checked too).
- **The request.** `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`, `assertion=<WAG>` (`typ: oauth-wag+jwt`), and one `resource` naming this server (required; a missing, repeated or foreign one answers `invalid_target`; an entry's `resources` narrows the list). No client registration is needed: a bare `client_id` is ignored, and client credentials that are present must authenticate a registered client (`401 invalid_client`) and never bind the token. A grant with `cnf.jkt` needs a DPoP proof by that key, and with `auth.dpop.required` a request without a proof answers `400 invalid_dpop_proof`.
- **Scopes.** Granted scopes are the request `scope` (when present), the grant's `scope` (when present), the entry's `scopes` (none by default), `allowedScopes` (when set) and the `policy` result (when set), intersected. `offline_access` is never granted. A mismatch never refuses the request: the token carries the granted subset, possibly `scope: ""` (RFC 6749 §3.3), and a tool that needs a missing scope answers `insufficient_scope`. `policy({ claims, entry, requestedScopes, resource })` returns the most the agent gets (`string[]`), `undefined` for no narrowing, or `false` to deny (`invalid_grant`); one that throws answers `503 temporarily_unavailable`. A grant whose `scope` is not a string answers `invalid_grant`.
- **The token.** Its claims are exactly `iss`, `sub` (`wag:<entry id>:<grant sub>`), `aud` (this resource on the pinned issuer's origin), `iat`, `exp`, `jti`, `scope`, the tenant claim, `cnf.jkt` when bound, `gty: 'urn:ietf:params:oauth:grant-profile:wag'`, the issuing-server claim, `wag: { iss, sub, entry }`, and `authorized_apps` from the entry's `apps` with incremental authorization. No other grant claim (`roles`, `client_id`, `email`, `nickname`, `tenant`) reaches it. `this.auth.principal` is `{ kind: 'machine', sub: 'wag:agents-acme:agent-7', grantType: 'urn:ietf:params:oauth:grant-profile:wag', workload: { issuer, subject, entry } }`, so an authorities rule matches it as `user.principal: 'machine'`, and per-user state is keyed by that subject, apart from any person's. The token lives `accessTokenTtlSeconds` (default 300, at most 3600), with no refresh token: the platform presents a new grant. A grant may live at most 300 seconds (`maxAssertionLifetimeSeconds`).
- **Replay.** A grant's `jti` is claimed after every other check, so a grant is used once. A lost response burns it: the platform retries with a new grant. The replay store is the token storage; at startup it is probed with one conditional write. A store without one (KV), or memory in a `distributed` or `serverless` deployment, fails startup unless `assertionGrants.allowPerInstanceReplay: true` (one warning), which also makes `maxAgents` count agents in the shared token storage without a lock (agents admitted at the same moment on several instances can pass it; per instance when the storage is memory) and records entry ids without a lock, reading them back at startup so an instance whose id another one took with other settings refuses to start; memory in a single instance logs one warning. A storage failure answers `503` with `Retry-After`.
- **Errors.** Each refusal is `invalid_grant` (or `invalid_target`, `invalid_request`, `401 invalid_client`, `503 temporarily_unavailable`) with a fixed description naming who must act: the platform, or an administrator of this server. `assertionGrants.errorUri` adds a static docs URL to the refusals an administrator must act on. `assertionGrants.genericErrors: true` gives every refusal one body and logs the reason only, a deliberate deviation from WAG §7. A WAG on a server without a `wag` entry answers `invalid_grant` ("an administrator of this server must trust this provider").
- **Limits.** Workload grants (by their `typ`) have a per-IP limit, `assertionGrants.rateLimit.perIp`: unset, 600 per minute on a server with a `wag` entry or `resolveIssuer`; `false` turns it off. ID-JAGs count against it only with `resolveIssuer`. A hosted platform's agents can share egress IPs, so raise it or turn it off there and rely on the entry's `rateLimit` (grants whose signature verified, per window) and `maxAgents` (distinct agents; one already admitted is always accepted). Both answer `429` with `Retry-After`, or `invalid_grant` for `maxAgents`. `maxAgents` needs a token storage with conditional writes (startup refuses one without, such as a custom `{ adapter }`). An agent whose admission another request has not finished answers `503` with `Retry-After: 5`, and slots that failed requests left counted are recounted when an entry reaches its limit (at most every 30 seconds). Throttle and guard rules take `partitionBy: 'grantEntry'`, one bucket per entry.
- **Operations.** Each redemption that reached an entry logs one audit line and one OpenTelemetry span (entry, `iss`, `sub`, `sha256(jti)`, outcome, reason, scopes, resource, key fetch time); assertions and tokens are never logged. Discovery lists `urn:ietf:params:oauth:grant-profile:wag` in `authorization_grant_profiles_supported`. Startup logs once: "WAG support is experimental (draft-carleton-workload-authz-grant-02)"; the WAG types carry `@experimental`. Remote mode redeems WAGs at FrontMCP's own token endpoint and never forwards them upstream.
- **Stored entries.** `assertionGrants.registry: { admins, maxStalenessSeconds?, policy?, scopesFor? }` keeps `wag` entries in Redis, Upstash, SQLite, D1 or Durable Objects (not KV), so a SaaS server adds a customer's provider without a redeploy; `issuers` may then be empty. Each issuer's entries are one record sealed with a key derived from `JWT_SECRET`, which the server needs to start; memory storage works only in a single-instance deployment. `this.wagRegistry` (`add`, `update`, `approve`, `disable`, `remove`, `get`, `list`) acts as the request's caller, who must be a `person`. Reads work in tools and jobs; every write asks the person to confirm it by form elicitation, so a job or a client that cannot show a form is refused, and each write emits one audit record (actor, tenant, action, entry, before, after). A caller who passes `registry.admins` is a registry admin, whose entries start active. Anyone else administers their own tenant (a person without a tenant writes nothing): their entries take keys by `discovery: true` only, set no `apps`, and start `pending` until a registry admin approves them or the issuer proves control with a grant carrying the activation value as `aud_tenant`. To approve an entry, a registry admin reads it and approves the version they were shown: `approve(id, { version })`, with `version` as an input of the tool, is refused with `RegistryConflictError` when the entry changed since; a tool that reads and approves in one call gets no protection from it. Without `version` the prompt names the version it approves. A stored entry takes no `policy`, `subjectPrefix` or `allowLoopback` and only server-capped values, and its `id`, `issuer`, `match` and `tenant` never change. An approval covers the entry's `scopes`, `rules`, `resources`, `maxAgents`, `rateLimit`, `algorithms` and keys (`jwks`, `jwksUri`, `discovery`). In an active entry a tenant administrator only narrows these: they take scopes out of `scopes` and `rules` (each rule keeps its place, `claim` and `in`), take values out of `resources` and `algorithms`, lower `maxAgents` and the `maxRequests` of `rateLimit` (same `windowMs`), and may set `rules`, `resources`, `maxAgents` or `rateLimit` where the entry has none; for any other change of these fields, they disable the entry, change it and have it approved again, or ask a registry admin for the update. `audTenants`, `accessTokenTtlSeconds` and `maxAssertionLifetimeSeconds` stay theirs to change, within the server's limits. The keys stay as approved, and an active entry whose keys a registry admin pinned (`jwks` or `jwksUri`) is updated by a registry admin only, also when its provider rotates the keys in `jwks`; `discovery` and `jwksUri` follow a rotation without an update. An update replaces `audTenants` and never clears it. Instead of `policy` it takes declarative `rules: [{ claim, in: string[], scopes: string[] }]`: the first rule whose grant `claim` holds one of the `in` values gives its `scopes`, no match gives none, `claim` follows the `match.claim` rules (and is never `nickname`), and rule scopes are literal and within the entry's `scopes`. `registry.policy(entry, ctx)`, when set, applies to every stored entry with the `policy` contract, intersected with its rules. It must not give an entry more because the entry has `rules`, `resources` or a limit, since a tenant administrator may set the first ones of an active entry. `registry.scopesFor(tenant)` returns the scopes a tenant's entries may name; `undefined` for a tenant means `allowedScopes`, and with neither an entry names no scopes. An entry may name only scopes of every tenant it gives its tokens (its `tenant`, or each value of its `audTenants`), when it is added and when it is updated, and each token carries only scopes `scopesFor` returns for its tenant at that moment, so a scope taken from a tenant is gone from its next tokens. `policy` and `scopesFor` run one after the other and have 2 seconds together: when they take longer, or `scopesFor` throws or returns anything but `string[]` or `undefined`, the token endpoint answers `503`. Disabling or removing an entry takes effect within `maxStalenessSeconds` (default 0, at most 300), for new grants and issued tokens alike; a registry that cannot be read answers `503` at the token endpoint and `401` to its tokens. Work an agent leaves behind stops the same way. Its webhook subscriptions, streams and webhook replays check its entry before every delivery, a queued webhook retry included, and end with reason `entry_disabled` once the entry is not live, and what is pushed to its open sessions, `subscriptions/listen` streams and bearer SSE routes checks it the same way; a registry that cannot be read delivers nothing and ends nothing, and a queued delivery waits for the check past its retry window. Its job and workflow runs are refused with `WorkloadEntryDisabledError` before every attempt and every workflow step, detached runs included (checked against the run's stored owner), and that refusal ends a workflow run even on a step with `continueOnError`; while the registry cannot be read, a run waits to start, and an attempt or step waits and checks again within its timeout without using an attempt; so are its task continuations, and the runs of a workflow it registered at runtime (`jobs.allowDynamicRegistration`), whoever starts them. A pending entry counts as disabled, and a static entry removed from config stops its work after the restart. Each instance refuses a stored record older than one it already read or wrote: that issuer's grants answer `503` there, with an error log, until the instance restarts, so restart the instances after restoring or flushing the token storage. A freshly started instance accepts the first validly sealed record it reads, so write access to the token storage needs the same protection as `JWT_SECRET`. `registry.previousSecrets: string[]` reads records sealed with earlier secrets and seals them again with `JWT_SECRET` (one startup warning while it is set; values follow the `JWT_SECRET` length rule). To rotate `JWT_SECRET` with no `503` on instances that still run the old one: deploy with the new secret in `previousSecrets`, then with it as `JWT_SECRET` and the old one in `previousSecrets`, then, once no instance runs the old secret, restart one instance and remove `previousSecrets` only after its startup logs that every registry record is sealed with `JWT_SECRET` (it seals every issuer and id record again, and warns with a count while any is not).
- **As a client.** A remote MCP app presents WAGs with `remoteAuth: { mode: 'wag', assertion, scope?, issuer?, requireAdvertisedProfile?, identity?, dpop? }`: `assertion({ audience, resource, identity })` returns a fresh grant from the gateway's own Workload Identity Provider for each token request, so no client secret is stored. `audience` is the remote authorization server's issuer exactly as its metadata names it. `requestWag()` (an RFC 8693 token exchange at the provider; the grant is the answer's `access_token`) and `redeemWag()` (a jwt-bearer request at a token endpoint) from `@frontmcp/auth` make the two requests, to https endpoints only (http on loopback outside production) and with no redirect. The remote's own URL follows the same https rule. A plain string from `assertion` is a grant for the `'gateway'` identity; for a caller `identity`, it returns `{ assertion, identity }`, and `authInfo` may be partial. `identity` needs `transportOptions.protocolVersion: '2026-07-28'`; any other setting, `'auto'` included, is refused when connecting.
- **Transparent mode.** The upstream authorization server redeems WAGs; see [Workload tokens in transparent mode](#workload-tokens-in-transparent-mode).

**CIMD** (`cimd`): `cache.type: 'redis'` with `cache.redis` (`{ url }` or `{ host, port, … }`) caches client metadata documents in Redis, connected at startup (it was always in memory up to 1.9.2). The in-memory cache (the default) holds at most `cache.maxEntries` documents (default `1000`), drops the oldest first, and drops a document past its stale window on a later write; a dropped document is fetched again on its client's next request, as after a restart. `maxEntries` does not apply to the Redis cache. Up to 1.15.8 the in-memory cache kept every document it fetched. With `cimd.enabled: false`, a CIMD URL client id that isn't registered is refused (`CimdDisabledError`, 400 page) even with `requireRegisteredClients: false`. A document declares `token_endpoint_auth_method: 'none'` (the default, a public client) or `'private_key_jwt'` (a confidential client authenticated by its key, below). A public document holds no shared secret, so `client_secret_basic` / `client_secret_post` are refused at `/oauth/authorize` (400 page) and at the token endpoint (`invalid_client`). Its `grant_types` must include `authorization_code` (the default), and its `scope` and `grant_types` are enforced as above. Up to 1.11.2 only `redirect_uris` was checked.

**`private_key_jwt` CIMD clients** (RFC 7523): the document lists its public keys in exactly one of `jwks` or `jwks_uri` (an `http` or private-address `jwks_uri` gets the 400 page at `/oauth/authorize`). Every token request, code exchange and refresh alike, carries `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer` and `client_assertion=<JWT>`; `client_id` may be left out, since the assertion's `sub` names the client. The JWT is accepted only when it is signed with an asymmetric algorithm (`RS256/384/512`, `PS256/384/512`, `ES256/384/512`, `EdDSA`; never `none` or `HS*`) by a key from that set, `iss` and `sub` both equal the `client_id`, `aud` is the `issuer` of `/.well-known/oauth-authorization-server`, character for character and as the only value (RFC 10070, since 2.0, BC2-390), the header's `typ`, when given, is `JWT` or `client-authentication+jwt`, `exp` is present and at most 10 minutes ahead, `nbf` and `iat` aren't in the future (30 seconds of skew), and its `jti` is unused. Each `jti` is kept until the assertion expires, in the same replay guard as incremental-authorization tickets (the Redis/SQLite `tokenStorage` when configured, else memory, which holds within one instance). Anything else answers `400 invalid_client` (`Client authentication failed`); the log names the check that failed. `jwks_uri` is fetched like the document (HTTPS, the SSRF guard on every hop, `network.redirectPolicy`, `network.timeoutMs`, `network.maxResponseSizeBytes`) and cached in memory for what its cache headers say, within `cache.minTtlMs` and `cache.maxTtlMs`; an assertion naming a `kid` the cached set lacks fetches it again, at most every 30 seconds. `/.well-known/oauth-authorization-server` lists `token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post', 'private_key_jwt']` (`private_key_jwt` only with CIMD enabled; it listed none up to 1.11.2) and `token_endpoint_auth_signing_alg_values_supported`. Pin `FRONTMCP_PUBLIC_URL` (or `local.issuer`) in production, so the issuer an assertion must name doesn't follow the request's `Host`. A server that names no address (none of `FRONTMCP_PUBLIC_URL`, `FRONTMCP_PUBLIC_HOST`, `local.issuer`, `expectedAudience` or allowed hosts) takes no client assertion, apart from one sent to a loopback address for local development: `invalid_client`, and the log names the settings (since 2.0, BC2-210). A production deployment on Vercel takes one for the address Vercel names. A server whose only address is `expectedAudience` takes only an assertion for the issuer at an address it lists, whatever the Host.

**Clients that sign for the token endpoint** (`clientAssertions.tokenEndpointAudienceClients`, from 2.0): a listed client may name the token endpoint, as discovery publishes it and as the only `aud`, instead of the issuer. The default, `TOKEN_ENDPOINT_AUDIENCE_CLIENTS` from `@frontmcp/sdk`, has ChatGPT (`https://chatgpt.com/oauth/`, whose documentation says that it signs for the token endpoint) and Claude (`https://claude.ai/oauth/mcp-oauth-client-metadata/`, whose documentation doesn't name an audience). An entry is a client id, or an http(s) URL ending in `/` for every client known by a URL below it; a `dcr.clients` entry counts only by its own id. The list replaces the default: write `[...TOKEN_ENDPOINT_AUDIENCE_CLIENTS, 'my-client']` to add one, or `[]` to hold every client to the issuer. The log names each client that uses the exception once, and says `token_endpoint_audience` for one refused without it. It never applies to the `aud` of an ID-JAG or a workload assertion.

**One authentication per token request** (since 2.0, BC2-391): a request to `/oauth/token` authenticates its client with HTTP Basic, `client_secret` or a client assertion, for every grant; two of them answer `400 invalid_request`, and so does a `client_id` other than the Basic one. HTTP Basic takes the id and secret form-encoded (RFC 6749 §2.3.1) or as they are. Each `resource` of the request must be this server (`400 invalid_target`), and `authorization_details` answer `400 invalid_authorization_details` (BC2-393).

### Custom login + verification (`login` / `authenticate`)

```typescript
@FrontMcp({
  info: { name: 'internal-api', version: '1.0.0' },
  auth: {
    mode: 'local',
    login: {
      title: 'Sign in with your API key',
      fields: { apiKey: { type: 'password', label: 'API Key', required: true } },
      subject: { fromField: 'apiKey', strategy: 'per-account' }, // stable sub per key
    },
    authenticate: async (input, ctx) => {
      const res = await ctx.fetch('https://api.example.com/verify', {
        method: 'POST',
        headers: { authorization: `Bearer ${input.fields.apiKey}` },
      });
      if (!res.ok) return { ok: false, message: 'Invalid API key', retryField: 'apiKey' };
      const { accountId, tier } = (await res.json()) as { accountId: string; tier: string };
      return { ok: true, sub: accountId, claims: { tenantId: accountId, plan: tier } };
    },
  },
})
class Server {}
```

`login.fields` replace the built-in page's email and name inputs. Without `authenticate`, the callback still requires an email, so include a field named `email` or set `requireEmail: false`; otherwise every sign-in is refused with `400 Email is required`, and the server says so in a warning at startup (since 1.15.2).

With `providers` too, a sign-in that goes on to a provider keeps what `authenticate()` returned: the token carries its `claims`, and `this.credentials` holds its `credentials` (from 2.0, BC2-260).

Without `authenticate` and without `providers` to name the user, nothing checks the typed email: anyone who can open the sign-in page signs in as any email, and the token says `email_verified: false`. Since 2.0 (BC2-217) such a server refuses to start in production (`AUTH_CONFIGURATION_ERROR`) unless `login: { unverified: true }` accepts the typed email; development and tests start with a warning.

### Per-session credential vault (`this.credentials`)

An `{ ok: true }` result may return `credentials: Array<{ key; secret; metadata? }>`. FrontMCP **persists** these into a built-in, **AES-256-GCM-encrypted**, per-session vault keyed by the authenticated `sub`, and exposes them to tools via `this.credentials`. The vault is enabled automatically in `local` (and `remote`) modes — no wiring required. (This is distinct from `this.authProviders`, which is opt-in scaffolding for downstream OAuth providers — see below.)

```typescript
auth: {
  mode: 'local',
  login: { fields: { apiKey: { type: 'password', label: 'API Key', required: true } } },
  authenticate: async (input) => {
    const apiKey = input.fields['apiKey'];
    if (!(await isValid(apiKey))) return { ok: false, message: 'Invalid API key' };
    // Persisted, encrypted, keyed by the minted `sub`:
    return { ok: true, credentials: [{ key: 'acme', secret: apiKey, metadata: { baseUrl: 'https://acme.example' } }] };
  },
}
```

Read them from any tool:

```typescript
@Tool({ name: 'call_acme' })
class CallAcmeTool extends ToolContext {
  async execute(input: Input): Promise<Output> {
    const cred = await this.credentials.get('acme'); // { secret, metadata } | undefined
    if (!cred) {
      const res = await this.credentials.requireConnect({ key: 'acme' });
      if (!res.connected) return { connectUrl: res.resumeUrl }; // framework-signed /oauth/connect URL, for the user's browser
    }
    const keys = await this.credentials.list();
    // use cred.secret / cred.metadata …
  }
}
```

`this.credentials` API:

- `get(key)` -> `Promise<{ secret, metadata } | undefined>` — decrypt a credential for the request's subject.
- `list()` -> `Promise<string[]>` — credential keys in the current session vault.
- `requireConnect({ key, context? })` -> returns the credential when connected, else a **framework-signed**, short-lived `/oauth/connect?token=…` resume URL. An anonymous caller gets `{ connected: false, signInRequired: true, resumeUrl: '' }` instead: no link works before sign-in. Don't put the URL in a log line: it opens only in a browser signed in as the caller (below), but it still names their vault. Opening it renders a single-field add-credential page (reusing `login.fields`); on submit FrontMCP re-invokes `authenticate()` with a `resume: { sub, key, context }` context and **additively** stores the returned credential into the caller's session vault.
  - A signed-in caller with no vault yet gets one at connect: a sign-in that returned no `credentials`, or a restart that dropped an in-memory vault. It's created for the `sub` the link is signed for, and only once `authenticate()` returns a credential.
  - The link is HMAC-signed for the caller's `sub` and key, and expires after 10 minutes: it can't name another caller.
  - The page opens only in a browser that signed in to this server as the link's user (#1694): the sign-in sets an HttpOnly cookie (`frontmcp_browser`, `__Host-frontmcp_browser` over https) naming the latest five users who signed in there, for 30 days; with `auth.tenant`, each with their issuer and tenant, so the same `sub` in another tenant doesn't open it. Elsewhere it answers `403` (`signed_in_browser_required`) and the link stays usable. `connect: { requireSignedInBrowser: false }` (local and remote mode) turns this off, for users who never sign in in a browser. The page then asks for a confirmation code instead, as the connect pages of `authProvidersVault` do: `requireConnect()` returns it as `confirmation.code`, for the user and never for the model. The property is not enumerable, so a tool that returns or logs the whole answer leaves it out; never return or log `confirmation` itself. A tool that lists the key in `authProviders` has it shown by elicitation (`elicitation: { enabled: true }`), with the page or in a form before the model gets the link; a client that shows neither gets no link. A tool that throws `ToolCredentialsRequiredError` from `execute()` itself passes `confirmations: { [key]: { url: res.resumeUrl, code } }` instead of `authUrl`, and the code is shown the same way. `connect: { requireSignedInBrowser: false, confirmationCode: false }` asks for no code, with a startup warning: whoever opens an unused link then connects a credential for its user.
  - The framework mints no link for an anonymous caller. A link signed for one anyway answers `403` (`login_required`): there's no signed-in subject to store for, so the page asks the caller to sign in first.

Security: per-record AES key derived (HKDF) from a fresh per-session `vaultId` + a pepper from `VAULT_SECRET`, else `JWT_SECRET` (random per-process fallback, logged with a warning — credentials then do not survive a restart, never plaintext). A variable that is set but empty or only whitespace counts as unset, with a startup warning: `VAULT_SECRET=` with `JWT_SECRET` set uses `JWT_SECRET`. Credentials stored by a release that used the empty value as the pepper can no longer be decrypted, so their users connect again. A new sign-in rotates the `vaultId`, so it starts with an **empty vault** and old ciphertext is undecryptable. That includes a vault a mid-session connect created: a sign-in that returns no `credentials` still rotates it, also one that goes on to a provider (from 2.0, BC2-260). The vault is backed by the same `auth.tokenStorage` backend (memory / Redis / SQLite). No login PII is stored.

The `@Tool({ authProviders })` credential gate reads this vault too, and so does `@frontmcp/plugin-skilled-openapi`: with `authProviders: { '<vaultRef>': '<key>' }`, a bundle auth binding sends each caller the credential they connected under `<key>`, and a caller without it gets `ToolCredentialsRequiredError`, answered as the gate answers it: a client that opens pages is asked to open the `requireConnect` page, and any other gets an `isError` result with the page as `_meta.authUrl` (after a form that shows its confirmation code, where it asks for one), or `signInRequired: true` when the caller isn't signed in. A `<vaultRef>` it also lists under `credentials` is refused at startup (`VaultRefListedTwiceError`).

### Session secure-secret store (`this.secureStore`)

`this.credentials` is OAuth-credential-centric (resume URLs, per-authorize vault rotation). For **arbitrary user-typed secrets** (an API key a tool prompts for, a webhook signing secret, a per-session draft token) use `this.secureStore` — a general, typed, session-scoped key→secret store whose backing is **pluggable per deployment**. It is enabled automatically in `local` (and `remote`) modes. Stop re-implementing AES-GCM + HKDF + scope + persistence by hand.

Select the backing with `auth.secureStore` (mirrors `tokenStorage`, plus a namespace `scope`):

```typescript
@FrontMcp({
  apps: [MyApp],
  auth: {
    mode: 'local',
    // 'memory' | { sqlite } | { redis } | { backend } | { scope?, ttlMs?, encryption? }
    secureStore: { sqlite: { path: './.frontmcp/secrets.sqlite' }, scope: 'user' },
  },
})
export default class Server {}
```

Read/write from any tool (or the auth UI):

```typescript
@Tool({ name: 'save_api_key' })
class SaveApiKeyTool extends ToolContext {
  async execute(input: { apiKey: string }) {
    await this.secureStore.set('stg.api-key', input.apiKey); // JSON-serialized
    const key = await this.secureStore.get<string>('stg.api-key');
    const all = await this.secureStore.list();
    // await this.secureStore.delete('stg.api-key');
    return { saved: key !== undefined, keys: all };
  }
}
```

Backings:

- `'memory'` (default) -- in-memory, **AES-256-GCM**-encrypted via `VaultEncryption` (lost on restart).
- `{ sqlite: { path } }` / `{ redis: { ... } }` -- persistent; same `VaultEncryption` over the shared `StorageAdapter` (reuses `createTokenStorageAdapter`). When the backing matches `tokenStorage`, the same adapter/connection is shared.
- `{ backend }` -- a **custom** backing implementing the four-method `SecureStoreBackend` (`get`/`set`/`delete`/`list`), e.g. an OS keychain. Used as-is — **no native dependency is bundled** by the framework (see below).

A backing the store cannot use stops startup with a message naming it, such as `secureStore.sqlite.path: Too small: expected string to have >=1 characters`, `secureStore.redis.host: ...` (the secure store's `redis` takes `host` / `port`, not a `url`) or `secureStore.backend must implement get/set/delete/list (SecureStoreBackend)`; `createSecureStore()` refuses one with `SecureStoreConfigError` (`SECURE_STORE_CONFIG_INVALID`). Up to 1.10 such a config kept the secrets in memory, with no error. A config naming more than one backing stops startup too (`secureStore takes one backing, not sqlite and redis`); up to 1.10 the server used the first of `sqlite`, `redis` and `backend` that validated, and `createSecureStore()` the custom `backend` over the others. A backing left `undefined` still selects the memory store. In the browser build (`create()` in a page), a `{ redis }` or `{ sqlite }` secure store stops startup with the server's one `BrowserStoreUnavailableError`, naming `auth.secureStore: 'memory'`; up to 1.10 it failed with the storage layer's module or connection error.

Scope (`scope`, identity is hashed into the namespace, never stored raw):

- `user` (default) -- keyed by the authenticated `sub`; anonymous requests read empty / skip writes.
- `session` -- keyed by the transport `sessionId`.
- `global` -- one server-wide namespace.

`this.secureStore` API: `get<T>(key)` -> `Promise<T | undefined>`, `set<T>(key, value, { ttlMs? })`, `delete(key)` -> `Promise<boolean>`, `list()` -> `Promise<string[]>`. Object configs also accept `ttlMs` (default write TTL) and `encryption.pepper` (overrides `VAULT_SECRET`, else `JWT_SECRET`; a blank pepper or variable counts as unset). Their `keyPrefix` starts every key; by default it is `mcp:secret:<hash>:`, which names the server by its `info.name`, so servers on one store keep their secrets apart, also with `scope: 'global'`. A secret opens only under the name it was set under. One that a version before 2.0.0 wrote is bound to no name and reads as missing, with one warning in the log, unless `encryption.earlierValues: 'rewrite'` is set, which binds it when it is read; remove the option once the secrets you keep were read. Such a secret of a 1.x server, under `mcp:secret:`, then counts until its key is set or deleted; with a `keyPrefix` of your own nothing else is read.

**OS keychain is pluggable, not bundled.** FrontMCP does not ship `keytar`/`wincred`/`libsecret`. To back the store with an OS keychain, pass `secureStore: { backend: myKeychainBackend }` where `myKeychainBackend` implements `SecureStoreBackend` (you load the native peer-dep). A backend deals only in `(namespace, key) → string`; the accessor resolves the namespace and JSON-serializes values. Backends that cannot honor a TTL (an OS keychain) ignore the `ttlMs` argument; OS keychains rely on the OS for at-rest encryption rather than `VaultEncryption`.

## Mode 4: Remote

Remote mode runs a local OAuth 2.1 server that **proxies user authentication to a
single mandatory upstream IdP**. `GET /oauth/authorize` redirects **straight to
the upstream IdP** — there is no FrontMCP login page and no provider-selection
page. The IdP returns to `/oauth/provider/{id}/callback`; FrontMCP exchanges the
code, stores the upstream tokens encrypted (server-side), derives the session
identity (`sub`/`email`/`name`) from the **upstream user**, and mints its own
session token for the MCP client: an access token that lasts an hour, signed with
HS256 and `JWT_SECRET`, or with `local.signKey` when set, and a refresh token that
lasts 30 days (rotated on each use, until 90 days after the sign-in; see refresh token families under Mode 3). The
IdP controls only the upstream tokens' lifetime.

```typescript
@FrontMcp({
  info: { name: 'srv', version: '1.0.0' },
  apps: [MyApp],
  auth: {
    mode: 'remote',
    provider: 'https://auth.example.com',
    clientId: 'xxx', // pre-registered (or omit it and set providerConfig.dcrEnabled)
    clientSecret: process.env['OAUTH_CLIENT_SECRET'],
    scopes: ['openid', 'profile', 'email'],
    providerConfig: { id: 'idp' }, // stable provider id (defaults to provider host)
  },
})
class Server {}
```

- `provider` -- the upstream OAuth 2.1 authorization server base URL. The endpoints
  `providerConfig.{authEndpoint,tokenEndpoint,userInfoEndpoint,jwksUri}` does not set are read from its RFC 8414
  or OpenID metadata, and startup fails without it (BC2-024); `providerConfig.discoveryEnabled: false` derives
  them from it (`/authorize`, `/token`, `/userinfo`, `/.well-known/jwks.json`) instead.
- `clientId` -- the OAuth client identifier **pre-registered** with the provider.
- `providerConfig.id` -- stable id used by tools: `this.orchestration.getToken('idp')`. Remote mode has one
  provider, so `getToken()` and `tryGetToken()` without an id read it too (since 1.15.2; up to 1.15.1
  `getToken()` threw `NoProviderIdError` and `tryGetToken()` answered `null`).

Tools read the upstream IdP token (never exposed to the LLM) via the orchestration
accessor:

```typescript
@Tool({ name: 'whoami' })
class Whoami extends ToolContext {
  async execute() {
    const token = await this.orchestration.tryGetToken('idp');
    if (!token) return { error: 'Re-authenticate' }; // the provider refused to renew it
    return await (
      await this.fetch('https://auth.example.com/userinfo', {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
  }
}
```

An expired upstream token (or one within `refresh.skewSeconds` of expiry: default 60,
never negative) is renewed with the provider's refresh token when a tool reads it;
`refresh: { enabled: false }` turns that off. When the client refreshes FrontMCP's
own token at `/oauth/token`, the upstream tokens move to the new token. They leave the
old token only once the refresh token has been rotated, so a failed refresh can be
retried with the same refresh token; of two redemptions of one refresh token at once,
one may get `invalid_grant`. Of the instances that share a `tokenStorage` with atomic
operations (Redis, SQLite), one renews an upstream token and the others use the new one,
as a provider may accept each refresh token once.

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
```

## OAuth Local Dev Flow

For local development with `remote` or `transparent` mode, you can skip the full OAuth flow by setting the environment to development:

```typescript
@App({
  auth: {
    mode: 'remote',
    provider: 'https://auth.example.com',
    clientId: 'dev-client-id',
  },
})
class MyApp {}
```

When `NODE_ENV=development`, FrontMCP relaxes token validation to support local identity provider instances (e.g., a local Keycloak or mock OAuth server). Tokens are still validated, but HTTPS requirements and strict issuer checks are loosened.

## DPoP-Bound Tokens (`auth.dpop`, from 2.0)

DPoP (RFC 9449, the MCP DPoP extension SEP-1932, still a draft) binds an access token to a key the client holds, so a leaked token is useless without it. Set `auth.dpop` in `transparent`, `local` or `remote` mode:

```typescript
auth: {
  mode: 'transparent',
  provider: 'https://auth.example.com',
  expectedAudience: 'https://mcp.example.com/mcp',
  dpop: { required: true, algorithms: ['ES256', 'PS256'] }, // both optional
},
```

- A token bound to a key (`cnf.jkt`) is accepted only with `Authorization: DPoP <token>` and a `DPoP` proof by that key for this request: `typ` `dpop+jwt`, an allowed asymmetric algorithm, a public key in the header, `htm` and `htu` this request's method and URL (query ignored), `iat` within `proofMaxAgeSeconds` (default and maximum 300), `ath` the token's hash, and a `jti` not seen before. Anything else answers 401 with `WWW-Authenticate: DPoP error="invalid_dpop_proof", algs="...", resource_metadata="..."`.
- A bound token sent as a bearer token is refused with `invalid_token`, also on a server without `auth.dpop` (BC2-080), and so is an unbound token sent with the `DPoP` scheme. A token bound another way (a `cnf` without `jkt`, such as the client certificate of `x5t#S256`) is refused with either scheme, since no server checks that binding (BC2-266). `skillsConfig.auth: 'bearer'` takes no bound token of any kind. `required: true` refuses every token that is not bound. `/oauth/userinfo` checks a token in the same way, with a proof for its own URL.
- Each proof counts once, among all the instances that share a store. Local and remote mode keep a hash of the used proofs in the `tokenStorage`. Transparent mode, and a `tokenStorage` in memory, keep them where the server keeps its accepted [signed requests](../../frontmcp-development/references/create-workflow.md): `redis` (Upstash too), `sqlite`, `jobs.store`, `events.store` or `idempotency.store`. A server with none of them sets `idempotency: { store: { type: 'cloudflare-d1' } }` on Cloudflare Workers; this needs no idempotent tool. Without a store each instance remembers its own, and a serverless or edge server logs a warning at startup; in the deployment mode `distributed` the server does not start (since 2.0), unless `idempotency: { allowPerInstanceReplay: true }` is set.
- The store costs one write for each request with a bound token. When it fails, or does not answer within 5 seconds, the request gets `503` with the code `DPOP_PROOF_NOT_CHECKED`, not `401`: retry with a new proof, without signing in again (BC2-364).
- The protected resource metadata lists `dpop_signing_alg_values_supported` (and `dpop_bound_access_tokens_required: true` with `required`), and every 401 and 403 carries a `DPoP` challenge beside the Bearer one. The server issues no `DPoP-Nonce`.
- In local and remote mode, a token request with a `DPoP` proof for the token endpoint gets a token bound to its key (`token_type: 'DPoP'`, `cnf.jkt`), for every grant; a public client's refresh token is bound to the key too, so a refresh needs a proof by it. A wrong proof answers `400 invalid_dpop_proof`; without `auth.dpop` the header is ignored. An ID-JAG with `cnf.jkt` is redeemed only with a proof by that key. Discovery lists `dpop_signing_alg_values_supported`.

The client side is in `@frontmcp/auth`: `DpopKey.generate()` makes a non-extractable key pair, `key.proof(method, url, { accessToken, nonce })` signs a proof, and `dpopFetch(key, accessToken)` is a `fetch` for an MCP client transport that sends the token with the `DPoP` scheme and a fresh proof on every request, and retries once when a server answers `use_dpop_nonce` with a `DPoP-Nonce`.

## Stdio Callers (`auth.stdio`, from 2.0)

Over stdio no request carries a token, so every caller is anonymous unless `auth.stdio` names one. It is read once at startup, in any mode; a failure stops the server with a message on stderr, before it answers anything:

```typescript
@FrontMcp({
  auth: {
    mode: 'transparent',
    provider: 'https://auth.example.com',
    expectedAudience: 'https://mcp.example.com/mcp',
    stdio: { identity: 'env' }, // verifies FRONTMCP_STDIO_TOKEN as an HTTP bearer token
  },
})
```

| `identity`  | The caller                                                                                                                                                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'env'`     | A token verified exactly as an HTTP bearer is, by the configured mode: `auth.stdio.token`, else the `FRONTMCP_STDIO_TOKEN` variable. Missing, invalid or expired stops the server.                                         |
| `'os-user'` | The local OS user, unverified: `sub` is `os-user:<name>`, `iss` is `urn:frontmcp:os-user`, with no scopes or roles. Only a mode that admits anonymous callers accepts it (public, `allowAnonymous`, `allowDefaultPublic`). |
| a function  | `(env) => claims \| undefined`, sync or async: the claims are served as a verified token's (`sub` required). `undefined` leaves the caller anonymous. For a keychain or a CLI's stored login.                              |

The claims then go through the same steps as a token's over HTTP: `this.auth`, the authorities (`claimsMapping`), `auth.principal`, `auth.tenant`, per-user memory and credentials, and task ownership. The MCP client passes the token in the server's `env`:

```json
{
  "mcpServers": {
    "tasks": { "command": "npx", "args": ["-y", "tasks-mcp", "--stdio"], "env": { "FRONTMCP_STDIO_TOKEN": "<token>" } }
  }
}
```

In tests, `startRuntime('stdio', ...)` and `describeRuntimes` from `@frontmcp/testing` pass `connect({ token })` to the server process as `FRONTMCP_STDIO_TOKEN`.

## Signing a CLI or Desktop Client In (`@frontmcp/auth/native`)

The modes above are the server's half. A command-line or desktop client that signs its user in at an authorization server (FrontMCP in `local` or `remote` mode, or your identity provider in front of a `transparent` server) uses `signInNative` from `@frontmcp/auth/native` (RFC 8252):

```typescript
import { fileTokenStore, getNativeTokens, signInNative } from '@frontmcp/auth/native';

const options = {
  issuer: 'https://auth.example.com', // endpoints come from its RFC 8414 / OpenID metadata
  clientId: 'tasks-cli',
  scopes: ['openid', 'tasks:read'],
  resource: 'https://mcp.example.com/mcp', // RFC 8707, on the authorization and token requests
  store: fileTokenStore(`${process.env['HOME']}/.tasks-cli/tokens.json`), // mode 0600; default: in memory
};

// Kept tokens, refreshed when they expire within a minute; else a browser sign-in
const tokens = (await getNativeTokens(options)) ?? (await signInNative(options));
```

- `signInNative` always runs the browser flow: S256 PKCE, a random `state`, and a one-shot listener on `http://127.0.0.1:<port>/callback`, on any free port unless `redirectPort` names one or a range (`[17830, 17850]`). Register that loopback redirect at the provider. Only a response that carries the sign-in's own `state` settles it (from 1.14): any other request to the listener is answered `400`, and the listener keeps waiting for the response until the timeout. It checks the response's RFC 9207 `iss` when present (or promised by the metadata), and stores the tokens under the issuer, client ID, resources and `audience` (`storeKey` overrides), so pass the same `audience` to `getNativeTokens` and `signOutNative`.
- `getNativeTokens` returns the stored tokens, refreshing them first when the access token expires within a minute (one read and refresh for concurrent callers, after a sign-in or sign-out queued before it); without a refresh token, the access token is returned until it expires. `undefined` when there are none, when they expired and cannot be refreshed, or when the provider refused the refresh token, which is then dropped. Stored tokens of another issuer or client ID than the options name count as none (from 1.14), and a refresh goes to the stored token endpoint only when it is on the issuer's origin or is the one the issuer's metadata names now. `signOutNative` forgets them, once a refresh in flight is done.
- The metadata's `issuer` must be the issuer exactly as configured, trailing slash included (RFC 8414 §3.3). The issuer must be HTTPS, or HTTP on a loopback host for a local development server; its endpoints must be HTTPS too, and may be HTTP on a loopback host only when the issuer is (an https issuer cannot send codes or refresh tokens in the clear to a local port). A server that lists `code_challenge_methods_supported` without `S256`, or gives it or `authorization_response_iss_parameter_supported` a wrong type, is refused. Errors are `NativeSignInError` with an OAuth `code` (`access_denied`, `invalid_grant`, ...) or `discovery_failed`, `insecure_url`, `invalid_port`, `browser_launch_failed`, `opened_elsewhere`, `invalid_url`, `issuer_mismatch`, `missing_code`, `port_unavailable`, `timeout`, `invalid_token_response`, `unsafe_token_file` (up to 1.13 a callback without the right state also ended the sign-in, with `state_mismatch`).
- The authorization URL, with its `state`, is on no command line that another user of the machine can read: macOS gets it on the standard input of `osascript`, and elsewhere `xdg-open` gets `http://127.0.0.1:<port>/callback/open`, which sends one browser on. A second request for it gets `404` and a page that says so, and the sign-in rejects with `opened_elsewhere`: start it again. On Linux the listener refuses a browser that the system shows as another user's (`403` and a page that says so; root, the user who signed in to the machine and the one who ran `sudo` count as the same one) (BC2-550). For a URL the user carries to a browser by hand, set `callbackFromAnyUser: true`.
- Where the system does not tell users apart, the listener answers every local client, `/callback/open` included: on a Unix other than macOS and Linux, where `/proc/net/tcp` cannot be read or does not hold the connection in five reads over 200 ms (a browser outside the Linux system, such as one of Windows with WSL's mirrored network, or in another network namespace), and for a program of root that does not know who signed in, such as one in a container. The first request to the listener then completes the sign-in. On a shared machine of that kind, show the URL in `openBrowser` and don't call `openPage()`, and show the user the account that the tokens name (the `login` of a built CLI prints it).
- `openBrowser(url, openPage)` replaces the system browser, for example to print the URL; `openPage()` opens the page as described above, and rejects with `browser_launch_failed` when its launcher fails or is blocked, such as `osascript` by a security tool. Without `openBrowser` the sign-in then fails, so show the URL: `openBrowser: (url, openPage) => openPage().catch(() => console.log('Open', url))`. `openSystemBrowser(url)` passes any URL on the command line of the launcher (it opens http and https URLs only and refuses anything else with `invalid_url` before a launcher starts, from 1.14, fails with `browser_launch_failed` when its launcher exits with an error, and takes up to 2 seconds to resolve when the launcher keeps running). `timeoutMs` (default 120000) bounds the wait; `audience` is sent for providers that want it instead of `resource`; `clientSecret` for a provider that gives native apps one. A custom `store` implements `get`, `set` and `delete` of a `NativeTokenSet` per key.
- `fileTokenStore` writes its file `0600`, and refuses with `unsafe_token_file` a file at its path that is a link, belongs to another user, or is open to the group or others (from 1.14; not on Windows): remove such a file and sign in again. It is for one process at a time, such as one run of a CLI: its updates are atomic and one at a time within a process, but two processes that update the file at once can each replace the other's update, and two that refresh the same tokens at once make the provider refuse the second refresh token, ending that sign-in. For tokens several processes share, pass a custom `store` over storage with transactional updates.

A `--target cli` build can use it for its `login` command with `cli.oauth.nativeSignIn: true` (see `build-for-cli` in `frontmcp-deployment`).

## Multi-App Auth

Each `@App` in a FrontMCP server can have a different auth configuration. This is useful when a single server hosts multiple logical applications with different security requirements:

```typescript
@App({
  name: 'public-api',
  auth: {
    mode: 'public',
    sessionTtl: 3600,
    anonymousScopes: ['read'],
  },
  tools: [PublicSearchTool, PublicInfoTool],
})
class PublicApi {}

@App({
  name: 'admin-api',
  auth: {
    mode: 'remote',
    provider: 'https://auth.example.com',
    clientId: 'admin-client',
  },
  tools: [AdminTool, ConfigTool],
})
class AdminApi {}
```

## Credential Vault (`this.authProviders`)

`this.authProviders` reads downstream API credentials the server acquires itself, from the providers registered in
`@FrontMcp({ authProvidersVault })`. It works in every auth mode, `public` included, and isn't filled by setting
`auth.mode`:

```typescript
@FrontMcp({
  info: { name: 'github-server', version: '1.0.0' },
  apps: [GithubApp],
  authProvidersVault: {
    providers: [
      {
        name: 'github',
        scope: 'user', // 'global' | 'user' | 'session'
        loading: 'lazy',
        factory: async ({ userSub }) => {
          const token = userSub ? await githubTokenOf(userSub) : undefined;
          return token ? { type: 'bearer', token } : null;
        },
      },
    ],
  },
})
class Server {}

@Tool({ name: 'create_github_issue', authProviders: ['github'] })
class CreateGithubIssueTool extends ToolContext {
  async execute(input: { title: string; body: string }) {
    const github = await this.authProviders.get('github'); // ResolvedCredential | null
    const headers = await this.authProviders.headers('github'); // { Authorization: 'Bearer …' }
    // Use headers to call GitHub API
  }
}
```

The `authProviders` accessor (from `@frontmcp/auth`) exposes:

- `get(provider)` -- get the credential/token for a provider (`null` when the factory returns none).
- `headers(provider)` -- get pre-formatted auth headers for HTTP requests (`{}` when there is none).
- `has(provider)` -- check if a provider's credential is available.
- `refresh(provider)` -- force refresh the credential (the provider's `refresh`, else its `factory`). On a `global`
  provider it throws `CredentialChangeRefusedError` unless the provider sets `refreshableByCaller: true` (BC2-071).

The factory of a `user` or `session` provider gets the caller's `userSub`, `userEmail`, `userName` and `sessionId`; a
`global` provider's factory and `refresh` get none of them, only `vault` and `metadata` (BC2-071), and run outside the
request that needs the credential. The server keeps the credential it
returns, per scope: a `global` one for every caller, a `user` one for that user in any session, a `session`
one for that verified session; a signed-in caller without a verified session gets one `session` credential for all
its requests, kept by its `sub` together with its token's issuer when that is not the server's own (transparent mode
with `providerConfig.additionalIssuers` or `verifyIssuer: false`), so callers with one `sub` from two issuers don't share
it. A caller from the server's own issuer keeps the key it had, except on a server whose apps sign users in in more than one way, where the issuer of the app's sign-in is in it (BC2-243); up to 1.12.2 a caller from another issuer shared it,
and the `session` credentials it stored then are not found again. Later requests of the scope get it without running
the factory again, until it expires,
or, for a credential without an expiry, until the provider's `cacheTtl` passes (default `defaultCacheTtl`, one hour).
With a Redis or SQLite `tokenStorage`, the credentials go to that store, encrypted with a key derived from
`VAULT_SECRET`, never `JWT_SECRET`, so every instance on the store and a restart find them. Without `VAULT_SECRET` (an
empty or blank value counts as unset) or `authProvidersVault.keys`, production refuses to start (`VAULT_SECRET_REQUIRED`), and development and tests use a key
random to the process, with a startup warning; 1.x data written under `JWT_SECRET` reads with `VAULT_SECRET` set to its
value (BC2-025). `VAULT_SECRET_PREVIOUS` (comma-separated) or
`authProvidersVault.keys` (the current secret first, earlier ones after it; it replaces both variables) lists
earlier secrets, so a credential written under one is still read, and encrypted again under the current secret; see "Rotating the vault secret" in the `create-tool` auth-providers reference. Otherwise, or
with `authProvidersVault.useSharedStorage: false`, each server instance keeps its own, in memory. A `session` credential
of an anonymous caller without a verified session isn't kept.

`refresh(provider)` runs once per caller and provider, across requests and across instances that share the store:
the first takes a lock in the vault store (a key set only when absent, with a TTL) and refreshes; the others wait,
polling, and answer the credential it kept. The provider's `refresh` gets the credential the vault keeps as
`existingCredential` (a copy), and its result is written only while the vault still keeps that credential, in one
compare-and-set step on a store that has one (memory, Redis, Upstash, SQLite); otherwise the newer kept
credential is answered. A `set()`, `rotate()` or `revoke()` that lands meanwhile wins over the refresh. A lock lasts at
most `lockTtl`, an optional constructor option of `AuthProvidersVault` (default 15 seconds; not an `@FrontMcp` or
`authProvidersVault` setting), so a holder that stopped blocks the others no longer; a waiter refreshes without the
lock after twice that. On a store without an atomic set-if-absent (Cloudflare KV, or an adapter without
`expireIfEquals`), refreshes run one at a time per instance only, with a debug log, and the write is checked and then
made.

On a server without `authProvidersVault`, `get()` and `headers()` throw `AuthProvidersNotConfiguredError`, naming
the provider; uncaught, the client gets it under the code `AUTH_PROVIDERS_NOT_CONFIGURED`, with its message. A provider name listed twice is refused at startup. A name the vault doesn't register answers `null`,
so `@Tool({ authProviders })` and `@frontmcp/plugin-skilled-openapi` read the session credential vault's key of
that name instead.

## Upgrading to 1.15

1.15 changes no auth default. See `configure-http` (Upgrading to 1.15) for the HTTP host and the notices.

- **Verifier claims that tell a person from a machine.** FrontMCP sets `gty`, `idtyp`, `client_id`, `azp`, `cid` and `appid` itself: a local `authenticate()` verifier's `claims` lose them before the token is issued, so a person's token never reads as a machine's ([BC2-007](https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-007-frontmcp-alone-sets-the-claims-that-tell-a-person-from-a-machine), [#1607](https://github.com/agentfront/frontmcp/pull/1607)). Give such a claim a name of your own (`upstream_client_id`). The 1.15 flag `future: { reservedClaims: true }` is the 2.0 behaviour and no longer an option: a config that still sets it logs one warning naming the entry.
- **Machine tokens.** `auth.clientCredentials: true` lets a `dcr.clients` entry that lists `client_credentials` in `grantTypes` get a token without a user; it is off by default ([#1602](https://github.com/agentfront/frontmcp/pull/1602)). `LocalDcrClient.redirectUris` is now optional on the type (BC-088), and still required by the config for an `authorization_code` client.
- **`AuthoritiesContextBuilder` with a `claimsResolver`** detects the principal of a caller without one from session verification from the merged claims, as without a resolver (BC-091).

## Upgrading to 1.14

- **Authorization rows are named by a keyed hash, and 1.13 rows are not read.** With a Redis or SQLite `tokenStorage`, the rows of authorization codes, pending authorizations and refresh tokens are named `oauth:<type>:<HMAC-SHA256(k, value)>` (see `tokenStorage` under [Mode 3: Local](#mode-3-local)), and their values hold no code or refresh token; up to 1.13 they were named by the value and held it. A row written by 1.13 is not read: a refresh token it issued is refused (`400 invalid_grant`), and each MCP client signs in again once after the upgrade. A code or pending authorization of 1.13 lasts at most 10 minutes anyway. The old rows expire on their own TTL (within 30 days).
- **Finish a rolling upgrade.** An instance still on 1.13 does not find a row a 1.14 instance wrote, and a 1.14 instance does not find one a 1.13 instance wrote: a code or refresh token issued on one is refused on the other (`invalid_grant`), and that client signs in again.
- **The secret the names derive from.** On a storage without its own encryption secret (Redis, or SQLite without `encryption`), the names derive from `JWT_SECRET`: changing it now also ends the stored refresh tokens, as it already ended the access tokens and the stored provider tokens. Setting `JWT_SECRET` on a server that ran without one renames the rows the same way. With SQLite `encryption`, the names derive from its `secret`, which already had to stay the same.
- **Row names are not values.** A row is found only under the name derived from the code or token presented, so the name of a row is not accepted in its place.
- **Refresh token families.** Presenting a refresh token after it was replaced revokes its family, the tokens that replaced it included, and presenting a code again revokes the family issued from it (see Mode 3). A client that refreshed with an old token and then retried with the new one now signs in again. `AuthorizationStore` has `revokeRefreshTokenFamily(familyId)` and `revokeReusedRefreshToken(token, clientId)` (the client that presents it, from 2.0: a token never issued to this client ends no family), `revokeRefreshToken(token)` revokes the token's family too, `RefreshTokenRecord` has `familyId`, and a code records `refreshTokenFamilyId` instead of `issuedRefreshToken`; no store sets `previousToken` or `issuedRefreshToken` any more (both deprecated). From 2.0 a store also has `updatePendingAuthorization(record)`, which keeps a changed sign-in only while the store still has its record, and `deletePendingAuthorization(id)` returns `true` from the one call that removed the record, else `false`: a sign-in gives its code only after `true`.
- **Registrations are bounded.** `POST /oauth/register` refuses a `client_name` over 256 characters, a `scope` over 1024, more than 10 `redirect_uris` or one over 2048 characters (`400`), and drops unknown metadata fields. A registration no token was issued to lasts an hour in the token storage, and makes way for a new one in memory once `maxDynamicClients` is reached; with a Redis or SQLite `tokenStorage` the instances accept at most `maxDynamicClients` registrations an hour between them. A stored client that `/oauth/register` would refuse now is not read. A client that registered and never signed in within the hour registers again.
- **Constructing a store yourself.** `StorageAuthorizationStore` takes `keyHashSecret` in its options, and `RedisAuthorizationStore` takes `{ keyHashSecret }` as its third argument; without one, the names are hashed under a fixed key.
- **A custom sign-in page is styled inline, under the inline policy.** `baseLayout` (and `createLayout`, `authLayout`, `centeredCardLayout`, `wideLayout`, `extraWideLayout`) from `@frontmcp/auth` inline FrontMCP's stylesheet and a system font stack by default (`inlineStyles: true`), and `builtInAuthPageHeaders()` sends `INLINE_AUTH_PAGE_CSP` by default, which allows no third-party host; up to 1.13 the layout loaded the Tailwind CDN script and Inter, and the headers sent `BUILT_IN_AUTH_PAGE_CSP`, which allows them. A page on both defaults stays consistent, and loads nothing from a third party. The inline stylesheet covers only the Tailwind classes the built-in pages use, and `theme.customCss` is plain CSS there (no `@apply`), so a page that uses other classes, or needs Inter, opts back in with both: `baseLayout(content, { ..., inlineStyles: false })` and `builtInAuthPageHeaders({ csp: 'cdn' })`. A page that sends `builtInAuthPageHeaders()` but writes its own markup loading a CDN needs `{ csp: 'cdn' }` or `{ csp: false }` too. `includeTailwind` and `includeFonts` apply only with `inlineStyles: false`.

## Common Patterns

| Pattern                     | Correct                                                                        | Incorrect                                                       | Why                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Session store in production | Use Redis or Upstash session store                                             | Use default in-memory session store                             | Sessions are lost on restart; in-memory does not survive process recycling                 |
| Secret management           | Load `clientId`, vault secrets, and Redis passwords from environment variables | Hardcode secrets in source code                                 | Hardcoded secrets leak into version control and are difficult to rotate                    |
| Audience validation         | Always set `expectedAudience` in transparent/remote mode                       | Omit the audience field                                         | Without audience validation, tokens issued for any audience would be accepted              |
| Auth mode for development   | Use `public` mode or local OAuth mock for dev environments                     | Use `remote` mode pointing at production IdP during development | Avoids accidental production token usage and simplifies local iteration                    |
| Local-mode signing secret   | Set a stable `JWT_SECRET` (e.g. `openssl rand -hex 32`) in env                 | Leave `JWT_SECRET` unset in a long-lived deployment             | Unset means a random per-process HS256 secret; every restart invalidates all issued tokens |

## Verification Checklist

**Configuration**

- [ ] Auth mode is set to the correct value for the deployment target (`public`, `transparent`, `local`, or `remote`)
- [ ] `provider` URL is set when using `transparent` or `remote` mode
- [ ] `clientId` is configured when using `remote` mode
- [ ] `expectedAudience` is set when using `transparent` mode

**Security**

- [ ] No secrets are hardcoded in source files -- all loaded from environment variables
- [ ] `JWT_SECRET` is set to a stable strong random value when using `local`/`remote` mode (otherwise tokens are invalidated on every restart)
- [ ] Production deployments use Redis or Upstash for session storage, not in-memory

**Runtime**

- [ ] Server starts without auth-related errors in the console
- [ ] Tokens are validated correctly (test with a valid and an invalid token)
- [ ] Downstream credential vault returns tokens for configured providers
- [ ] Multi-app configurations route requests to the correct auth mode per app

## Troubleshooting

| Problem                                       | Cause                                                                                                                                                                            | Solution                                                                                                                                                                      |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JWKS fetch failed` error on startup          | The `provider` URL is unreachable or does not serve `/.well-known/jwks.json`                                                                                                     | Verify the provider URL is correct and accessible from the server; check network/firewall rules                                                                               |
| Tokens rejected with `invalid audience`       | The `expectedAudience` value does not match the `aud` claim in the token                                                                                                         | Align the `expectedAudience` config with the audience value your identity provider sets in tokens                                                                             |
| Sessions lost after server restart            | Using the default in-memory session store in production                                                                                                                          | Switch to Redis or Upstash session store via `configure-session` reference                                                                                                    |
| Local-mode tokens invalid after restart       | `JWT_SECRET` unset (random per-process secret) and/or `tokenStorage: 'memory'`                                                                                                   | Set a stable `JWT_SECRET`; use `tokenStorage: { sqlite: { path } }` or `{ redis }` to persist codes/refresh tokens                                                            |
| OAuth redirect fails in local dev             | `remote` mode requires HTTPS and reachable callback URLs                                                                                                                         | Set `NODE_ENV=development` to relax HTTPS requirements, or use a local OAuth mock server                                                                                      |
| Sign-in refused: "started in another browser" | The sign-in binding cookie is missing: `frontmcp_signin_<id>`, or `__Host-frontmcp_signin_<id>` over https (only that name counts there, so a sibling subdomain cannot plant it) | Start and finish the sign-in in one browser with cookies on, at the issuer's host; behind a proxy, pin `FRONTMCP_PUBLIC_URL` and forward `x-forwarded-proto` on every request |

## Examples

| Example                                                                            | Level        | Description                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`multi-app-auth`](../examples/configure-auth/multi-app-auth.md)                   | Advanced     | Configure a single FrontMCP server with multiple apps, each using a different auth mode -- public for open endpoints and remote for admin endpoints.                                        |
| [`public-mode-setup`](../examples/configure-auth/public-mode-setup.md)             | Basic        | Set up a FrontMCP server with public (unauthenticated) access and anonymous scopes.                                                                                                         |
| [`remote-oauth-with-vault`](../examples/configure-auth/remote-oauth-with-vault.md) | Intermediate | Configure a FrontMCP server with local OAuth orchestration of an upstream provider and read the downstream provider token in a tool via this.orchestration.getToken.                        |
| [`local-credential-vault`](../examples/configure-auth/local-credential-vault.md)   | Intermediate | Persist a per-session credential from a local authenticate() verifier into the built-in encrypted vault and read it from a tool via this.credentials.                                       |
| [`local-secure-store`](../examples/configure-auth/local-secure-store.md)           | Intermediate | Configure the general session secure-secret store (this.secureStore) with a pluggable backing (memory / sqlite / redis / custom OS-keychain) and read/write user-typed secrets from a tool. |

> See all examples in [`examples/configure-auth/`](../examples/configure-auth/)

## Reference

- Docs: [Authentication Overview](https://frontmcp.dev/reference/auth)
- Related skills: `configure-session`, `create-plugin`
