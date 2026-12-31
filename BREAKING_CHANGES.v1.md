# Breaking Changes - FrontMCP v1.0.0

> This document is generated from `breaking-changes.v1.json`. Do not edit manually.

An entry with **Automatic fix: yes** is one `frontmcp upgrade` changes in your code for you; it lists every other entry for
you to change by hand.

---

## BC-001: Remove @frontmcp/plugins meta-package

**Package:** `@frontmcp/plugins` | **Category:** removal | **Severity:** high

Replace all @frontmcp/plugins imports with direct plugin package imports: @frontmcp/plugin-cache, @frontmcp/plugin-codecall, @frontmcp/plugin-dashboard, @frontmcp/plugin-remember.

**Before:**

```typescript
import { CachePlugin } from '@frontmcp/plugins';
```

**After:**

```typescript
import { CachePlugin } from '@frontmcp/plugin-cache';
```

**Automatic fix:** no

---

## BC-002: Remove LoadSkillTool alias

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** low

Rename LoadSkillTool to LoadSkillsTool (note the plural 's').

**Before:**

```typescript
import { LoadSkillTool } from '@frontmcp/sdk';
```

**After:**

```typescript
import { LoadSkillsTool } from '@frontmcp/sdk';
```

**Automatic fix:** no

---

## BC-003: Remove ContextStorage alias

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** low

Rename ContextStorage to FrontMcpContextStorage.

**Before:**

```typescript
import { ContextStorage } from '@frontmcp/sdk';
```

**After:**

```typescript
import { FrontMcpContextStorage } from '@frontmcp/sdk';
```

**Automatic fix:** no

---

## BC-004: Remove authInfo getter on ExecutionContextBase

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** medium

Replace direct property access `this.authInfo` with method call `this.getAuthInfo()` in tool/resource/prompt contexts.

**Before:**

```typescript
this.authInfo;
```

**After:**

```typescript
this.getAuthInfo();
```

**Automatic fix:** no

---

## BC-005: Remove session token from FrontMcpTokens

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** low

Remove any references to FrontMcpTokens.session.

**Before:**

```typescript
FrontMcpTokens.session;
```

**After:**

```typescript
No replacement - session token was unused.
```

**Automatic fix:** no

---

## BC-006: Remove session/request aliases on ProviderViews

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** medium

Replace `views.session` and `views.request` with `views.context`.

**Before:**

```typescript
views.session or views.request
```

**After:**

```typescript
views.context;
```

**Automatic fix:** no

---

## BC-007: Remove deprecated createTemplateHelpersLocal from SDK

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** low

Use createTemplateHelpers from @frontmcp/uipack/runtime instead of the deprecated local version.

**Before:**

```typescript
import { createTemplateHelpersLocal } from '@frontmcp/sdk';
```

**After:**

```typescript
import { createTemplateHelpers } from '@frontmcp/uipack/runtime';
```

**Automatic fix:** no

---

## BC-008: Remove legacy SSE transport

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** high

Replace SSEServerTransport with RecreateableSSEServerTransport which supports session recreation.

**Before:**

```typescript
import { SSEServerTransport } from '@frontmcp/sdk';
```

**After:**

```typescript
import { RecreateableSSEServerTransport } from '@frontmcp/sdk';
```

**Automatic fix:** no

---

## BC-009: Remove CimdCache alias

**Package:** `@frontmcp/auth` | **Category:** removal | **Severity:** low

Rename CimdCache to InMemoryCimdCache, or use the createCimdCache factory function.

**Before:**

```typescript
import { CimdCache } from '@frontmcp/auth';
```

**After:**

```typescript
import { InMemoryCimdCache } from '@frontmcp/auth';
```

**Automatic fix:** no

---

## BC-010: Remove dev-key-persistence module

**Package:** `@frontmcp/auth` | **Category:** removal | **Severity:** medium

Replace loadDevKey/saveDevKey/deleteDevKey with createKeyPersistence() from @frontmcp/utils.

**Before:**

```typescript
import { loadDevKey, saveDevKey } from '@frontmcp/auth';
```

**After:**

```typescript
import { createKeyPersistence } from '@frontmcp/utils';
```

**Automatic fix:** no

---

## BC-011: Remove TransportIdGenerator.\_mode parameter

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

Remove the \_mode parameter from TransportIdGenerator.createId() calls.

**Before:**

```typescript
TransportIdGenerator.createId('jwt');
```

**After:**

```typescript
TransportIdGenerator.createId();
```

**Automatic fix:** no

---

## BC-012: Remove WidgetServingModeLegacy type alias

**Package:** `@frontmcp/uipack` | **Category:** removal | **Severity:** low

Use WidgetServingMode instead of WidgetServingModeLegacy. Remove 'mcp-resource' value references.

**Before:**

```typescript
WidgetServingModeLegacy;
```

**After:**

```typescript
WidgetServingMode;
```

**Automatic fix:** no

---

## BC-013: Remove RuntimePayload interface

**Package:** `@frontmcp/uipack` | **Category:** removal | **Severity:** medium

Replace RuntimePayload with the appropriate specific runtime type.

**Before:**

```typescript
import { RuntimePayload } from '@frontmcp/uipack';
```

**After:**

```typescript
Use the specific runtime types instead.
```

**Automatic fix:** no

---

## BC-014: Remove legacy renderer asset fields

**Package:** `@frontmcp/uipack` | **Category:** removal | **Severity:** medium

Remove legacy asset fields from renderer configuration. Use the CDN resource system for runtime dependencies.

**Before:**

```typescript
(reactRuntime, reactDomRuntime, markdownEngine, handlebarsRuntime);
```

**After:**

```typescript
Use the CDN resource system instead.
```

**Automatic fix:** no

---

## BC-015: Remove legacy build options

**Package:** `@frontmcp/uipack` | **Category:** removal | **Severity:** medium

Remove deprecated build options: sampleInput, sampleOutput, injectAdapters, minify, platform.

**Before:**

```typescript
(sampleInput, sampleOutput, injectAdapters, minify, platform);
```

**After:**

```typescript
Use the updated build API.
```

**Automatic fix:** no

---

## BC-016: Remove buildToolUIMulti and legacy build types

**Package:** `@frontmcp/uipack` | **Category:** removal | **Severity:** medium

Replace buildToolUIMulti with individual buildToolUI calls. Remove BuildTargetPlatform, MultiBuildOptions, MultiBuildResult type imports.

**Before:**

```typescript
import { BuildTargetPlatform, buildToolUIMulti } from '@frontmcp/uipack';
```

**After:**

```typescript
Use buildToolUI with individual targets.
```

**Automatic fix:** no

---

## BC-017: Remove frontmcp/\* meta keys

**Package:** `@frontmcp/uipack` | **Category:** removal | **Severity:** low

Replace frontmcp/_ meta keys with ui/_ prefixed keys.

**Before:**

```typescript
FrontMCPMetaFields interface
```

**After:**

```typescript
Use ui/* prefixed meta keys.
```

**Automatic fix:** no

---

## BC-018: Remove deprecated transpiler functions

**Package:** `@frontmcp/uipack` | **Category:** removal | **Severity:** low

Replace executeTranspiledCode and transpileAndExecute with the bundler API.

**Before:**

```typescript
import { executeTranspiledCode, transpileAndExecute } from '@frontmcp/uipack';
```

**After:**

```typescript
Use the bundler API instead.
```

**Automatic fix:** no

---

## BC-019: Remove DataTransformOptions alias

**Package:** `@frontmcp/adapters` | **Category:** removal | **Severity:** low

Rename DataTransformOptions to ResponseTransformOptions.

**Before:**

```typescript
import { DataTransformOptions } from '@frontmcp/adapters';
```

**After:**

```typescript
import { ResponseTransformOptions } from '@frontmcp/adapters';
```

**Automatic fix:** no

---

## BC-020: Remove dataTransforms field alias

**Package:** `@frontmcp/adapters` | **Category:** removal | **Severity:** low

Rename the dataTransforms field to responseTransforms in OpenAPI adapter configuration.

**Before:**

```typescript
dataTransforms: { ... }
```

**After:**

```typescript
responseTransforms: { ... }
```

**Automatic fix:** no

---

## BC-021: Remove deprecated reservePort

**Package:** `@frontmcp/testing` | **Category:** removal | **Severity:** low

Replace reservePort with acquirePort from the port registry.

**Before:**

```typescript
import { reservePort } from '@frontmcp/testing';
```

**After:**

```typescript
import { acquirePort } from '@frontmcp/testing';
```

**Automatic fix:** no

---

## BC-022: Remove legacy test constants

**Package:** `@frontmcp/testing` | **Category:** removal | **Severity:** low

Remove references to EXPECTED_FRONTMCP_TOOLS_LIST_META_KEYS and EXPECTED_FRONTMCP_TOOL_CALL_META_KEYS.

**Before:**

```typescript
(EXPECTED_FRONTMCP_TOOLS_LIST_META_KEYS, EXPECTED_FRONTMCP_TOOL_CALL_META_KEYS);
```

**After:**

```typescript
No replacement - these constants are no longer needed.
```

**Automatic fix:** no

---

## BC-023: Remove ProviderScope.SESSION and ProviderScope.REQUEST

**Package:** `@frontmcp/di` | **Category:** removal | **Severity:** high

Replace ProviderScope.SESSION and ProviderScope.REQUEST with ProviderScope.CONTEXT. Both mapped to CONTEXT internally.

**Before:**

```typescript
scope: ProviderScope.SESSION or scope: ProviderScope.REQUEST
```

**After:**

```typescript
scope: ProviderScope.CONTEXT;
```

**Automatic fix:** no

---

## BC-026: Flatten auth modes

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** high

Replace mode: 'orchestrated' with mode: 'local' or mode: 'remote'. Remove the type sub-discriminator. Flatten remote provider fields to top level.

**Before:**

```typescript
auth: { mode: 'orchestrated', type: 'remote', remote: { provider: '...' } }
```

**After:**

```typescript
auth: { mode: 'remote', provider: '...' }
```

**Automatic fix:** no

---

## BC-027: Flatten remote provider fields to top level

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** high

Hoist remote.provider, remote.clientId, remote.clientSecret, remote.scopes to the top level of the auth config.

**Before:**

```typescript
auth: { mode: 'transparent', remote: { provider: '...', scopes: ['read'] } }
```

**After:**

```typescript
auth: { mode: 'transparent', provider: '...', scopes: ['read'] }
```

**Automatic fix:** no

---

## BC-028: Remove splitByApp auth restriction

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

Server-level auth is now allowed in splitByApp mode. Apps inherit server auth by default and can override per-app.

**Before:**

```typescript
splitByApp: true with auth?: never
```

**After:**

```typescript
splitByApp: true with server-level auth allowed
```

**Automatic fix:** no

---

## BC-029: Single source of truth for auth schemas

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

Import auth types from @frontmcp/auth instead of @frontmcp/sdk internal paths.

**Before:**

```typescript
Auth schemas duplicated in libs/sdk/src/common/types/options/auth/ and libs/auth/src/options/
```

**After:**

```typescript
Auth schemas only in libs/auth/src/options/, imported via @frontmcp/auth
```

**Automatic fix:** no

---

## BC-030: Simplify advanced config nesting

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** medium

Simplify tokenStorage and cimd cache configuration to use flattened format.

**Before:**

```typescript
tokenStorage: { type: 'redis', config: { host: '...' } }
```

**After:**

```typescript
tokenStorage: 'memory' | { redis: { host: '...' } };
```

**Automatic fix:** no

---

## BC-031: inputSchema accepts ZodRawShape only

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

Pass a plain object (ZodRawShape) to inputSchema instead of z.object(). Remove z.object() wrapper.

**Before:**

```typescript
inputSchema: z.object({ name: z.string() });
```

**After:**

```typescript
inputSchema: {
  name: z.string();
}
```

**Automatic fix:** no

---

## BC-032: Remove rawInputSchema/rawOutputSchema from user-facing API

**Package:** `@frontmcp/sdk` | **Category:** removal | **Severity:** low

Remove rawInputSchema and rawOutputSchema from @Tool() decorator options. Use inputSchema with ZodRawShape format.

**Before:**

```typescript
@Tool({ rawInputSchema: {...} })
```

**After:**

```typescript
Use inputSchema with ZodRawShape instead.
```

**Automatic fix:** no

---

## BC-033: HTTP server binds loopback by default

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** high

The HTTP transport now binds 127.0.0.1 unless told otherwise. A server that said nothing about security previously published itself on every interface, and since auth is opt-in that put unauthenticated tools, jobs and telemetry on the network by default. If your server must be reachable from another host — a container, a VM, behind a reverse proxy — set `http.security.bindAddress: 'all'` (or a specific address), or set the `FRONTMCP_BIND_ADDRESS=all` environment variable, which needs no rebuild and is the right fit for a Dockerfile or compose file. Distributed builds (`frontmcp build --target distributed`, which sets `FRONTMCP_DEPLOYMENT_MODE=distributed`) still bind all interfaces automatically. Local development and stdio transports are unaffected.

**Before:**

```typescript
// no security config → server bound 0.0.0.0 (all interfaces)
```

**After:**

```typescript
http: {
  security: {
    bindAddress: 'all',
  },
} // or FRONTMCP_BIND_ADDRESS=all
```

**Automatic fix:** no

---

## BC-034: HTTP server sends no CORS headers by default

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

CORS now defaults to off — no headers, so a browser will not let another origin read the response. The previous default reflected any request Origin, which meant any page a developer visited could read a local server's responses. If a browser on another origin needs access, configure it explicitly: `http.cors: { origin: [...] }`, or `http.cors: { origin: true }` to restore the old permissive behaviour. Non-browser clients are unaffected — CORS is not a server-side access control.

**Before:**

```typescript
// no cors config → { origin: true, credentials: false } (any origin reflected)
```

**After:**

```typescript
http: {
  cors: {
    origin: ['https://app.example.com'];
  }
}
```

**Automatic fix:** no

## BC-035: DNS-rebinding protection (Host validation) is on by default

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

DNS-rebinding protection (`http.security.dnsRebindingProtection`) now defaults to ON. A request whose `Host` (or `X-Forwarded-Host`) is not one this server answers to gets a 403, before routing and before the body is read. This closes GHSA-mc9g-v2cp-vfff: a malicious page can rebind its own domain to the victim's loopback address and reach a local MCP server as a same-origin service, and neither loopback binding nor CORS prevents it.

When `allowedHosts` is not configured it is derived from what the process actually listens on: the loopback aliases (`localhost`, `127.0.0.1`, `[::1]`, with and without the bound port). Matching is case-insensitive and treats `host` and `host:80`/`host:443` as equal. A Unix-socket listener derives nothing — the socket's filesystem permissions are the boundary and a rebound browser cannot reach it — so Host checking is skipped there.

A server bound to a routable address (`0.0.0.0`, `::`, a specific NIC) is reached under a hostname the process cannot know, so a DERIVED list is NOT enforced there: FrontMCP logs a warning and leaves Host checking off until you name the public host. Set `http.security.dnsRebindingProtection.allowedHosts` (or the `FRONTMCP_ALLOWED_HOSTS` env var) on a proxied deployment to turn it on — the bound NIC address is then added to the list alongside your public name. To opt out entirely, set `http.security.dnsRebindingProtection.enabled: false`.

Also fixed: `strict: true` previously derived a port-less allow-list (`['localhost', '127.0.0.1']`) and compared it against a raw `Host`, so it rejected every request on a non-default port.

**Before:**

```typescript
// no security config → Host/Origin never validated (any Host accepted)
```

**After:**

```typescript
http: {
  security: {
    dnsRebindingProtection: {
      allowedHosts: ['api.example.com'];
    }
  }
}
```

**Automatic fix:** no

## BC-036: Dashboard auth.enabled requires auth.token

**Package:** `@frontmcp/plugin-dashboard` | **Category:** change | **Severity:** medium

`dashboardAuthSchema` now rejects `auth.enabled: true` without a non-empty `auth.token`, so a half-configured dashboard fails at startup instead of serving. Previously the combination parsed cleanly and the token was never checked at all (GHSA-rgxj-434m-vxh3), so a dashboard an operator believed was protected was public. Set a token, or set `auth.enabled: false` if the dashboard is meant to be reachable without one.

Related: dashboard options are process-wide, and a second, CONFLICTING auth configuration in the same process now throws rather than silently replacing the first — accepting it would make one server's token valid on another's dashboard. Call `resetDashboardOptions()` between constructions if you build several servers serially.

**Before:**

```typescript
DashboardPlugin.init({ auth: { enabled: true } }); // parsed, and served the dashboard without a token
```

**After:**

```typescript
DashboardPlugin.init({ auth: { enabled: true, token: process.env.DASHBOARD_TOKEN } });
```

**Automatic fix:** no

## BC-037: register_job / register_workflow are no longer registered by default

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

`register_job` and `register_workflow` take a raw `script` string and register it as a dynamic job, so an MCP client that can reach them can run arbitrary code in the server process. They were added to the tool surface automatically whenever any app declared jobs (GHSA-58v2-gpcc-jmqv). They are now omitted unless the server opts in, and a call that reaches them without the opt-in fails with `DynamicJobRegistrationDisabledError`.

The opt-in is `jobs.allowDynamicRegistration`. It is in addition to — not instead of — the `create` permission check on the entry, so a server that turns it on still authorizes each registration.

The other management tools (`list_jobs`, `execute_job`, `get_job_status`, `remove_job`, and their `*_workflow` counterparts) are unaffected.

**Before:**

```typescript
@FrontMcp({ jobs: { enabled: true } }) // register_job and register_workflow were exposed
```

**After:**

```typescript
@FrontMcp({ jobs: { enabled: true, allowDynamicRegistration: true } })
```

**Automatic fix:** no

## BC-038: approval and featureFlag without a plugin that enforces them stop the server

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

A server now refuses to start with `UnenforcedMetadataError`, naming the entries, when a tool, resource, resource template, prompt, skill or agent declares metadata that only a plugin enforces and no plugin that enforces it reaches the entry. That metadata is `approval` (`@frontmcp/plugin-approval`), `featureFlag` (`@frontmcp/plugin-feature-flags`), and any key a plugin declares with `@Plugin({ enforcesMetadata })`. Previously the field did nothing: an `approval: true` tool ran for anyone, and a flagged-off entry was listed and served.

A plugin reaches an entry when it is installed on the server, on the entry's app, or on another app of the same server (the approval and feature-flag gates also cover apps that have no plugin of their own). With `splitByApp`, every app is a server of its own and needs its own plugin. A tool declared inside an `@Agent` is reached only by plugins installed on that agent.

`@Agent({ approval })` and `@Agent({ featureFlag })` now reach the agent's `invoke_<agent>` tool, so an installed plugin gates the agent like a tool. They were ignored before.

Install the plugin that enforces the field, or remove the field. A custom plugin that enforces a metadata key of its own declares it with `enforcesMetadata` on the plugin class whose hooks enforce it.

**Before:**

```typescript
@Tool({ name: 'wipe_disk', approval: true }) // no ApprovalPlugin installed: the tool ran without approval
```

**After:**

```typescript
@FrontMcp({ apps: [OpsApp], plugins: [ApprovalPlugin.init()] }) // or remove `approval` from the tool
```

**Automatic fix:** no

## BC-039: createFetchHandler() rejects a misconfigured server when it's called

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

On Node and Bun, `FrontMcpInstance.createFetchHandler()` now builds the server when it's called, so a misconfigured server (for example `approval` without its plugin, `authorities` without the `authorities` option, or a missing `JWT_SECRET` in production) rejects there with the same error `createDirect()` throws. Previously the handler was returned and its first request threw.

On edge isolates (Cloudflare Workers, Vercel Edge, Deno), the server is still built on the first request, because module evaluation there forbids timers, randomness and I/O. What the config settles on its own is checked when the handler is created (`assertStaticStartupConfig()`, which `createEdgeMcp()` also runs), and a build that fails later answers every request with a structured `500 server_misconfigured` and logs the error.

Let the awaited `createFetchHandler()` fail your startup (or catch it) instead of expecting the first request to report configuration errors.

**Before:**

```typescript
const handler = await FrontMcpInstance.createFetchHandler(config); // misconfigured: the first request threw
```

**After:**

```typescript
const handler = await FrontMcpInstance.createFetchHandler(config); // misconfigured: rejects here, like createDirect()
```

**Automatic fix:** no

## BC-040: availableWhen.surface holds for agents, jobs and HTTP triggers

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

`availableWhen.surface` now applies to every caller the docs list, not only MCP clients. The model an agent runs, and `this.callTool()` in an agent's own code, call on the `'agent'` surface; job and workflow steps on `'job'`; webhook handlers on `'http-trigger'`. A tool whose `surface` leaves one of them out is no longer offered to, or run for, that caller. A tool's own `this.callTool()` stays unrestricted. MCP Apps' `ui/callServerTool` counts as `'mcp'`, and a task keeps the surface of the call that created it. `getCallSurface()` now also works inside prompts.

List every surface that should reach an entry, for example `surface: ['mcp', 'agent']`.

**Before:**

```typescript
@Tool({ name: 'lookup', availableWhen: { surface: ['mcp'] } }) // an agent's model could still call it
```

**After:**

```typescript
@Tool({ name: 'lookup', availableWhen: { surface: ['mcp', 'agent'] } }) // reachable by MCP clients and agents
```

**Automatic fix:** no

## BC-041: An authorities rule that names an unknown profile stops the server

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

An `authorities` rule that names a profile not defined in `@FrontMcp({ authorities: { profiles } })`, alone or in a list, now stops the server at startup with `AuthConfigurationError: Invalid authorities rule: … names an unknown profile "admn"`, on every entry kind the startup check covers (tools, resources, resource templates, prompts, agents, tools inside agents and skills). Previously the server started and refused every caller at call time.

Fix the name, or define the profile.

**Before:**

```typescript
@Tool({ name: 'purge', authorities: 'admn' }) // started, then refused everyone
```

**After:**

```typescript
@Tool({ name: 'purge', authorities: 'admin' }) // an unknown name now stops the server at startup
```

**Automatic fix:** no

## BC-042: OAuth: tokens name the server's real address; public-mode and allowlist fixes

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

- Through `createFetchHandler()`, the resource URL and a token's `iss` come from the request's URL; they were `http://undefined` and the boot-time issuer. A configured `issuer` or `local.issuer`, else `FRONTMCP_PUBLIC_URL`, takes precedence on every entry point. A deployment that sets `FRONTMCP_PUBLIC_URL` without `local.issuer` now issues tokens with that `iss`, so tokens issued before the upgrade are refused once and clients refresh or sign in again.
- An explicit `auth: { mode: 'public' }` answers `/oauth/authorize` and `/oauth/token` like a server without `auth` (an anonymous code to loopback redirect URIs only) instead of 500. Static mode answers 400.
- A `dcr.allowedClientIds` refusal of a registered client using its own `redirect_uri` redirects there with `error=unauthorized_client`; it was a 400 page.
- `scopes_supported` in both discovery documents lists the literal `allowedScopes` entries. `*` globs are granted but not advertised.

**Before:**

```typescript
// createFetchHandler: tokens carried aud "http://undefined" and the boot-time iss
```

**After:**

```typescript
// createFetchHandler: aud and iss from the request URL, unless issuer/local.issuer or FRONTMCP_PUBLIC_URL is set
```

**Automatic fix:** no

## BC-043: OpenAPI adapter: a secured call needs a credential for its scheme on the request as sent

**Package:** `@frontmcp/adapters` | **Category:** change | **Severity:** medium

A secured operation is refused before any request, with `Authentication required for tool '…'`, unless the request as sent carries a credential for one of its schemes. Credentials can come from `staticAuth`, `authProviderMapper`, `securityResolver`, a header set by `additionalHeaders` or `headersMapper` (an API key in its named header, `Authorization` for bearer and OAuth2), or the tool input with `securitySchemesInInput` or `includeSecurityInInput`.

`passthroughCallerToken` fills only HTTP bearer schemes: an API-key or OAuth2 operation it can't satisfy is refused. Before, it was sent with no credential. When the server and the tool input both give a credential for a scheme, the server's wins. `securitySchemesInInput` is rated HIGH at startup, like `includeSecurityInInput`. `inputTransforms` and `headersMapper` also run for calls that are then refused.

Supply each scheme's credential from a server-side option.

**Before:**

```typescript
OpenapiAdapter.init({ ..., passthroughCallerToken: true }) // an API-key operation went out with no key
```

**After:**

```typescript
OpenapiAdapter.init({ ..., authProviderMapper: { ApiKeyAuth: (ctx) => keyFor(ctx) } }) // refused without a key
```

**Automatic fix:** no

## BC-044: CodeCall reports syntax_error and tool_error

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

CodeCall runs scripts with the tool namespaces and `throwOnError` of `@enclave-vm/core` 2.15.3. A parse error is now `syntax_error`, with the line and column in the script. A failing tool is `tool_error`, with the tool's error code (a time-out is `TIMEOUT`) and without the tool's arguments. The script's own errors stay `runtime_error`. Before, all three were `runtime_error`, and a tool time-out ended the script with status `timeout`.

A namespace call with `{ throwOnError: false }` returns the same `{ success, error }` shape as `callTool`. Namespaces whose tool names start with `_` aren't offered; call those tools with `callTool`.

Check `status` for the new kinds.

**Before:**

```typescript
if (result.status === 'runtime_error') {
  /* parse errors, tool failures and script errors */
}
```

**After:**

```typescript
switch (result.status) {
  case 'syntax_error':
  case 'tool_error':
  case 'runtime_error': /* ... */
}
```

**Automatic fix:** no

## BC-045: A request is in a session only if it presented one

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

A session counts as verified only when the request presented it (`mcp-session-id`, or a legacy SSE `sessionId`) and the server accepted it. Under MCP 2026-07-28, no request is in a session, even one that sends back an id the server issued. The id the server makes up for a request that has none is no longer a session.

State kept per session therefore falls back to the caller's identity: Remember `session` and `tool` memory, feature-flag targeting, approval session records, `CONTEXT` providers, elicitation owners, the secure store's `session` scope, and session-scoped auth-provider credentials. An unauthenticated caller without a session gets `RememberIdentityError` from Remember's session-scoped memory, and `SessionIdentityRequiredError` from the secure store's `session` scope. Legacy SSE sessions now count as verified, so approvals and rate-limit partitions apply per SSE session. A static-key caller is no longer anonymous: its results are cached `private`, and it can own 2026-07-28 tasks. `authInfoFromAuthorization(authorization, presentedSessionId?)` takes the presented id; without it, `extra.sessionId` isn't set.

For state that must outlive a request under 2026-07-28, sign callers in or use `user` scope.

**Before:**

```typescript
// 2026-07-28: every request got a new session id, so session-scoped memory lasted one request
```

**After:**

```typescript
// 2026-07-28: no session; session-scoped memory belongs to the signed-in caller (or refuses anonymous ones)
```

**Automatic fix:** no

## BC-046: Durable Object sessions serve only the caller that opened them

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A Durable Object's stateful MCP session (`createEdgeMcp({ sessions })`) serves only the caller that opened it. Its `Mcp-Session-Id` addresses the Durable Object but is not an id `session:verify` can check against the caller's token, so the `http:request` flow's new `checkPersistentSessionOwner` stage binds the session to the caller of its first request, before every protocol handler (MCP 2026-07-28 included): its verified issuer and subject (a token refresh keeps them), else its token (an anonymous grant). The owner is kept in the Durable Object's storage, so an instance rebuilt after eviction keeps it. Any other caller that presents the id gets `404` with JSON-RPC error `-32001 Session not found` on `POST`, `GET` and `DELETE`, and the owner's session is untouched. On a public server, an anonymous caller without a token has no identity to bind, so the unguessable session id remains the only credential. The owner can now end its session with `DELETE`; before, every `DELETE` of a Durable Object session answered 404.

A client that shares one session between users, or signs in as a different user mid-session, must `initialize` a new session.

**Before:**

```typescript
// any caller presenting a Durable Object session's Mcp-Session-Id reached its persistent transport
```

**After:**

```typescript
// only the caller that opened the session; anyone else gets 404 Session not found
```

**Automatic fix:** no

## BC-047: OAuth: one issuer for every entry point, and on every authorization response

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

Discovery (`/.well-known/oauth-authorization-server` `issuer`, protected resource metadata `authorization_servers`), the RFC 9207 `iss` on every authorization response, and token `iss` all use one order, on FrontMCP's Node server and under `createFetchHandler()` alike: `issuer` / `local.issuer`, then `FRONTMCP_PUBLIC_URL`, then `FRONTMCP_PUBLIC_HOST` (the boot-time issuer), then the request's origin. `FRONTMCP_PUBLIC_URL` now wins over `FRONTMCP_PUBLIC_HOST`; on the Node server with nothing pinned, the issuer follows the request instead of `http://localhost:<port>`; discovery names a configured `local.issuer`; and `expectedAudience` no longer pins the boot-time issuer (tokens name the address they were issued at, and any listed address's issuer, or the 1.8.4 boot-time one, is accepted). Error redirects now carry `iss` too, and the authorization server metadata advertises `authorization_response_iss_parameter_supported: true`.

Tokens minted by 1.8.4 on a Node server reached at another host than `localhost:<port>` carry the boot-time `iss` and are refused unless `expectedAudience` is set; clients re-authorize or refresh. In production, pin `FRONTMCP_PUBLIC_URL` or set `local.issuer`.

**Before:**

```typescript
// Node server: iss = http://localhost:3001 whatever the request; FRONTMCP_PUBLIC_HOST beat FRONTMCP_PUBLIC_URL; error redirects had no iss
```

**After:**

```typescript
// one order everywhere: issuer/local.issuer > FRONTMCP_PUBLIC_URL > FRONTMCP_PUBLIC_HOST > request origin; iss on every authorization response
```

**Automatic fix:** no

## BC-048: Protected resource metadata lists the scopes each auth mode grants

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

`scopes_supported` in the protected resource metadata no longer lists `openid`, `profile` and `email` in public, static and transparent mode. Public mode (or no `auth`) lists `anonymousScopes`, static mode `scopes`, transparent mode `requiredScopes` then `scopes`, each plus the `authProviders` scopes; local and remote mode list `allowedScopes` as before. An empty list leaves the field out. `ScopeEntry.getAllSupportedScopes()` now returns only the `authProviders` scopes.

**Before:**

```typescript
// scopes_supported: ['openid', 'profile', 'email', ...] in every mode
```

**After:**

```typescript
// scopes_supported: what the mode grants (anonymousScopes / scopes / requiredScopes + scopes / allowedScopes)
```

**Automatic fix:** no

## BC-049: MCP 2026-07-28 anonymous and static-key callers get no session

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

`session:verify` no longer mints an encrypted session for an MCP 2026-07-28 request, or for a skills HTTP request (`/skills`, `/llm.txt`, `/llm_full.txt` with `auth: 'inherit'`): it identifies the caller for that request only. `MCP_SESSION_SECRET` is therefore needed only for session clients (Durable Object sessions, protocol before 2026-07-28); before, an anonymous or static-key 2026-07-28 call, or a static-mode skills HTTP request, answered `500 SESSION_SECRET_REQUIRED` in production without it. Under 2026-07-28, `this.authInfo.sessionId` is the same per-request id as `this.context.sessionId`, and `verifiedSessionId` stays `undefined`; key state that must outlive a request on the caller, not on the session id.

**Before:**

```typescript
// production, no MCP_SESSION_SECRET: anonymous / static-key 2026-07-28 call -> 500 SESSION_SECRET_REQUIRED
```

**After:**

```typescript
// served; no session is minted for 2026-07-28 requests or skills HTTP requests
```

**Automatic fix:** no

## BC-050: `invoke_<agent>` runs the `agents:call-agent` flow

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Calling `invoke_<agent>` now runs the `agents:call-agent` flow after `tools:call-tool`, so `AgentCallHook` hooks and an agent class's own hooks on that flow run; before, the flow never ran. The agent's authorities, rate limit, concurrency and timeout are still applied once, by the tool flow. `this.context` now works inside an agent's own `execute()`.

**Before:**

```typescript
// invoke_<agent> called execute() directly: AgentCallHook hooks never ran, this.context threw in execute()
```

**After:**

```typescript
// invoke_<agent> runs tools:call-tool, then agents:call-agent (hooks run; gates applied once)
```

**Automatic fix:** no

## BC-051: Channel sources: webhooks are served, completions are delivered

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Channel `webhook` sources are served as `POST` routes on the HTTP server, guarded like `http.routes` (`throttle.ipFilter`). A webhook path on a FrontMCP path, or one shared by two channels, now fails startup. `createDirect`, stdio and `createFetchHandler` serve no webhook route. `agent-completion` and `job-completion` sources now deliver their events, only to the session that ran the agent or job; a run with no session is delivered to no one. Before, none of the three sources did anything.

**Before:**

```typescript
// webhook, agent-completion and job-completion channel sources never fired
```

**After:**

```typescript
// webhook: POST route (ipFilter-guarded); completions: delivered to the originating session
```

**Automatic fix:** no

## BC-052: Elicitation on a server-defaulted 2026-07-28 call without the capability

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

An unversioned call that is served as MCP 2026-07-28 only by default (`transport.defaultProtocolVersion`, the Worker default), from a client without the elicitation capability, now gets `ElicitationNotSupportedError` from `elicit()`, as a legacy-protocol call does, instead of `-32021` (missing elicitation capability). A client that declares 2026-07-28 itself still gets `-32021`.

**Before:**

```typescript
// header-less 2025-03-26 client via createFetchHandler: elicit() -> -32021
```

**After:**

```typescript
// ElicitationNotSupportedError, as for a legacy-protocol call
```

**Automatic fix:** no

## BC-053: Edge isolates answer a failed server build instead of throwing

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

On an edge isolate (`createEdgeMcp()`, `createFetchHandler()` / `@FrontMcp`, session Durable Objects), a server that fails to build no longer throws out of `fetch`. A configuration fault, now including a config the schema refuses (`CONFIG_INVALID`), answers `500 {"error":"server_misconfigured","code":...}`; anything else answers `503 {"error":"server_unavailable","code":"SERVER_START_FAILED"}` with `Retry-After`, without echoing the error. A failed build is kept, and refuses requests, for 1 s after the first failure, doubling up to 60 s, instead of being rebuilt by every request. Code that caught the rejected `fetch` promise should read the response status instead.

**Before:**

```typescript
// a build failure other than a startup check or missing secret: fetch() rejected, and every request rebuilt
```

**After:**

```typescript
// 500 server_misconfigured or 503 server_unavailable (Retry-After); rebuilds back off from 1 s to 60 s
```

**Automatic fix:** no

## BC-054: Browser builds run a workflow's ready steps one at a time

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In a browser build without `AsyncContext`, a workflow runs its ready steps one at a time whatever its `maxConcurrency`. Before, steps started together overlapped, failed the request-context overlap check and were retried, and a workflow could end `failed`. Node and Workers still run steps concurrently.

**Before:**

```typescript
// browser, no AsyncContext: parallel steps overlapped, failed and were retried
```

**After:**

```typescript
// browser, no AsyncContext: ready steps run one at a time
```

**Automatic fix:** no

## BC-055: skills/load reports tools the caller's surface hides as missing

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A skill's tool that `availableWhen.surface` doesn't offer the caller is reported in `missingTools`, with `available: false` and no input schema, from `skills/load`, the `skills:load` flow, `GET /skills/{id}` and `/llm_full.txt`; `isComplete` is then false. Before, it was reported as available, with its schema.

**Before:**

```typescript
// skills/load: a surface-hidden tool was listed as available, with its input schema
```

**After:**

```typescript
// listed in missingTools, available: false, no schema
```

**Automatic fix:** no

## BC-056: OpenAPI adapter: includeSecurityInInput as a list sends the listed credentials

**Package:** `@frontmcp/adapters` | **Category:** change | **Severity:** low

`generateOptions.includeSecurityInInput` as a list of scheme names now works like `securitySchemesInInput`: the listed schemes' values from the tool input are sent (before, they were added to the input schema and dropped). The schemes the list leaves out now need a credential source at startup (`authProviderMapper`, `staticAuth`, `additionalHeaders` / `headersMapper`, or `passthroughCallerToken` for bearer); before, a list skipped that check entirely. The startup warning names the listed schemes. Give the other schemes a credential source, or use `includeSecurityInInput: true`.

**Before:**

```typescript
// includeSecurityInInput: ['ApiKey'] -> argument in the schema, value never sent
```

**After:**

```typescript
// the listed schemes' input values are sent; the others need a credential source
```

**Automatic fix:** no

## BC-057: CodeCall reports the script's own lines, and tool_error has no toolInput

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

`illegal_access` messages name the script's own lines; before, they named lines of the enclave's transformed code (2 or more past the script's line). A line that is none of the script's is omitted. `tool_error` results never include `toolInput`; the schema field is optional and deprecated.

**Before:**

```typescript
// illegal_access at line 6 for a script's line 2; tool_error schema declared toolInput
```

**After:**

```typescript
// illegal_access at the script's own line; no toolInput
```

**Automatic fix:** no

## BC-058: 1.14: baseLayout styles inline, and builtInAuthPageHeaders() sends the inline CSP, by default

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** medium

A custom page built with `baseLayout` (or `createLayout`, `authLayout`, `centeredCardLayout`, `wideLayout`, `extraWideLayout`) inlines FrontMCP's stylesheet and a system font stack by default (`inlineStyles: true`), as the built-in sign-in and consent pages do since 1.13.2, and `builtInAuthPageHeaders()` sends `INLINE_AUTH_PAGE_CSP`, which allows no third-party host. Up to 1.13 the layout loaded the Tailwind CDN script from jsDelivr and Inter from Google Fonts, and the headers sent `BUILT_IN_AUTH_PAGE_CSP`, which allows them. The inline stylesheet covers only the Tailwind classes the built-in pages use, and `theme.customCss` is plain CSS there. A page that needs other classes or Inter sets `inlineStyles: false` on the layout and sends `builtInAuthPageHeaders({ csp: 'cdn' })`; `includeTailwind` and `includeFonts` apply only with `inlineStyles: false`. `{ csp: 'inline' }` and `{ csp: false }` work as before.

**Before:**

```typescript
baseLayout(html, { title }); // Tailwind CDN + Inter
builtInAuthPageHeaders(); // BUILT_IN_AUTH_PAGE_CSP (allows jsDelivr, Google Fonts)
```

**After:**

```typescript
baseLayout(html, { title }); // inline stylesheet, system fonts
builtInAuthPageHeaders(); // INLINE_AUTH_PAGE_CSP
// opt back in to the CDN:
baseLayout(html, { title, inlineStyles: false });
builtInAuthPageHeaders({ csp: 'cdn' });
```

**Automatic fix:** no

## BC-059: 1.14: MockOAuthServer requires S256 PKCE and honours resource indicators by default

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** medium

`MockOAuthServer` (from `@frontmcp/auth/testing` and `@frontmcp/testing`) uses `pkce: 'strict'` and `resourceIndicators: true` by default, so tests exercise what a real authorization server requires. An authorization request (or the manual sign-in form) without an S256 `code_challenge`, or with `plain`, is redirected back with `error=invalid_request`, a code needs a valid `code_verifier`, and the metadata lists `code_challenge_methods_supported: ['S256']`. A `resource` or `audience` on the authorization or token request becomes the access token's `aud`, and a token request naming a value the authorization request didn't name gets `invalid_target`; when the authorization request named none, the token request may name them instead. Up to 1.13 the mock accepted such a request and ignored `resource` and `audience` (1.13.2 warned once for each). Send S256 PKCE (`generatePkcePair()` from `@frontmcp/utils`), or opt out with `pkce: 'lenient'` and `resourceIndicators: false`. Neither default warns any more.

**Before:**

```typescript
new MockOAuthServer(factory, { autoApprove: true, testUser });
// /oauth/authorize without code_challenge -> code; resource ignored, aud = factory audience
```

**After:**

```typescript
new MockOAuthServer(factory, { autoApprove: true, testUser });
// /oauth/authorize without code_challenge -> error=invalid_request; aud = the request's resource
// keep 1.13's behaviour:
new MockOAuthServer(factory, { autoApprove: true, testUser, pkce: 'lenient', resourceIndicators: false });
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC-060: 1.14: better-sqlite3 is an optional peer of @frontmcp/storage-sqlite, and node:sqlite the default

**Package:** `@frontmcp/storage-sqlite` | **Category:** change | **Severity:** medium

`better-sqlite3` moved from the `optionalDependencies` of `@frontmcp/storage-sqlite` to its `peerDependencies`, marked optional in `peerDependenciesMeta`. Installing the package no longer builds the native module, and the stores open their files with Node's built-in `node:sqlite` by default. An installed `better-sqlite3` is still selected, and `FRONTMCP_SQLITE_DRIVER` (`node:sqlite` or `better-sqlite3`) still chooses; with `better-sqlite3` asked for but missing, opening a store fails with an error that says to install it. Both libraries write the same file, so no data moves. To keep `better-sqlite3`, add it to your own dependencies; code that calls `better-sqlite3`-only methods (`pluck()`, `iterate()`, `backup()`) on `getDatabase()` or `openDatabase()` needs it. `frontmcp install` installs it next to an installed app when the project lists it in `dependencies` or `optionalDependencies` (as optional there), or the build lists it in `build.dependencies.nativeAddons`, so such an app keeps running on it; otherwise the installed app runs on `node:sqlite`.

**Before:**

```typescript
npm install @frontmcp/storage-sqlite # also builds better-sqlite3; the stores run on it
```

**After:**

```typescript
npm install @frontmcp/storage-sqlite # no native build; the stores run on node:sqlite
npm install @frontmcp/storage-sqlite better-sqlite3 # the stores run on better-sqlite3
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC-061: 1.14: DirectMcpServer.scope is required on the type

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

`DirectMcpServer.scope`, the read-only `ScopeEntry` a server from `create()` serves, is required on the type; 1.13.2 declared it optional so that test doubles implementing `DirectMcpServer` kept compiling. An object typed as `DirectMcpServer` without one no longer compiles (TS2741). Give a test double a `scope` (a stub such as `{} as unknown as DirectMcpServer['scope']` when the test never reads it), and have a wrapper return its base server's (`get scope() { return base.scope; }`). A double built with a cast (`as unknown as DirectMcpServer`) is unaffected, and `server.scope?.` can become `server.scope.`. `createWrappedServer()` in `@frontmcp/react` now forwards the base server's `scope`; up to 1.13 a wrapped server had none. Every server `create()` returns already had a scope, so nothing changes at runtime for it.

**Before:**

```typescript
const double: DirectMcpServer = { ready, listTools, callTool, /* ... */ dispose }; // compiled: scope was optional
server.scope?.events?.listSubscriptions();
```

**After:**

```typescript
const double: DirectMcpServer = { ready, listTools, callTool, /* ... */ dispose, scope };
server.scope.events?.listSubscriptions();
```

**Automatic fix:** yes (`frontmcp upgrade`)

## BC-062: 1.14: a stall names the HTTP routes, duties and workers in flight

**Package:** `@frontmcp/observability` | **Category:** change | **Severity:** low

With `observability.stalls` on, a stall names the `@HttpRoute` requests (`http GET /board/:id`, the declared path), `@Duty` runs (`duty <name>`) and `@Worker` runs (`worker <name>`) in flight, and the work `trackWork(label)` marks (`work <label>`), as it names calls. Up to 1.13 a stall during them read `with no call in flight` and counted under `cause="unknown"`; it now counts under `cause="http"`, `"duty"`, `"worker"` or `"work"`, with the name as `entry`, and a dev events `stall` lists them in `calls` with that kind as `method`. A worker is in flight for its whole `run()`, so it is named in every stall while it runs. Alerts or dashboards on `cause="unknown"` see only the stalls nothing explains. `CallIdentity.method` is typed `CallMethod | WorkMethod`.

**Before:**

```typescript
// Event loop stalled for 450 ms with no call in flight
// frontmcp_event_loop_stall_seconds_total{cause="unknown",entry=""} 0.45
```

**After:**

```typescript
// Event loop stalled for 450 ms while running duty nightly-ingest (448 ms)
// frontmcp_event_loop_stall_seconds_total{cause="duty",entry="nightly-ingest"} 0.45
```

**Automatic fix:** no

## BC-063: 1.14: runShared() serves the config's HTTP routes and people pages, and its fallback listens

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

The shared local server keeps `entryPath`, `routes`, `auth` (people sign-in), `bodyLimit`, `urlencodedLimit`, `securityHeaders` and `forwardHeaders` of the config's `http`; up to 1.13 it replaced `http` whole, so its MCP endpoint was at `/`, `http.routes` were not served and an `@HttpRoute` with `auth: 'people'` failed the start. Sessions read the MCP path from the server's record, so nothing changes for MCP clients. On loopback HTTP the server accepts a request carrying its own `Origin` (`http://127.0.0.1:<port>`, `http://localhost:<port>`), so its pages post back to it; every other `Origin` is still refused. A session that runs the server in its own process listens on a socket of its own in the key's folder (`s-<random>.sock`), or a loopback port with transport `'http'`, and writes no record; up to 1.13 it was served per request, with no notification stream. `@Job({ runner: 'detached' })` runs on both, where it was refused with `JOB_RUNNER_UNAVAILABLE`. Remove from `http` what the shared server should not serve.

**Before:**

```typescript
const http = { entryPath: '/mcp', routes, auth: { people: 'loopback-token' } };
FrontMcpInstance.runShared({ ...config, http }, { key }); // MCP at /, no routes or people pages
```

**After:**

```typescript
const http = { entryPath: '/mcp', routes, auth: { people: 'loopback-token' } };
FrontMcpInstance.runShared({ ...config, http }, { key }); // MCP at /mcp, routes and people pages served
```

**Automatic fix:** no

## BC-064: 1.14: cancel_job cancels workflow runs, and a shutdown interrupts them

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

`cancel_job` cancels a workflow run as it cancels a job run: the cancel is written to the job store, the run ends `cancelled`, no step starts after it, and the attempts of its running steps are aborted with `JobCancelledError` (their jobs' `cleanup` runs with `'cancel'`). Up to 1.13 it refused a workflow run with `JobRunNotCancellableError` (`JOB_RUN_NOT_CANCELLABLE`), which nothing throws any more and is deprecated. A workflow run cancelled before it started never starts. At shutdown a server interrupts the workflow runs it runs, which end `interrupted`, as job runs do; up to 1.13 they ran on until the process exited. Code that relied on the refusal checks the run's state instead.

**Before:**

```typescript
await callTool('cancel_job', { runId: workflowRunId }); // JOB_RUN_NOT_CANCELLABLE; the run goes on
```

**After:**

```typescript
await callTool('cancel_job', { runId: workflowRunId }); // { runId, state: 'cancelled' }; no step starts after it
```

**Automatic fix:** no

## BC-065: 1.14: the Express host waits a bounded time for a request, and answers request errors as JSON

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

The listener of the Express host waits at most 60 seconds for the headers of a request (`http.headersTimeout`) and 300 seconds for a whole request (`http.requestTimeout`), Node's own defaults, and then answers `408` and closes the connection; up to 1.13 it set both to `0` and waited for ever. They bound how long a request takes to arrive, not how long its response runs, so SSE and Streamable HTTP streams are not cut. A route that receives slow, large uploads raises `http.requestTimeout`, or sets it to `0` as before. A body the listener cannot read is answered with a JSON-RPC error and its status (`-32700` for a body that is not JSON, `-32600` for an unknown charset or content encoding or too many form fields) instead of Express's HTML error page, whatever `NODE_ENV` says. A route handler (`http.routes`, a channel webhook, a widget page, a health or metrics route) that throws or rejects is answered `500 Internal Server Error`, or with the status of an SDK public error, on Express 4 as on Express 5; on Express 4 its rejection used to go unhandled. Those routes answer `400` to an `Mcp-Session-Id` header that is not a valid session id, as the MCP endpoint does. An error middleware added to the app `getHandler()` returns now sees only the errors of a response that had already started.

**Before:**

```typescript
@FrontMcp({ http: {} }) // headersTimeout and requestTimeout 0: a request may take for ever to arrive
// POST / with the body '{"jsonrpc": ' -> 400, Express's HTML error page
```

**After:**

```typescript
@FrontMcp({ http: {} }) // headersTimeout 60_000, requestTimeout 300_000, then 408
// POST / with the body '{"jsonrpc": ' -> 400 { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }
@FrontMcp({ http: { requestTimeout: 0 } }) // waits for ever, as up to 1.13
```

**Automatic fix:** no

## BC-066: 1.14: agents, CodeCall discovery, skill loads and widget pages honour `enabled`

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A tool, resource or prompt whose `enabled` is off for a caller is off on every path that reaches it or describes it for that caller, as `tools/list` and `tools/call` already treat it. An `@Agent` with `execution.useToolFlow: false` answers its model `FEATURE_OFF` for its tool that is off; up to 1.13 it ran the tool. `codecall:search` leaves out a tool that is off, `codecall:describe` reports it in `notFound`, and a script's `getTool()` returns `undefined` for it; up to 1.13 they gave its description and input schema. `skills/load`, a skill's page under `/skills` and `/llm_full.txt` report such a tool as missing, without its schema, and its widget page (`ui://widget/<tool>.html`) is answered as an unknown resource. `/llm_full.txt` is not cached while a tool's `enabled` has a source, since its answer can differ per caller. The server's `@FrontMcp({ enabled })` map, new in 1.14, is asked for the tools, resources and prompts an agent declares too (`owner.kind: 'agent'`). A caller that found or described a switched-off tool through these paths gets it once its switch is on for that caller.

**Before:**

```typescript
@Tool({ name: 'pro_report', inputSchema: {}, enabled: proPlanOnly })
await callTool('codecall:describe', { toolNames: ['pro_report'] }); // its schema, for a caller without the plan
```

**After:**

```typescript
@Tool({ name: 'pro_report', inputSchema: {}, enabled: proPlanOnly })
await callTool('codecall:describe', { toolNames: ['pro_report'] }); // { tools: [], notFound: ['pro_report'] }
```

**Automatic fix:** no

## BC-067: 1.14: every transport carries the resolved principal, which fails closed; a person's token needs sub

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

Streamable HTTP and legacy SSE sessions, stateless HTTP and a widget's `ui/callServerTool` give the flows the caller MCP 2026-07-28 and bearer routes already did: `extra.principal` (so an authorities rule on `user.principal` follows the `auth.principal` resolver there too), `extra.principalIssuer`, `extra.user`, `extra.sessionId` for a session the request presented, `expiresAt`, and the token's `scope` and `scp` claims as `scopes` when the authorization carries none (up to 1.13 `scopes` was `[]` on those transports). Stateless HTTP serves a verified token; up to 1.13 it answered 401 to its `initialize` and 500 to its other requests. A `principal` resolver that throws, rejects or answers what is not a principal (a bare string included) makes the caller `'anonymous'` and logs an error, so a rule on `user.principal` admits neither people nor machines; a resolver's `{ kind: 'anonymous' }` is kept. A static key caller is a `'machine'`. `principal.authTime` is the token's `auth_time` only, never its `iat`, and is undefined when `auth_time` is more than 60 seconds after `iat` (the allowance for an identity provider whose clocks disagree): a check for a recent sign-in treats a missing `authTime` as not recent. A token without a string `sub` takes its client (`client_id`, else `azp`) as its subject only when it is the client's own: it names the client-credentials grant (`gty`), it is an app token (`idtyp: 'app'`), or it carries none of `sid`, `auth_time`, `email` and `preferred_username`; any other is refused with 401 `invalid_token` (up to 1.13 every such token took its client as its subject). Configure the identity provider to put `sub` in access tokens. `this.auth.mode` is `'public'` for a caller no one signed in as (public mode, `allowAnonymous`, `allowDefaultPublic`); up to 1.13 it read `'authenticated'` for them. Check `this.auth.isAnonymous` or `this.auth.principal.kind` to tell callers apart.

**Before:**

```typescript
// { azp: 'desk-app', email: 'ada@example.com' }, no sub
this.auth.user.sub; // 'desk-app'
// a principal resolver that throws
this.auth.principal.kind; // 'person' (the detected kind)
// a token without auth_time
this.auth.principal.authTime; // its iat
// the anonymous caller of a public server
this.auth.mode; // 'authenticated'
```

**After:**

```typescript
// { azp: 'desk-app', email: 'ada@example.com' }, no sub
// refused: 401 invalid_token
// a principal resolver that throws
this.auth.principal.kind; // 'anonymous', and an error is logged
// a token without auth_time
this.auth.principal.authTime; // undefined
// the anonymous caller of a public server
this.auth.mode; // 'public'
```

**Automatic fix:** no

## BC-068: 1.14: remote mode asks the user to approve a client the operator did not list, and the sign-in pages show where the code goes

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In remote mode (`auth.mode: 'remote'`), once the identity provider has signed the user in, the server shows its own approval page before an authorization code goes to a client the operator did not list: the name the client chose, the host its code returns to, the host of its client ID metadata document, and "Not listed by this server". Approve sends the code to the client; Deny sends it `error=access_denied`. With `consent.enabled` the tool consent screen is the approval. The approval is kept per user and client while `consent.rememberConsent` holds (the default), so each user is asked once per client. Up to 1.13 the code went to any client right after the provider's sign-in, with no page. To let your known clients skip the page, list their client ID metadata document URLs in `cimd.trustedClientIds`; a client registered through `/oauth/register` can't be listed, and its users approve it once. The built-in sign-in, provider-picker and consent pages of local and remote mode show the redirect host (and the metadata document host) beside the client's name, isolate the name in `<bdi>`, and say "Not listed by this server" for a client in neither `dcr.clients` nor `cimd.trustedClientIds`; a `login.render` page gets `clientListed`. A `client_name` with no letter, digit, punctuation or symbol (Hangul fillers, blank Braille patterns) is shown as the `client_id`. A test that walks a remote sign-in to the code approves the client on the page, or lists it.

**Before:**

```typescript
const auth = { mode: 'remote', provider, clientId }; // any client gets its code right after the provider's sign-in
```

**After:**

```typescript
const trustedClientIds = ['https://app.example.com/oauth/client.json']; // these skip the approval page
const auth = { mode: 'remote', provider, clientId, cimd: { trustedClientIds } }; // each user approves any other client once
```

**Automatic fix:** no

## BC-069: 1.14: a CodeCall approval covers one call, and a question shows every argument

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** medium

With `review` (or `budgets`) on, a person's approval of a CodeCall call covers that one call. A grant of `approval.id` in the Approval plugin lets one call with those arguments run, or as many as the grant's `metadata.maxCalls`, in that run or a later one; the next identical call, or the same script sent again, asks again. A grant on `approval.anyArgumentsId` counts its `metadata.maxCalls` across every run instead of per run, and a grant of a whole script (when `provider` or `reviewer` asks) covers one run and its resumes. The calls are counted in the new `review.storage` (`{ type: 'auto' }`, key prefix `review.namespace`, `'codecall-approvals'`); share it across instances. An approval through elicitation lets the one call it was asked for run, so two identical calls are two questions. The question shows the tool and every argument as canonical JSON with its keys sorted, names the arguments the tool does not declare, and shows control, bidirectional and invisible characters as escapes; for an approval of a whole script it shows the script. Arguments or a script longer than 8192 characters are not asked about: the answer stays `needs_approval` for the Approval plugin when it is installed, and is `denied` otherwise. A budget no longer answers a call to a name that is no tool of the server; the policy refuses it, as without budgets. Up to 1.13 a grant let every identical call run until it was `review.approvalMaxAgeSeconds` old, `maxCalls` counted per run, and a question showed the arguments in the script's order, cut to 500 characters. Code that granted one approval for repeated calls grants `metadata.maxCalls` instead.

**Before:**

```typescript
await this.approval.grantSessionApproval(approval.id); // every identical call runs until the grant is an hour old
```

**After:**

```typescript
await this.approval.grantSessionApproval(approval.id, { metadata: { maxCalls: 3 } }); // three calls, then it asks again
```

**Automatic fix:** no

## BC-070: 1.14: CodeCall bounds the runs and kept values each owner stores, under a server secret

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** medium

With the default `{ type: 'auto' }` storage in memory, `runs.storage` and `keep.storage` no longer drop their least recently used entry when full: `storage.memory.maxEntries` (now 10000 by default, was 1000) is the most entries the store keeps, and past it a new run runs without a record, so it cannot pause, and `keep()` under a new name fails; no caller's paused run or kept value is dropped for another caller's. One owner (the signed-in subject across its sessions, else the session) keeps records of at most `runs.maxRecordsPerOwner` new runs (100) and values under at most `keep.maxValues` names (100) within `ttlSeconds`, counted with the window before; a run past the limit runs without a record. `keep.maxBytes` now counts a signed-in subject across its sessions instead of each session on its own. A run's journal stops keeping its calls' results once they pass `runs.maxRecordBytes`; the run then cannot pause, as when its record does not fit. Run records and kept values are stored and encrypted under keys that mix in a server secret: `MCP_CODECALL_SECRET`, else `MCP_SESSION_SECRET`, else `MCP_SERVER_SECRET`, else a secret made once per process. Records and values stored by 1.13 are not found after the upgrade and expire with their TTL. Instances that share a Redis or SQLite store need the same secret, or each one reads only what it stored itself; the server logs a warning at startup when none is set. Runs also change in three smaller ways: a failed call whose tool had started counts as having run, whatever its error's code, so a resume answers it from the record and an approval after it gets `needs_changes` (`approval-after-effects`) in a run that cannot pause; `codecall:resume` keeps the run paused when the resumed run ends before any call (its script review failed or refused it) and answers with `paused`; and a resumed run no longer writes the log lines it wrote before the pause to the server's log again.

**Before:**

```typescript
CodeCallPlugin.init({ runs: { storage: { type: 'redis', redis: { url } } } }); // every instance reads every record
```

**After:**

```typescript
CodeCallPlugin.init({ runs: { storage: { type: 'redis', redis: { url } }, maxRecordsPerOwner: 500 } }); // and MCP_CODECALL_SECRET, the same on every instance
```

**Automatic fix:** no

## BC-071: 1.14: a bearer route refuses anonymous callers unless it opts in

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

An `@HttpRoute({ auth: 'bearer' })` and an `http.routes` entry with `auth: true` answer `401`, with the MCP endpoint's `WWW-Authenticate` challenge, to a caller the server's auth admits without signing in: a request without a token under transparent `allowAnonymous` or public mode, and an anonymous token of `/oauth/token` under local or remote `allowDefaultPublic`. Up to 1.13 they ran their handler for such a caller with an `anon:` subject, outside the `publicAccess` limits the MCP endpoint applies to it. A route that serves anonymous callers sets `allowAnonymous: true`; the server then warns at startup that it does. A bearer route also applies the token's grant as the app's tools do: a route of an app the token's `authorized_apps` leave out (`incrementalAuth`), or of an app none of whose tools the person selected on the consent screen (`consent.selectedTools`), answers `403`. A `throttle.global` limit partitioned by `'userId'`, `'session'` or a function counts each bearer route request under its verified caller, so the caller's route requests and tool calls share one budget; up to 1.13 such a limit did not count them, and a function partition was resolved without the caller. A request the token check refuses still counts against a limit partitioned by a function, without a caller.

**Before:**

```typescript
@HttpRoute({ method: 'GET', path: '/api/report', auth: 'bearer' })
// auth: { mode: 'transparent', allowAnonymous: true }; GET /api/report without a token -> 200, this.auth.user.sub 'anon:...'
```

**After:**

```typescript
@HttpRoute({ method: 'GET', path: '/api/report', auth: 'bearer' }) // without a token -> 401
@HttpRoute({ method: 'GET', path: '/api/status', auth: 'bearer', allowAnonymous: true }) // -> 200, as before
```

**Automatic fix:** no

## BC-072: 1.14: people auth prints its sign-in token only to a terminal, a shared server's process gets no inspector flags, and a question takes only the answer under its id

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

People auth (`http.auth.people`) prints its startup sign-in token on stderr only while stderr is a terminal; where stderr goes to a log, a container's output without a terminal or the pipe of the MCP client that started the server, the server logs that it did not print it. A container given a terminal (`docker run -t`) prints it, and its logs keep it: set `startupToken: 'off'` wherever the output is kept. Up to 1.13 it printed the token whatever stderr was. Set `http.auth.people.startupToken: 'stderr'` to print it anyway, or make sign-in codes in a tool with `this.get(LoopbackTokenAuth).createCode()`; `'off'` never prints it. A shared server (`runShared()`) and the server a session runs in its own process never print it, and keep their people sessions in their own memory, whatever `store` the config names, so people sign in again after the shared server restarts. The server a shared session starts gets the session's Node flags without `--inspect`, `--inspect-brk` and `--inspect-wait` (in its flags or `NODE_OPTIONS`); up to 1.13 it got them too. To debug it, run its entry by hand with `FRONTMCP_SHARED_SERVE=<key>` and the flag. A tool's pending question (`this.elicit()`) over streamable HTTP or SSE is answered only by a client response under the JSON-RPC id of its `elicitation/create` request; up to 1.13 any response in the session with an elicitation result answered it. A client that answers under the request's id, as MCP asks, needs no change. `runShared()` refuses a relative path in `entries` or `rereadKey.file` (both new in 1.14) with `InvalidSharedServerOptionsError`, since it would depend on the folder the MCP client starts the session in: build them from an absolute folder.

**Before:**

```typescript
// stderr goes to a log: up to 1.13 it held '[frontmcp] people sign-in token: <token>'
const http = { auth: { people: 'loopback-token' } };
```

**After:**

```typescript
// prints the token although stderr is not a terminal; tools make codes with createCode() either way
const http = { auth: { people: { mode: 'loopback-token', startupToken: 'stderr' } } };
```

**Automatic fix:** no

## BC-073: 1.14: people sessions follow redis.keyPrefix, a loopback server holds [::1] too, and the CLI build checks cli.oauth

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

People sign-in sessions on the server's `redis` are kept under `<redis.keyPrefix>people:<info.name>:` (`mcp:people:<info.name>:` with the default prefix, as before), so servers that share a Redis and are told apart by `keyPrefix` keep their sign-ins apart too; a server with a `keyPrefix` of its own signs its people out once on the upgrade, and they sign in again. A server on `127.0.0.1` also listens on `[::1]` at its port (and one on `[::1]` on `127.0.0.1`); when another process already holds that address, or it cannot be held for another reason than the machine not having it, startup warns and the server answers only under its own address, refusing `localhost` and the other one in `Host` and `Origin`: stop that process or use another port. `POST /_frontmcp/people/logout` (under the `cookiePath` when one is set) signs a person out, and `http.auth.people.cookieSecure` marks the cookie `Secure` on every sign-in; without it the cookie is `Secure` when the request or the page that posted it is on https. The right token and a valid code are taken from a locked-out address, which is answered `429` for wrong ones only. `createCode({ subject })` throws a `TypeError` when the subject is empty or not a string; leave `subject` out for a session for every people route. In `@frontmcp/auth/native`, a request to the redirect listener without the sign-in's `state` is answered `400` and no longer ends it with `state_mismatch`; kept tokens of another issuer or client ID count as none; a refresh goes to a kept token endpoint off the issuer's origin only when the issuer's metadata names it; `fileTokenStore` refuses a link, another user's file or one open to the group or others with `unsafe_token_file`; and `openSystemBrowser` opens http and https URLs only (`invalid_url`). `frontmcp build --target cli` fails on a `cli.oauth` whose `timeout` or `portRange` is not a whole number, or whose text fields are not text, where up to 1.13 a `.json` or `.js` config reached the generated `login` unchecked; the built CLI keeps credentials in owner-only files under a random key (kept in the Keychain on macOS) and moves a credential an earlier build wrote the first time it reads it.

**Before:**

```typescript
redis: { host: 'redis', keyPrefix: 'staging:' } // people sessions under mcp:people:desk:, as production's are
```

**After:**

```typescript
redis: { host: 'redis', keyPrefix: 'staging:' } // people sessions under staging:people:desk:, so sign in once again
```

**Automatic fix:** no

## BC-074: 1.14: user content is sent with a sandbox policy by default, and a listen stream ends with its token

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

`http.userContent` sends `Content-Security-Policy: sandbox allow-scripts` on every response unless you enforce a policy of your own (`csp` without `reportOnly`, or a `Content-Security-Policy` entry in `headers`); up to 1.13 it sent none. Each file then has an opaque origin: its scripts run, but it cannot read or set cookies, use `localStorage` or IndexedDB, submit forms, open popups or send same-site requests, and a module script or font it loads from the listener is a CORS request with `Origin: null`. A page that needs more adds the flags to a `sandbox` directive of its own (`csp: { directives: { sandbox: 'allow-scripts allow-forms allow-popups' } }`); a policy of your own replaces the default, so keep a `sandbox` directive in it. `csp: false` sends no policy. Browsers keep cookies per host, not per port, so the startup warns when `userContent.allowedHosts` names a hostname the MCP listener answers to as well; in production serve user content from a registrable domain of its own. A `subscriptions/listen` stream (MCP 2026-07-28) ends when the token it was opened with expires and sends nothing after it, on the Node listener and the fetch handler; up to 1.13 it stayed open until the client closed it. A session last seen with a token that has since expired gets no `list_changed` notification until a request with a valid token. A client opens the stream again with a new token.

**Before:**

```typescript
http: { userContent: { port: 3001, root: './var/frames' } } // files sent with no Content-Security-Policy
```

**After:**

```typescript
http: { userContent: { port: 3001, root: './var/frames' } } // files sent with Content-Security-Policy: sandbox allow-scripts
http: { userContent: { port: 3001, root: './var/frames', csp: false } } // no policy, as up to 1.13
```

**Automatic fix:** no

## BC-075: 1.14: pods sign the messages they relay to each other, and a session ends on every instance

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

The messages on the relay channel of distributed mode (`mcp:ha:notify:{nodeId}`: relayed requests and their responses, notifications, session destroys) carry `sig`, an HMAC-SHA256 under a key derived from `MCP_SESSION_SECRET`, and a pod acts only on messages that verify; the new session-end channel of instances sharing a Redis session store is signed the same way. Every pod needs the same `MCP_SESSION_SECRET`, as its session ids already do. During a rolling deploy from a version before 1.14 a 1.14 pod drops an older pod's unsigned relay messages, while an older pod, which ignores `sig`, still acts on a 1.14 pod's: a request an older pod relays to a 1.14 pod does not run, and one a 1.14 pod relays to an older pod, a `DELETE` included, runs there and is answered `503` with `Retry-After` all the same. Deploy all pods at once, or retry a request that changes state, a tool call included, only once its outcome is confirmed (a retried `DELETE` is safe). An instance that closes a session for a `DELETE` received elsewhere now also releases the session's `ProviderScope.CONTEXT` instances (the server's and every app's) and its skill session, and answers `404` to the id for anything but `initialize`, as the receiving instance does. A `DELETE` of a legacy SSE session ends its event stream and aborts its calls in flight, as one of a Streamable HTTP session does; up to 1.13 they ran on.

**Before:**

```typescript
// 1.13: a pod acts on any message published on mcp:ha:notify:<its node id>
```

**After:**

```typescript
// 1.14: a pod acts only on messages signed under MCP_SESSION_SECRET; set the same secret on every pod
```

**Automatic fix:** no

## BC-076: 1.14: client registrations are bounded, a reused refresh token ends its family, and 1.13 token rows are not read

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** medium

Four changes to the built-in authorization server and its test server. (1) `POST /oauth/register` refuses a `client_name` over 256 characters, a `scope` over 1024, more than 10 `redirect_uris` or one over 2048 characters, and more than 10 `grant_types` or `response_types` (`400 invalid_client_metadata`, `400 invalid_redirect_uri` for a long redirect URI), and drops metadata fields it does not know; up to 1.13 only the HTTP body limit bounded them. A registration no token was issued to is kept for an hour in a Redis or SQLite `tokenStorage` (30 days up to 1.13), and makes way for a new one in memory once `dcr.maxDynamicClients` is reached (up to 1.13 the cap never freed a slot until a restart); with such a storage the instances on it accept at most `maxDynamicClients` registrations an hour between them, and in memory the least recently used client makes way, read back from the storage. A stored client that `/oauth/register` would refuse now (shape, size, auth method, grant, or a redirect URI outside the allowlist, or not loopback without one) is not read. A client that registered and never signed in within the hour registers again. (2) A refresh token and the tokens that replace it form a family (`RefreshTokenRecord.familyId`): presenting one after it was replaced revokes the family, so the token that replaced it is refused too, and presenting an authorization code again revokes the family issued from it. A client that retried a refresh with the token it had already used signs in again. `AuthorizationStore` gains `revokeRefreshTokenFamily(familyId)` and `revokeReusedRefreshToken(token)`, which a custom store implements (see `reusedRefreshTokenFamily`); two refreshes that read one token live get one answer with tokens and leave the family alone, and a refresh token's value starts with its family (`<familyId>.<secret>`), so it names it once its row is gone; `revokeRefreshToken(token)` revokes the token's family; a code records `refreshTokenFamilyId`, and no store sets `issuedRefreshToken` or `previousToken` any more (both deprecated). (3) The rows of a Redis or SQLite `tokenStorage` hold no code or refresh token in their values, and the rows 1.13 wrote, named by the code or token, are not read: each MCP client whose refresh token 1.13 issued signs in again once after the upgrade, and the old rows expire on their own TTL. (4) `MockOAuthServer` (`@frontmcp/auth/testing`, `@frontmcp/testing`) listens on `127.0.0.1` unless its new `host` option names another interface, and `start()` throws when `NODE_ENV` is `production`; `MockCimdServer` and `MockAPIServer` listen on `127.0.0.1` too, with the same option. Their URLs name `localhost`, or the address `host` names when it is one of the machine's own. A test whose server under test runs in another container sets `host: '0.0.0.0'` and `advertisedOrigin` to the origin it reaches the mock under.

**Before:**

```typescript
await refresh(oldRefreshToken); // invalid_grant, and the token that replaced it keeps working
```

**After:**

```typescript
await refresh(oldRefreshToken); // invalid_grant, and the token that replaced it is refused too: the client signs in again
```

**Automatic fix:** no

## BC-077: 1.14: detached runs are bounded before their process starts, the memory job store lets go of finished runs, and event hook state carries no signing secrets

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

A server holds at most `jobs.detached.maxRuns` detached job and workflow runs at once (default twice the CPUs, at least 4; with `jobs.admission.scope: 'machine'`, at most its `concurrency`) and `jobs.detached.maxRunsPerCaller` of one caller (default 4). A call past either is refused at once with `JobRunnerBusyError` (`JOB_RUNNER_BUSY`) and starts no process; up to 1.13 every call started a process, which then waited in `jobs.admission` for a slot. Raise the limits where a server legitimately runs more detached runs at once. The default in-memory job store removes a finished run 24 hours after its last write, as the Redis and SQLite stores do, and keeps at most 1000 finished runs (the oldest go first); up to 1.13 it kept every run until the process ended. The `record` of the `events:ended` state, the `removed` of the `events:unsubscribe` state and `EventSubscriptionEnding.record` no longer hold `delivery.secret`, `delivery.previousSecret` or `delivery.previousSecretUntil` (their type is `EventSubscriptionWithoutSecrets`); a hook that read them reads the subscription store instead. An `events:ended` flow for a subscription that expired or was terminated runs as a request of its own, with no caller, instead of in the context of the request that found it. `JobRunnerBootError` and `JobAdmissionTimeoutError` no longer carry the text the system or the job store reported: the run's owner reads that the runner did not start or that the job store did not answer, and the server logs why.

**Before:**

```typescript
const run = await callTool('execute_job', { name: 'export', input }); // one more detached process per call, however many are running
```

**After:**

```typescript
const run = await callTool('execute_job', { name: 'export', input }); // past jobs.detached.maxRuns or maxRunsPerCaller: JOB_RUNNER_BUSY, no process
```

**Automatic fix:** no

## BC-078: 1.14: limits on resource subscriptions, materialized template keys, result handles and grep work

**Package:** `@frontmcp/sdk`, `@frontmcp/plugin-result-handles` | **Category:** change | **Severity:** low

New default limits bound what a client can make a server keep. `@frontmcp/sdk`: one session holds at most 1000 resource subscriptions, the limit one `subscriptions/listen` already had, and a further `resources/subscribe` answers `INVALID_INPUT` until it unsubscribes from one; a `resources/subscribe` of a URI that is not well-formed text (a lone UTF-16 surrogate) answers `INVALID_INPUT`, on a listen request too, where it is left out of the acknowledgement. The parameters of one key of a `resourceStore().family()` take at most 2048 characters percent-encoded and must be well-formed text: `family.key(params)` throws `InvalidInputError`, so a read or subscribe of such a materialized template URI answers `INVALID_INPUT` (up to 1.13 it was served, and an ill-formed one answered an internal error). A computed family deletes the stored output of a key it forgets and stores each output with a one-day expiry that each write renews, so on Redis and SQLite a key's record can be gone; it is produced again on the next read. A materialized template URI follows the key of the template that serves it, as a read finds it, and a template's URI parameters are now the `input` its `authorities` see on read and subscribe (up to 1.13 the input was empty, so a `fromInput` rule always denied). Under `input.undeclaredKeys` or `output.undeclaredKeys: 'warn'`, the warning names each undeclared key path cut to 64 characters, and a tool reports two keys that cut to the same text once. `@frontmcp/plugin-result-handles`: `maxStoredBytes` defaults to 64 MiB (at least `thresholdBytes`) instead of no limit; the new `maxLifetimeSeconds` (a day by default, at least `ttlSeconds`) ends a `slidingTtl` handle that long after it was folded; past a limit the caller that holds the most answers or bytes loses its least recently used answer, instead of the oldest answer of any caller; and answers folded by an earlier version are not readable after the upgrade. A `result_query` grep regex stops after 10,000,000 steps instead of 20,000,000, and a character class now costs one step whatever its size. Set `maxStoredBytes` and `maxLifetimeSeconds` to keep the old behaviour of result handles; a client that holds more than 1000 subscriptions on one session unsubscribes from those it no longer needs.

**Before:**

```typescript
await client.subscribeResource(`tables://t${i}/stats`); // any number per session; a template parameter of any length names a key
ResultHandlesPlugin.init({ slidingTtl: true }); // no byte limit; a sliding handle is renewed for ever
```

**After:**

```typescript
await client.subscribeResource(`tables://t${i}/stats`); // INVALID_INPUT past 1000 per session, or past 2048 characters of key parameters
ResultHandlesPlugin.init({ slidingTtl: true }); // maxStoredBytes 64 MiB and maxLifetimeSeconds a day by default
```

**Automatic fix:** no

## BC-079: 1.14: SQLite files are created owner-only, Remember keys user memory by issuer and subject, and listings follow a Redis client's keyPrefix

**Package:** `@frontmcp/storage-sqlite` | **Category:** change | **Severity:** medium

Three storage defaults change. (1) A SQLite store (`sqlite: {}`, a store's own `sqlite`, the job store, `frontmcp install`'s data folder) creates the folders it needs with mode 0700 and the database file with mode 0600, so its WAL and SHM files are owner-only too; an existing database, WAL, SHM or journal file the server's user owns loses the access of its group and of others when a store opens it. Up to 1.13 they were created with the process umask (usually 0755 and 0644). A tool that reads the database as another user (a backup job, a dashboard) runs as the server's user or is given access again after the store opened it. `better-sqlite3` is loaded only from the application's own `node_modules`, or from a folder no other user can replace up to the filesystem root; a copy found elsewhere is not loaded: the stores use node:sqlite with one warning, and `FRONTMCP_SQLITE_DRIVER=better-sqlite3` refuses to start. (2) RememberPlugin keys user-scoped memory, and the session and tool memory of a request without a verified session, by the token's issuer and subject together (as the SDK keys sessions and CachePlugin keys entries), not by the subject alone. Memory a caller with an issuer stored before the upgrade is not found after it; a deployment that needs it copies each `remember:v2:user:<sub>:` entry to `remember:v2:user:<base64url(issuer)>%3A<sub>:` (and re-encrypts it, since the key is derived from the same identity), or lets it be written again. A token without an issuer keeps the subject alone. The cleanup of the earlier Remember layout now deletes only values Remember wrote, skips an empty `keyPrefix`, and records on the layout marker that it ran, so it runs once per store. (3) A Redis client that carries its own `keyPrefix` (an ioredis `Redis` or `Cluster` given as `redis: { client }`, `ioredisOptions.keyPrefix`, or `?keyPrefix=` in `redis.url`) has that prefix applied to key listings too: a listing finds the keys the same client wrote, under its prefix, and names them without it. Before, a listing through such a client looked at the unprefixed keyspace, so revocations and cleanups that list and then delete deleted nothing. CachePlugin `global-store` puts the server's `redis.keyPrefix` on its keys when `redis` is a client, as it does for a host, and `type: 'redis-client'` takes a `keyPrefix`; entries cached under the bare key are not read again and expire with their TTL. Key listings on Redis, Upstash and Vercel KV refuse a pattern over 500 characters or 20 wildcards with `StoragePatternError`, as the memory and file adapters do, and `list_memories` takes a `pattern` of at most 200 characters. A Redis Cluster seed that is neither `host:port` nor a usable `redis://` URL is refused by the `redis` option and named by its position (`redis.cluster.nodes[1]`) in the connection error, never quoted. A failed job or workflow run keeps the name and message of its error in its record, not the stack trace.

**Before:**

```typescript
const store = new SqliteSessionStore({ path: '/var/lib/app/sessions.sqlite' }); // folder 0755, file 0644
await remember.get('api_key', { scope: 'user' }); // remember:v2:user:1001:api_key, whatever the issuer
```

**After:**

```typescript
const store = new SqliteSessionStore({ path: '/var/lib/app/sessions.sqlite' }); // folder 0700, file 0600
await remember.get('api_key', { scope: 'user' }); // remember:v2:user:<issuer>%3A1001:api_key
```

**Automatic fix:** no

## BC-080: 1.14: MCP POSTs need a JSON content type, idle sessions are released and capped, and the fetch handler serves a loopback peer under loopback names

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

A POST to the MCP endpoint (`/`, and `/message` of legacy SSE) whose `Content-Type` is not `application/json` is answered `415` with a JSON-RPC error, on the Express host and the fetch handler, on every protocol revision; up to 1.13 the 2026-07-28 path served it whatever its type, and the Express host read an HTML form into the same message. MCP clients send `application/json` already; a hand-written client that sends no type, or `text/plain`, sets it. The answer to arguments that fail validation lists the first 20 issues and says how many more there are (`InvalidInputError.omittedValidationErrors`), instead of every one. A Streamable HTTP session that had no request and no open request or `GET` stream for 30 minutes is released, and its next request gets `404`, on which an MCP client initializes a new session; a public-mode session is released when its `sessionTtl` ends; an `initialize` the server refuses keeps no session; and a server holds at most 10000 sessions, releasing the one unused the longest for a new one (`503` when every session has a request or stream open). Set `transport.sessions.idleTimeoutMs` and `transport.sessions.maxSessions`, or `false` for each to turn idle and capacity release off (a public-mode session still ends with its `sessionTtl`). The fetch handler (Deno, Bun, `wrangler dev`) serves a request whose peer the platform reports as loopback under `localhost`, `127.0.0.1` and `[::1]` only, and refuses an `Origin` other than its own pages and the `http.cors` origins, as the Express host does on a loopback bind; a local reverse proxy in front of it sets `http.security.dnsRebindingProtection.allowedHosts` to the names it serves, or `enabled: false`. Configured `allowedHosts` are checked against the host the request URL names, and against the `Host` header when it names another. The 2026-07-28 client reads at most 16 MiB of one answer or one event (`maxResponseBytes`), and the `frontmcp dev --stdio` bridge answers a line longer than 10 MiB with a parse error and skips it.

**Before:**

```typescript
// POST / with Content-Type: text/plain or an HTML form -> served on the 2026-07-28 path
// a Streamable HTTP session stays in memory until the client sends DELETE
Deno.serve(await FrontMcpInstance.createFetchHandler(config)); // any Host is served
```

**After:**

```typescript
// POST / with Content-Type: text/plain or an HTML form -> 415, nothing runs
// a session with no request and no open stream for 30 minutes is released; at most 10000 per server
@FrontMcp({ transport: { sessions: { idleTimeoutMs: false, maxSessions: false } } }) // no idle or capacity release
Deno.serve(await FrontMcpInstance.createFetchHandler(config)) // a loopback peer is served under localhost, 127.0.0.1 and [::1] only
@FrontMcp({ http: { security: { dnsRebindingProtection: { allowedHosts: ['mcp.example.com'] } } } })
```

**Automatic fix:** no

## BC-081: 1.14: transparent mode requires a token audience by default, and outbound OAuth requests stay on their origin

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In `auth.mode: 'transparent'`, `requireAudience` defaults to `true`: a provider token that carries no `aud` claim is answered with 401, as a token for another audience already was. Up to 1.13 such a token was served unless `requireAudience: true` was set. A server whose identity provider issues tokens without an audience sets `requireAudience: false`, and is warned at startup that such tokens are served, or has the provider put an audience in its tokens and sets `auth.expectedAudience` to it. Outbound requests no longer follow a redirect to another origin. In remote mode, the code exchange and the refresh at the provider's token endpoint follow no redirect (a redirect answers `provider_error`), and the userinfo request follows one only within its origin. The metadata requests of a remote app with `remoteAuth: { mode: 'oauth' }` follow redirects only within their origin, and its client asks a token only for the remote's URL, or its origin, as the resource (not for another path of that origin), from authorization server metadata whose `issuer` is `remoteAuth.issuer`, or the server the remote names, or the remote's origin when it names none. The 2026-07-28 client of remote apps follows only a 307 or 308 within the remote's origin, and fails on any other redirect with an error that names its address. Set the provider's endpoints and the remote's `url` to the addresses they redirect to.

**Before:**

```typescript
auth: { mode: 'transparent', provider: 'https://idp.example.com' } // a provider token with no aud claim is served
```

**After:**

```typescript
auth: { mode: 'transparent', provider: 'https://idp.example.com' } // 401 for a token with no aud claim; requireAudience: false serves it
```

**Automatic fix:** no

## BC-082: 1.14: runtime-registered jobs have an owner, input rules see validated arguments, and ipFilter covers /metrics and user content

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

A job or workflow that `register_job` / `register_workflow` registers belongs to the caller who registered it: its subject and token issuer, or its session when it is anonymous. `update_job`, `remove_job`, `update_workflow` and `remove_workflow` change or remove it only for that caller, or for a caller who passes the entry's own `update` / `delete` permission rules; anyone else is answered as for an unknown job (`JobNotAuthorizedError`). Up to 1.13 any caller who could reach those tools changed or removed any runtime entry. An entry an earlier version stored has no owner, so only its rules or code change it. An `authorities` rule on `input.*`, and a `{ fromInput }` value, read the arguments as the input schema parses them, with its defaults, coercions and transforms, on tools, agents and event subscriptions and polls; up to 1.13 they read the arguments as sent. A `null` taken from the input or the claims counts as missing, so the condition denies as unresolved, as an absent value does. `throttle.ipFilter` also refuses `/metrics`, on the Node and the fetch handler, and the files of the `http.userContent` listener, with 403. A task-augmented `tools/call` on the session transports that asks for a `ttl` below 1 second, or one that is not a finite number, gets 1 second (or the default), is stored and counts against `tasks.maxConcurrentPerSession`; up to 1.13 a `ttl` of 0 or less ran without being stored or counted. A provider named twice on the sign-in picker counts once toward `federatedAuth.minProviders`. A server that relied on the old behaviour lets the operator remove runtime entries in code, writes rules against the parsed value, and puts `/metrics` scrapers on the allow list.

**Before:**

```typescript
await callTool('update_job', { name: 'nightly', script }, { authContext: otherUser }); // replaces the script its owner registered
```

**After:**

```typescript
await callTool('update_job', { name: 'nightly', script }, { authContext: otherUser }); // JobNotAuthorizedError, as for an unknown job
```

**Automatic fix:** no

## BC-083: 1.14: an empty path parameter is refused, and Skilled OpenAPI refuses host names that don't resolve

**Package:** `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

An OpenAPI adapter tool called with an empty string for a path parameter fails with `INVALID_PATH_PARAMETER` (400, `Path parameter 'id' of operation '…' cannot be empty`) and sends nothing, and a Skilled OpenAPI operation called so answers a failed result whose `error` is `request build failed: Path parameter 'id' of operation '…' cannot be empty` and sends nothing; up to 1.13 the value was substituted as an empty segment (`/tickets//replies`, `/users/`), which many APIs route to another operation. Skilled OpenAPI refuses an operation whose service host name doesn't resolve, or resolves to no address, with `outbound.allowPrivateNetworks: true` too (`DNS resolution failed for "…"`); up to 1.13 that option let the name through to `fetch`, which looked it up again. With `egressProxy` and `egressProxyConnectTo: 'hostname'`, where the proxy resolves the name, and on a runtime with no resolver, it is still sent. `classifyIpAddress` of `@frontmcp/utils` reads 100.100.100.200 (Alibaba Cloud metadata), 192.0.0.192 (Oracle Cloud metadata) and 168.63.129.16 (the Azure platform address) as `cloud-metadata`, so Skilled OpenAPI refuses them whatever `allowPrivateNetworks` says, and `validateOutboundUrl` and the CIMD fetch refuse 168.63.129.16, which they read as public up to 1.13. In a browser runtime, a metadata host name with a trailing dot (`metadata.google.internal.`) is refused like the name itself. Give the path parameter a value, make the service host resolvable from the server, or set `egressProxyConnectTo: 'hostname'` where only the proxy resolves it.

**Before:**

```typescript
await callTool('deleteUser', { id: '' }); // DELETE https://api.example.com/v1/users/ is sent
```

**After:**

```typescript
await callTool('deleteUser', { id: '' }); // adapter tool: INVALID_PATH_PARAMETER (400); nothing is sent
// Skilled OpenAPI operation: { ok: false, error: "request build failed: Path parameter 'id' … cannot be empty" }
```

**Automatic fix:** no

## BC-084: 1.14: CachePlugin's memory store keeps at most 10,000 entries and 64 MiB

**Package:** `@frontmcp/plugin-cache` | **Category:** change | **Severity:** low

The memory store of `CachePlugin` (`type: 'memory'`, the default) now keeps at most 10,000 entries and 64 MiB of keys and values, measured as UTF-8. When a new entry goes past either limit, the least recently used entries are removed; a single entry larger than `maxBytes` is not stored. Up to 1.13 the store kept every entry until its TTL ended, so a cached tool with many distinct arguments grew the process's memory for as long as `defaultTTL` (a day). A removed entry is a cache miss: the tool runs again and its answer is stored again. Set `maxEntries` and `maxBytes` on `CachePlugin.init()` to size the store, `0` for no limit, or use a Redis store for a large cache. A value that is not a whole number of 0 or more makes `init()` throw a `CachePluginConfigurationError`. The memory store's sweep of expired entries now runs every 60 seconds; up to 1.13 it ran every `defaultTTL` seconds.

**Before:**

```typescript
CachePlugin.init({ type: 'memory' }); // keeps every entry until its TTL ends, however many there are
```

**After:**

```typescript
CachePlugin.init({ type: 'memory' }); // keeps 10,000 entries and 64 MiB at most; the least recently used goes first
CachePlugin.init({ type: 'memory', maxEntries: 50_000, maxBytes: 256 * 1024 * 1024 }); // a larger store
CachePlugin.init({ type: 'memory', maxEntries: 0, maxBytes: 0 }); // no limit, as before
```

**Automatic fix:** no

---

## BC-085: Dashboard enabled and auth cover its MCP endpoint, and only the Node server serves its route

**Package:** `@frontmcp/plugin-dashboard` | **Category:** change | **Severity:** medium

`enabled` and `auth` now cover the dashboard's MCP endpoint and its tools (`dashboard:graph`, `dashboard:list-tools`, `dashboard:list-resources`), not only the page. With `enabled: false`, or with `NODE_ENV=production` and no `enabled`, the page and the MCP endpoint answer `404` and the tools refuse with `DASHBOARD_DISABLED` on every transport. To keep the dashboard in production, set `enabled: true` together with `auth`.

With `auth` on, the MCP endpoint needs the token too, in addition to the server's own authentication, which still applies first. An MCP client sends it as `Authorization: Bearer <token>` or, when `Authorization` carries the server's own token, as `x-frontmcp-dashboard-token: <token>`. `?token=` is accepted for the page only. The page, opened with the token, sets an HttpOnly, `SameSite=Strict` cookie (`frontmcp_dashboard`, `Secure` on https) that its own client uses. `createDirect` and stdio have no way to send the token, so with `auth` on the tools refuse there.

`basePath` moves only the page. The MCP endpoint stays at the dashboard app's route (`/dashboard`, after `http.entryPath`), and the page's client now uses it; it used `<basePath>/sse` before.

Consequence to plan for: on a server with non-public auth, the page's client carries the dashboard cookie but no server credential, so its graph and SSE stream get `401` from the server's authentication. Run the dashboard on a public/development server, or front it with a proxy that injects a credential, scoped to the dashboard's own routes (`/dashboard`, `/dashboard/sse` and `/dashboard/message`) and holding no grant beyond the dashboard scope. Injecting a server credential across the MCP endpoint instead would let any page on that origin issue arbitrary authenticated JSON-RPC.

Only the Node server (`bootstrap`, `createHandler`) serves the dashboard's route. `createFetchHandler`, `createDirect`, `connect()` and stdio serve the server's own apps; up to 1.8.2 they served the dashboard's scope instead whenever `DashboardApp` was in `apps`. They still serve it when `DashboardApp` is the only app.

Signature changes: `generateDashboardHtml(options, mcpPath?)` and `createDashboardAuthValidator(auth, surface = 'page')`.

**Before:**

```typescript
DashboardPlugin.init({ auth: { enabled: true, token: process.env.DASHBOARD_TOKEN } }); // the token gated the page; the MCP endpoint took the server's own authentication only
```

**After:**

```typescript
DashboardPlugin.init({ enabled: true, auth: { enabled: true, token: process.env.DASHBOARD_TOKEN } }); // MCP clients send it as Bearer or x-frontmcp-dashboard-token
```

**Automatic fix:** no

---

## BC-086: 1.15: during a rolling deploy, ending a session that a pod before 1.15 owns can answer 503

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

In distributed mode, a session end that the receiving pod asks the owner for over the bus (when it cannot relay the `DELETE`: its relay channel is not subscribed yet, the owner's heartbeat lapsed, or the session moved meanwhile) is now confirmed only by the owning pod: its `session-destroyed` answer, or the tombstone it leaves on the session's bus entry (`closedBy`, its node id, kept 60 s) when it revokes the session. Up to 1.14 a bus entry that was gone counted as the owner's confirmation, although the entry can go for other reasons while the owner still serves the session. Pods before 1.15 leave no tombstone, so during a rolling deploy such a `DELETE` for a session that a pod before 1.15 owns answers `503` with `Retry-After` (`SESSION_END_UNCONFIRMED`) instead of `204`; the stored session is still deleted, as for any unconfirmed end. Retry the `DELETE` after `Retry-After`, or deploy every pod at once. Steady clusters see no change, and 1.14 pods read the bus entry as before. A `DELETE` whose owner is gone (no pod listens on its channel and its heartbeat expired) still answers `204`. See `frontmcp-production-readiness/references/distributed-ha.md`.

**Before:**

```typescript
// distributed mode, rolling deploy: a 1.14 pod owns the session, and the receiving pod does not listen on its relay channel yet
// DELETE / with Mcp-Session-Id -> 204 once the session's bus entry is gone
```

**After:**

```typescript
// the same DELETE on a 1.15 pod -> 503 with Retry-After (SESSION_END_UNCONFIRMED); the stored session is deleted
// only the owner's session-destroyed answer, or the closedBy tombstone it leaves, confirms the end
```

**Automatic fix:** no

## BC-087: 1.15: HttpRouteConfig is a union of fetch and handler routes

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

`HttpRouteConfig`, the type of an `http.routes` entry, is now `HttpFetchRouteConfig | HttpHandlerRouteConfig`: a route has exactly one of `fetch`, a web-standard `(request, { params, authSession }) => Response` new in 1.15, or `handler`, the `(req, res, next)` style. Up to 1.14 it was an interface whose `handler` was required. A route written as `{ method, path, handler }` compiles and runs unchanged. An interface that extended `HttpRouteConfig` no longer compiles (TS2312, an interface cannot extend a union): extend `HttpHandlerRouteConfig`, or use an intersection type. Code that reads `route.handler` from an `HttpRouteConfig` gets `ServerRequestHandler | undefined` and checks it first. Nothing changes at runtime.

**Before:**

```typescript
interface TimedRoute extends HttpRouteConfig {
  timeoutMs: number;
} // compiled: HttpRouteConfig was an interface
route.handler(req, res, next); // handler was required
```

**After:**

```typescript
interface TimedRoute extends HttpHandlerRouteConfig {
  timeoutMs: number;
}
if (route.handler) route.handler(req, res, next); // a fetch route has no handler
```

**Automatic fix:** no

## BC-088: 1.15: LocalDcrClient.redirectUris is optional on the type

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

`LocalDcrClient`, the type of an `auth.dcr.clients` entry (exported from `@frontmcp/auth` and `@frontmcp/sdk`), declares `redirectUris?: string[]`, so that a client that uses only the `client_credentials` grant (`auth.clientCredentials`, new in 1.15) needs none. The config still requires at least one redirect URI for a client whose `grantTypes` include `authorization_code` (the default), and refuses it at startup otherwise, as before. The type also adds `'private_key_jwt'` to `tokenEndpointAuthMethod` and `'client_credentials'` to `grantTypes`, so an exhaustive `switch` over either gets a new case. Code that reads `redirectUris` from a `LocalDcrClient` under `strictNullChecks` uses `client.redirectUris ?? []`. Nothing changes at runtime for an existing config.

**Before:**

```typescript
const uris: string[] = client.redirectUris; // compiled: redirectUris was required
```

**After:**

```typescript
const uris: string[] = client.redirectUris ?? []; // a client_credentials-only client may have none
```

**Automatic fix:** no

## BC-089: 1.15: job and workflow end states follow the stored run record

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A race between two writes of a run's end state now settles by what the store recorded. A cancel that loses to the runner's own `cancelled` write reads the run again and succeeds; up to 1.14 it failed with `JobRunFinishedError` (`JOB_RUN_FINISHED`, 409) although the run ended cancelled. An inline workflow whose final write lost to another (a cancel or an interruption stored first) answers with the stored end, for example `interrupted`, instead of the engine's own `completed`. A detached runner stops when the run ended before it took the run over. A detached workflow's run record names pid `0` as its runner until the process it started is recorded, and its boot lease, not the parent's pid, decides meanwhile whether the runner is gone; a detached job whose process has no pid at spawn ends through the spawn `error` event, not at the next one-second check. Code that caught `JOB_RUN_FINISHED` after a cancel, or that read `completed` from such a workflow run, reads the stored state instead.

**Before:**

```typescript
// a cancel that loses the race to the runner's own cancelled write
// -> JobRunFinishedError: Run "<id>" already finished as cancelled (JOB_RUN_FINISHED)
```

**After:**

```typescript
// the same cancel succeeds: the run is cancelled
// an inline workflow whose end write lost answers with the stored state (for example interrupted), not completed
```

**Automatic fix:** no

## BC-090: 1.15: a server on a container readies the container's providers in the container's build order

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A server started on a container from `createContainer()` takes the providers the container built as instances. It now readies them in the order the container built them, so each provider's `onReady()` runs after those it depends on; up to 1.14 they were readied in the order the server's `providers` lists them. A provider whose `onReady()` relied on that list order, rather than on its dependencies, sees the other order: inject what it needs, so the container builds that first.

**Before:**

```typescript
const container = await createContainer({ providers: [Settings, SettingsReader] });
@FrontMcp({ container, providers: [SettingsReader, Settings] }) // onReady(): SettingsReader, then Settings
```

**After:**

```typescript
@FrontMcp({ container, providers: [SettingsReader, Settings] }) // onReady(): Settings, then SettingsReader, as the container built them
```

**Automatic fix:** no

## BC-091: 1.15: with a claimsResolver, AuthoritiesContextBuilder detects the principal from the merged claims

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

`AuthoritiesContextBuilder` with a `claimsResolver` now detects the caller's kind (`user.principal`) for a caller without a principal from session verification from the server's authorization claims merged with the user's claims, the user's winning on conflict, as it already did without a `claimsResolver`. Up to 1.14 the `claimsResolver` branch read the user's claims alone. Code that builds an authorities context itself this way can now see `'machine'` where it saw `'person'`, when the authorization claims hold a claim FrontMCP reads to tell a machine (`gty`, `client_id` and the others in `PRINCIPAL_KIND_CLAIMS`), so a rule on `user.principal` decides differently for that caller. A caller whose session verification set the principal is unaffected.

**Before:**

```typescript
new AuthoritiesContextBuilder({ claimsResolver }).build(authInfo).user.principal; // from the user's claims alone
```

**After:**

```typescript
new AuthoritiesContextBuilder({ claimsResolver }).build(authInfo).user.principal; // from the authorization claims merged with the user's
```

**Automatic fix:** no

## BC-092: 1.15.10: a path value cannot contain a slash unless allowPathSlashes is set

**Package:** `@frontmcp/adapters` | **Category:** change | **Severity:** medium

A path parameter's value fills one segment of the path. An OpenAPI adapter tool called with a value that contains `/` or `\` fails with `INVALID_PATH_PARAMETER` (400, `Path parameter 'id' of operation '…' cannot contain '/' or '\'`) and sends nothing, and a Skilled OpenAPI operation called so answers a failed result whose `error` is `request build failed: Path parameter 'id' of operation '…' cannot contain '/' or '\'` and sends nothing; up to 1.15.9 the two characters were sent as `%2F` and `%5C`. The check reads the text a value is sent as, so it covers a `default` of the spec, and the JSON text of a parameter with a JSON media type, where a `"`, a `\` or a control character in a string is written with a `\`. A value that starts with `;`, `.;` or `..;` is refused too (`cannot start with ';', '.;' or '..;'`): give it without that start. A `;` after anything else is sent as `%3B`, as before.

For an API whose ids contain a slash (`group/project`, `@scope/package`), set `allowPathSlashes: true` on `OpenapiAdapter.init()`, `outbound.allowPathSlashes: true` on the Skilled OpenAPI plugin, or pass `{ allowPathSlashes: true }` as the fifth argument of `buildRequest()`: a `/` is sent as `%2F`, as before. A `\` stays refused, and so does a value with an empty, `.` or `..` segment, or one that starts with `;`, `.;` or `..;`, when it is split at `/` (also written `%2e` and `%3b`).

`useApiClient` of `@frontmcp/react` now checks the arguments that fill an operation's path, and takes `allowPathSlashes: true` too. An argument that is an object, is empty, `.` or `..`, starts with `;`, `.;` or `..;`, or contains `/` or `\` answers an `isError: true` result with `_meta.code` `INVALID_PATH_PARAMETER`, and a missing one a result with `INVALID_INPUT`; no request is sent. Up to 1.15.9 the hook sent every value, and a missing one as the literal `{id}`.

Query, header, cookie and body values may contain slashes, as before.

**Before:**

```typescript
await callTool('getProject', { id: 'group/project' }); // GET https://api.example.com/v4/projects/group%2Fproject is sent
```

**After:**

```typescript
await callTool('getProject', { id: 'group/project' }); // adapter tool: INVALID_PATH_PARAMETER (400); nothing is sent
// Skilled OpenAPI operation: { ok: false, error: "request build failed: Path parameter 'id' … cannot contain '/' or '\\'" }

// For an API whose ids contain a slash, which is then sent as %2F:
OpenapiAdapter.init({ name: 'projects', baseUrl, url, allowPathSlashes: true });
SkilledOpenApiPlugin.init({ source, outbound: { allowPathSlashes: true } });
useApiClient({ baseUrl, operations, allowPathSlashes: true });
```

**Automatic fix:** no

## BC-093: 1.15.10: what is kept for a caller follows the user a host names in process

**Package:** `@frontmcp/sdk`, `@frontmcp/plugin-approval`, `@frontmcp/plugin-cache`, `@frontmcp/plugin-feature-flags`, `@frontmcp/plugin-remember`, `@frontmcp/plugin-webmcp` | **Category:** change | **Severity:** low

A host names a caller in process in the `authContext` of a direct call or of the WebMCP plugin, in the `session` of a connected client, or with `setAuthInfo()` of an in-memory server. A caller known by its `token` alone is another caller with each new token, and in each tenant (`extra.tenant`), and starts with a new session: give the `user`, with a `sub`, to keep what is kept when the token is refreshed.

Everything kept for a caller now goes by one name: the subject, which is `extra.userId`, else `extra.sub`, else `user.sub`, else the `clientId` (a direct call has no `clientId`), with the issuer and the tenant (`extra.tenant`). The issuer is `user.iss`, or the `extra.signInIssuer` a host gives for an `extra.userId` or `extra.sub`, or for a `user` without an `iss`. An ID or a tenant may be a number, which is its text: `7` is the user `'7'`. A host that gives numbers has its users approve tools and connect accounts again. An empty one is none. That covers sessions, `user` approvals, `user` memory, `this.authProviders`, `this.credentials`, `this.secureStore`, job runs, tasks, cached answers and the subject of feature flags. Each caller has a session of its own, on a WebMCP page and on an in-memory connection too, and finds it again when it is named again. A `sessionId` you give is used as it is: give it to one caller only, since what is kept for a session belongs to whoever uses it. Connections given one `sessionId` have it one after the other: what is sent to the session goes to the first of them until it closes or serves another caller, then to the next. A client over HTTP that comes back to its session has it before them. A connection gets the updates of the resources its own client subscribed to, also while another one has the session, and what that client declared counts for the session once it has it. What a running call sends (`this.progress()`, `this.notify()`) goes to the connection the call came on, by the log level its client set, and to nobody once that connection is closed or serves another caller. After a `setAuthInfo()` that names another caller, also one named before, the client subscribes to its resources again.

What a host notices, by how it names its users:

- With a `user.iss` that is not the server's own: these users connect their accounts and approve their tools again. What they stored before stays with the user of the same `sub` without an issuer.
- With a `clientId` that is not the user's `sub`, such as the ID of an application: the user is asked to approve again, the user's memory starts empty, and feature flags are those of the `sub`. What was stored under the `clientId` stays with a caller given that `clientId` alone. Where flag rules name the ID of the application, give the plugin a `userIdResolver` that returns `ctx.authInfo?.clientId`.
- With an `extra.userId` or `extra.sub` that is not the `user.sub`: credentials, secrets and job runs start empty for that user; with both, cached answers and feature flags follow the `extra.userId`.
- Without a `sub`, but with a `token`: `authInfo.user.sub` is `direct:<hash>` in a direct call or a connected client, in place of `direct`, and `anon:webmcp:<hash>` on a page, in place of `anon:webmcp`. What is kept for such a caller starts empty with each new token, and direct callers of this kind share no cached answers with other processes.
- With `user` and no `extra.user`: `this.credentials` and `this.secureStore` now know the user, in direct calls too. With a `user` and another `extra.user`, `this.credentials` and `this.secureStore` follow the `user`; name the person as `extra.userId`.
- With `extra.user` and no `user` in a direct call or on a page: the call runs as that user, for authority rules too, in place of `direct` or an anonymous caller.
- With an `iss` that ends with a slash, over HTTP too: cached answers are computed once more.
- With a token that has no `iss`, over HTTP: the user connects accounts, approves tools and answers open questions again once, cached answers are computed once more, and job runs started before the update are not found.
- With `claimsMapping.tenantId`, a claim that is a number is `user.tenantId` as text in authority rules and event audiences, over HTTP too.

`deleteUser()` of `AUTH_PROVIDERS_VAULT` deletes the credentials kept under the name it is given; approvals, memory, job runs and what `this.credentials` and `this.secureStore` keep stay. The name is `{ sub }` for what was kept before and for the server's own users, and `{ sub, principalIssuer }` for a user of another issuer, written with or without a slash at its end, with `''` for a token that has no `iss`. A user with a tenant is named with `tenantId` and `issuer` too: the `iss` exactly as it was given, or `'direct'` for a direct call that named none. An earlier version of the server reads what was kept before: delete that as well when an account ends.

Otherwise unchanged: callers over HTTP and stdio, users a host names without an `iss` or with the one of the server or of its provider, and otherwise the subject authority rules read.

**Before:**

```typescript
// up to 1.15.9
setAuthInfo({ token, clientId: 'desk-app', user: { sub: 'ada', iss: 'https://127.0.0.1:9443' } });
```

**After:**

```typescript
// 1.15.10: the approvals, the credentials and the session of 'ada' at that issuer
setAuthInfo({ token, clientId: 'desk-app', user: { sub: 'ada', iss: 'https://127.0.0.1:9443' } });
```

**Automatic fix:** no

## BC-094: 1.15.10: a hook runs once per call in each app and server its class is installed in

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

The hooks that a plugin, a provider or an entry class declares or inherits run once for a call, in each app and each server the class is installed in. The hooks of a base class run first, at equal `priority`: a check that has to run before one of them needs a lower `priority`. A subclass that declares an inherited hook again has one hook, in the base class's place among the hooks of its `priority`. It has both hooks where it gives the hook another `filter` or `appliesTo`, or leaves out a `priority`, `before` or `after` of the base class: it cannot narrow a check of its base class. A hook of an entry class that can never run, and `before` and `after` options that form a cycle, stop the server at startup (`InvalidHookFlowError`, `HookOrderCycleError`) or log a warning: the warning names the hook and says what the server does. FrontMCP 2.0 does not start with either. After a refused start, start the server in a new process: a second start in the same one can log the warning instead. A hook decorator on a `#private` method logs a warning, as a flow cannot call that method. A hook on a setter, or on a method that a plain value overrides, logs a warning or fails the calls. To change: where a hook counts, records or bills, check how often such a hook runs; fix the hook a message or a warning names; and declare a hook on a method without `#`.

**Before:**

```typescript
@Plugin({ name: 'usage' })
class UsagePlugin {
  @ToolHook.Did('execute') #count() {} // 1.15.10 logs a warning: a flow cannot call it
}
```

**After:**

```typescript
@Plugin({ name: 'usage' })
class UsagePlugin {
  @ToolHook.Did('execute') count() {} // once for each call
}
```

**Automatic fix:** no

## BC-095: 1.15.10: work for one caller runs in a request of its own

**Package:** `@frontmcp/sdk`, `@frontmcp/plugin-cache` | **Category:** change | **Severity:** low

Work the server does for one caller while no call of theirs is open, such as a live view or the check of a webhook subscription, runs in a request of its own that names this caller. Work that every caller shares runs outside all requests. What a host notices, by the feature it uses:

- **Workflows with `trigger: 'event'`:** the `permissions` (a `custom` function too) and the `inputSchema` are checked in a request of the role `event:<event>`, in the emitter's trace, whoever emitted the event. A rule that reads the emitter from the request context (`FrontMcpContextStorage`) does not match there: the workflow does not start, and a warning names the event, the workflow and the reason. The role says which event started the workflow, not who emitted it, so a restriction to certain emitters belongs in the `authorities` of the tool that emits, or in a step that reads the emitter from the event's payload, which is the run's input. Unchanged: the role `event:<event>` that `roles` and the argument of `custom` name (`authInfo.extra.workflowTrigger`), and whom the run and its jobs run as. FrontMCP 2.0 does the same (BC2-235).
- **Webhook subscriptions:** after `events/subscribe`, `authorize()`, `match()` and `transform()` run in a request of the subscription's owner, without a token, session or headers. A call to a remote app with `remoteAuth` mode `forward`, or `mapped` with a mapper that has no credentials without the token, fails there with `RemoteAuthError`. When `authorize()` fails for this reason, the subscription stays, and gets no event until a check succeeds. Decide by the owner's claims, or give the event credentials of the server's own.
- **Webhook subscriptions stored by 1.15.7 or earlier**, where a provider may name the users (local mode with `providers`, remote mode with `additionalIssuers` or `verifyIssuer: false`): they get no event that needs their owner until the client's next `events/subscribe`, and the server logs a warning. Have these clients subscribe again.
- **Live views (`@HttpRoute({ sse })`):** each view runs in a request of the stream's reader, with the reader's caller, session and headers. A tool that a view calls does not see what a hook or the route stored with `this.context.set()` on the request that opened the stream: pass it as an argument, or store it in a hook of `tools:call-tool`.
- **Work that every caller shares:** a computed resource, the `factory` and `refresh` of a `global` credential, the connection to a remote app, and a server that a tool builds find no caller in the request context. Read what they need from the configuration, the environment or a secret manager. Do not choose a `global` credential by the caller's fields its `factory` gets: FrontMCP 2.0 leaves them out (BC2-071).
- **`@frontmcp/plugin-cache`:** a call that names another caller than its request skips the cache, unless every caller shares the entry. `this.callTool()` never makes one. Clear the cache once after the upgrade if events or live routes call cached tools.

The release notes of 1.15.10 list the smaller points: requests a tool sends to its own process, late calls, browser builds without `AsyncContext`, and traces.

**Before:**

```typescript
@Workflow({
  name: 'ship-order',
  trigger: 'event',
  event: 'order.paid',
  // up to 1.15.9: the request context of the rule is that of the tool that emitted order.paid
  permissions: [
    { action: 'execute', custom: () => new FrontMcpContextStorage().getStore()?.authInfo.user?.sub === 'billing' },
  ],
  steps,
})
class ShipOrder {}
```

**After:**

```typescript
@Workflow({
  name: 'ship-order',
  trigger: 'event',
  event: 'order.paid',
  // 1.15.10: it is one of event:order.paid, so the rule names that role; who may emit is up to the tool
  permissions: [{ action: 'execute', roles: ['event:order.paid'] }],
  steps,
})
class ShipOrder {}

// the tool that emits lets only 'billing' call it, and the payload says who the emitter is
this.scope.channelEventBus?.emit('order.paid', { orderId, paidBy: this.auth.user.sub });
```

**Automatic fix:** no

## BC-096: 1.15.10: an injected value fills every parameter and body field of its name

**Package:** `@frontmcp/adapters` | **Category:** change | **Severity:** medium

An `inputTransforms` entry of the OpenAPI adapter names a parameter or a top-level body field of the operation; up to 1.15.9 it named one input of a tool. Where a document has the name in more than one place, or in a body that is one `body` input, the value now fills each of them. A line at startup (`inputTransforms: an injected value fills every parameter and top-level body field of its name`) names the tools and the places. What changes for these tools:

- **Schema:** the tool doesn't list the places the value fills, and drops what a call sends there. Two exceptions: a part of a body's schema (`oneOf`, `anyOf`, `allOf`) that names the field stays listed, and what a call sends there is replaced; where only some variants name it, the value is sent only when the call has the name, and a line at startup says so.
- **Bodies that are sent now:** when a call leaves out an optional body that is one input, a body with the value alone is sent if the document requires no other property in it, also with PATCH and DELETE, and `bodyMapper` runs for it. An optional object in the query is sent the same way. In an optional body whose fields are inputs, a field that shares its name with a parameter is filled only when the call gives another field of the body, or the server has a value for each; a field that has the name alone is filled in any case, as before. GET and HEAD send no body.
- **Objects that take any name:** in a body or query object whose schema doesn't name the field but takes any, what a call sends under the name is dropped, or replaced where the operation has the name in another place. A line at startup names these objects. Nested objects don't change.
- **Values a place can't carry:** a list or an object is left out of an optional header or cookie parameter that shares the name, and of an object whose properties are sent as query parameters; a text with a line break is left out of such a header. What a call sends under the name is dropped there too. The log has a warning the first time a value is left out of an input. A required parameter is not listed either: where the server has no value it can carry, its default is sent, and without a default every call fails. Give that tool an entry for the one input the value is for, and the required one stays an argument of the call.
- **Credentials:** a value for the input of a security scheme (`securitySchemesInInput`) goes to that credential alone, and the tool neither lists nor sends an optional parameter or body field of the same name. One the document requires stays an argument of the call, as before, and so does a field of an optional body whose fields are inputs; lines at startup name both kinds. In the adapter's other tools a `global` value fills the input of that very name, as before; other places of the name stay arguments of the call, and a line at startup names them.

To change: read the lines at startup. Where one of the places is not for the value, no entry for the name itself may apply to that tool: use `perTool` or `generator` for it instead of `global`, and name the one input. Otherwise every place of the name gets the value. A body that is one input has no such choice: an entry for the name always fills its property. A `schemaTransforms` or `bodyMapper` that hides or sets the field can stay: `bodyMapper` still runs last.

**Before:**

```typescript
inputTransforms: {
  // addMember has `userId` in the query and in the body, as the inputs `queryUserId` and `bodyUserId`
  global: [
    { inputKey: 'userId', inject: callerId },
    { inputKey: 'queryUserId', inject: callerId },
  ],
}
```

**After:**

```typescript
inputTransforms: {
  generator: (tool) => {
    // an entry for `userId` fills both places of addMember, so that tool gets one for the query alone
    if (tool.name === 'addMember') return [{ inputKey: 'queryUserId', inject: callerId }];
    // no entry for a tool without the input: a line at startup would warn of it
    if (tool.name === 'ping') return [];
    return [{ inputKey: 'userId', inject: callerId }];
  },
}
```

**Automatic fix:** no

## BC-097: 1.15.10: a call sets no query parameter that an injected object or a credential has the name of

**Package:** `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

An object in the query is sent with one name for each property (`style: form` with `explode: true`, the default, and `deepObject`). Two kinds of names in the query are the server's own, and an OpenAPI adapter tool refuses a call that sets one of them.

- **The names of an object that an `inputTransforms` entry injects for a whole parameter:** the object is sent as it is. A call that sets a query parameter of such a name, or a property of another object, fails with `INVALID_QUERY_PARAMETER` (400).
- **The names of the operation's query credentials:** a call that gives one to a property of an object fails, and the error begins with `Query parameter collision`. When the server has no value for the credential, this goes only for the name itself, in a property the object's schema does not declare.

Where the document requires the parameter or property, or has the value as its default, the call does not fail: that value is left out, and so is a property of an injected object that has the name of a credential the server sends. The log has a warning the first time this happens. A Skilled OpenAPI operation has the same rule for credentials: its failed result has an `error` that begins with `request build failed:`.

Every other name is unchanged. When an injected object has the name of a parameter, give that parameter an entry too: then the tool does not list it.

**Before:**

```typescript
// GET /orders has the query parameters `filter` (an object of any properties) and `status`
inputTransforms: {
  global: [{ inputKey: 'filter', inject: () => ({ status: 'open' }) }],
}
```

**After:**

```typescript
inputTransforms: {
  global: [
    { inputKey: 'filter', inject: () => ({ status: 'open' }) },
    // the tool does not list `status`, and `filter` alone sends it
    { inputKey: 'status', inject: () => undefined },
  ],
}
```

**Automatic fix:** no

## BC-098: 1.15.10: a field a body only lists in `required` is an input

**Package:** `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

1.15.10 reads OpenAPI documents with mcp-from-openapi 2.12, which reads these parts of a document another way:

- **A field that a body lists in `required` and does not describe in `properties`** is an input of the tool, which takes any value but `null`. It is required where the body is, so a call without it fails with `Invalid arguments for tool '…'` before anything is sent; up to 1.15.9 the tool had no such input, and the request went out without the field. Where a parameter has the same name, the two inputs are `queryId` and `bodyId` for `id` (`pathId` or `headerId` for a parameter in the path or a header), and there is no input `id` any more. An `inputTransforms` entry for `id` fills both.
- **An operation whose security requirement names scopes that are no list** (`{ login: { read: true } }`) makes no tool. A warning at startup names its place in the document, and another one names operations that make no tool for other reasons.
- **`tags` written as a text** (`tags: public, beta`) count as a list: `includeTags: ['public']` offers a tool for the operation now, and `excludeTags: ['public']` leaves it out.
- **A path with a query or a fragment** (`/feed?format=json`, `/feed#top`) is left out by `excludePaths: ['/feed']` too.
- **A `title` or `description` beside a `$ref`**, in a document of OpenAPI 3.1 or later, is the text of that input or output. Up to 1.15.9 the tool had the text of what the `$ref` names, as it still has for OpenAPI 3.0 and Swagger 2.0.
- **A merge key in a YAML document** (`<<: *audit`) adds the fields of the map it names, where up to 1.15.9 the tool had an input `<<`. A `<<` that is neither a map nor a list of maps stops the server at startup (`Merge sources must be maps or map aliases`), also inside an example: where it is the name of a field, put it in quotes (`'<<'`).
- **A `$ref` that leads to a list, a number or a text** (`enum: { $ref: '#/x-sizes' }`) is that value. A call the `enum` doesn't allow fails with `Invalid arguments for tool '…'` before anything is sent.
- **A `$ref` that points through another one** (`#/components/schemas/Alias/properties/id`, where `Alias` is a `$ref` itself) leads to the schema behind it, so the tool lists its type and checks it.
- **A document that takes far more work to read than its size tells** stops the server at startup, with the reason: a YAML document nested more than 500 levels deep, operations that share parts with more than 500,000 values, counted again for each operation and without schemas (a path item, a body, a response, the servers), `$ref`s to lists, maps and texts that repeat more than 500,000 entries (ten characters of a text count as one), `$ref`s that point through more than 1,000,000 others, or a `$ref` to another document whose references copy more than 1,000,000 values or take as much work. The limits from 1.15.12 on are in BC-100.
- **A schema that refers to itself, in a document with a `$ref` to another one:** where it does so both with a plain `$ref` and with one that has `properties` beside it, the server can stop at startup (`Maximum dereference depth (500) exceeded at #/…`), when a `$ref` with another key beside it leads there. Where it starts and a line at startup names a `$ref` that is not resolved, what that `$ref` describes is not checked, only by the API. Update to 1.15.12, or put the whole API in one document. With `loadOptions: { dereference: false }` the server starts too, but a body described by a `$ref` is one `body` input that is not checked, and a value injected for a field of that body is not sent.
- **An operation that isn't valid**, read with `loadOptions: { validate: false }`, makes a tool now also when its `operationId` is a number, a response is `null` or `parameters` is `{}`. It can take the name the tool of another operation had, also one that is its `operationId`. Of operations that share a name, the first by path and method has it, wherever it stands in the document. What a per-tool option (such as `inputTransforms.perTool`) sets for the name applies to that one only, and a line at startup names the others: give such operations an `operationId` of their own, and use the name the tool gets from it as the key.

Two changes are FrontMCP's own:

- **A tool of the OpenAPI adapter with a `$ref` that stays unresolved** (one to another document without `loadOptions.refResolution`, or any with `loadOptions: { dereference: false }`): a call is checked against the rest of the tool's input schema. One that leaves out a required argument, sends an argument the tool doesn't have or gives another one a value its schema doesn't take fails with `Invalid arguments for tool '…'` before anything is sent. A line at startup names what is not checked, up to ten places: `Arguments are not checked against /properties/…/$ref of the input schema, only by the API`.
- **An operation of a Skilled OpenAPI bundle whose `inputSchema` has a `$ref` that leads outside it:** the input is checked against the rest of the schema, with its formats (`email`, `uri`, `date-time`), and filled in with its defaults. One that doesn't match fails with `input validation failed: …`. When the bundle is applied, a line names what is not checked: up to ten places, or the whole `inputSchema` when it has a keyword the plugin can't check, such as `if`.

To change: compare `tools/list` before and after the update. Use the new names where code, a prompt or the instructions of a skill names the old input. Describe the field in `properties` to give its input a type, or take it out of `required`, in the document or in an overlay (`loadOptions.overlays`): without it in `required` the tool is the one of 1.15.9. Write the scopes as a list (`{ login: ['read'] }`). `compileSkilledBundleFromOpenApi()` gives the new inputs to the operations of a bundle when it is compiled again, and throws for an operation a skill names that makes no tool.

**Before:**

```typescript
// POST /notes has the query parameter `id` and the body { required: ['id', 'title'], properties: { title: { type: 'string' } } }
await callTool('addNote', { id: '7', title: 'a' }); // POST /notes?id=7 with the body {"title":"a"}, without the `id` it requires
```

**After:**

```typescript
await callTool('addNote', { queryId: '7', bodyId: '7', title: 'a' }); // POST /notes?id=7 with the body {"id":"7","title":"a"}
```

**Automatic fix:** no

## BC-099: 1.15.10: large inputs name their first problems only

**Package:** `@frontmcp/sdk`, `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

With a schema of Zod 4.5 or later, large inputs, and smaller ones with many levels, name their first problems only, and the last entry of the refusal says that there can be more. This holds for the input of a tool, an agent, a job, a workflow and an event, for the answer to an elicitation, for the arguments of a tool made from an OpenAPI document and of an operation of a skill, and for the requests that FrontMCP adds to MCP, such as `skills/search`. All others name every problem, as before, and so do some schemas, such as compiled ones. A function given to `.superRefine()` or `.check()`, or a transform with a second parameter, is not called for a value with more than 4,000 problems, or fewer in a value with many levels: the value is refused. In an option of a union, or before a `catch()`, it is called and gets them all; with far more problems at the same time, the value is refused then too. If the items of a list have an async check in an option of a union, or before a `catch()`, the problems of all items count together. An async check behind the union or the `catch()` has no such limit. A function given to `.catch()` is called, but gets the first 4,000 problems only, or fewer in a value with many levels, so what it returns can differ from what Zod alone gives. Problems that a function of your own adds to the items or fields of that value count too. A recursive schema, where a part leads back to the whole, reads about 160 to 250 levels of a value, or fewer, large or small. The number depends on the schema, as it counts schemas that run inside of each other, and is lower where the call stack is small, as in a web worker. A deeper value is refused with "the value has too many levels". A part that takes any value, such as `z.any()`, has no such limit. Otherwise, which inputs are accepted, and the data a tool gets, is as before.

To change: nothing, unless a tool takes a value with more levels: send it flat, such as a list whose entries name their parent, or take that part with `z.any()` and check it in the tool's own code. A client that corrects a large input by the problems it names sends it again to get the next ones. We recommend Zod 4.6.1 or later.

**Before:**

```typescript
// `items` is a large list: the refusal names its problems
await callTool('addItems', { items });
```

**After:**

```typescript
// `items` is a large list: the refusal names the first problems, and "the value is large: there can be more problems than the ones named"
await callTool('addItems', { items });
```

**Automatic fix:** no

## BC-100: 1.15.12: all tools of an OpenAPI document share a size limit, and some API keys make no tool

**Package:** `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

1.15.12 reads OpenAPI documents with mcp-from-openapi 2.13.0, which refuses more:

- **Tools that are very large together:** all generated tools of a document may hold 10,000,000 schema nodes (more for a document of over 1.7 million characters). Above it the server stops at startup. `compileSkilledBundleFromOpenApi()` throws above the same limit, counted for the operations that its skills name.
- **An API key in a header that the HTTP client or a proxy sets** (`Host`, `X-Forwarded-User`): an operation that needs it makes no tool, and the console names the operation at startup. Where the `security` of the operation has another alternative, that one is used. In a Skilled OpenAPI bundle, an operation whose auth binding has such a header fails each call (`security resolve failed: …`).
- **An option of `loadOptions` of another type than its own** (`allowedHosts: 'example.com'` is no list) stops the server at startup.
- **An object as a credential**, such as a `Buffer`: each call that needs it fails.

In a document with a `$ref` to another one, a schema that refers to itself no longer stops the server, and only the `$ref`s with other keys beside them count toward the limit of 1,000,000 copied values.

To change: above the size limit, choose the operations with `includeTags` or `includePaths` of `generateOptions`, or raise `maxTotalSchemaNodes` there; `compileSkilledBundleFromOpenApi()` has no option for it, so split the bundle. Take an API key in such a header out of the document with an overlay: only its scheme, as below, since the operation can need another credential too, and also from the requirement of the whole document (`$.security[0].proxyUser`) where that names it. Then set the header: a value that is the same for every caller goes into `additionalHeaders`, and one that differs by caller is set with `headersMapper`. Both are set on every request of the adapter, so where only some operations may get the value, give these an adapter of their own, with `includePaths` there and `excludePaths` in the other one. An operation of a bundle needs the key in another header. Give a credential as a text (`buffer.toString()`).

**Before:**

```typescript
// GET /orders has `security: [{ token: [], proxyUser: [] }]`: a token, and an API key in the header `X-Forwarded-User`
OpenapiAdapter.init({
  name: 'shop',
  url,
  baseUrl,
  staticAuth: { jwt: token, apiKey: 'reporting' },
});
```

**After:**

```typescript
OpenapiAdapter.init({
  name: 'shop',
  url,
  baseUrl,
  loadOptions: {
    overlays: {
      overlay: '1.0.0',
      actions: [{ target: "$.paths['/orders'].get.security[0].proxyUser", remove: true }],
    },
  },
  staticAuth: { jwt: token },
  additionalHeaders: { 'X-Forwarded-User': 'reporting' }, // the same for every caller, sent with every operation
});
```

**Automatic fix:** no

## BC-101: 1.15.13: an OpenAPI operation is not called where the credential of the caller is missing

**Package:** `@frontmcp/adapters` | **Category:** change | **Severity:** low

A tool of the OpenAPI adapter refuses a call where the caller's credential for its operation is missing, also when `additionalHeaders` or `staticAuth` fill another scheme of it. The call fails with `Authentication required for tool '…'`, which names the missing scheme, and nothing is sent.

- **The caller's credential** is what `securityResolver` or a function of `authProviderMapper` returns, the client's token with `passthroughCallerToken` (for an HTTP bearer scheme), or the credential in the tool input (`securitySchemesInInput`, `includeSecurityInInput`). One that a `headersMapper` sets counts as the caller's too. Where only a `headersMapper` gives it, map its scheme in `authProviderMapper` too (`userToken: () => undefined`): the call is then refused unless the `headersMapper` sets the credential. A value of `additionalHeaders` replaces the caller's credential in the same header. One of a function, the client's token or the tool input then does not count.
- **An operation with alternatives** (more than one entry in `security`): the credential of `securityResolver`, or the client's token, is sent where it completes an alternative together with `additionalHeaders`, and no alternative is complete without it. A `headersMapper` gets the request with it.
- **A call is not refused** where its credentials are all that one alternative needs, where the operation can be called without a credential (`{}`, or a client certificate alone, as an alternative), or where the caller has a credential and another scheme is missing.

To change: return the credential of the caller. Where the API does not need it for an operation, take its scheme out of the document with an overlay (`loadOptions.overlays`), as below. An operation without `security` of its own has the requirement of the whole document: give it its own with `{ target: "$.paths['/reports'].get", update: { security: [{ appKey: [] }] } }`.

**Before:**

```typescript
// GET /reports has `security: [{ appKey: [], userToken: [] }]`, and the API takes the app key alone
OpenapiAdapter.init({
  name: 'desk',
  url,
  baseUrl,
  additionalHeaders: { 'X-App-Key': appKey },
  authProviderMapper: { userToken: tokenOf },
});
```

**After:**

```typescript
OpenapiAdapter.init({
  name: 'desk',
  url,
  baseUrl,
  loadOptions: {
    overlays: {
      overlay: '1.0.0',
      actions: [{ target: "$.paths['/reports'].get.security[0].userToken", remove: true }],
    },
  },
  additionalHeaders: { 'X-App-Key': appKey },
  authProviderMapper: { userToken: tokenOf },
});
```

**Automatic fix:** no

## BC-102: 1.15.14: authorities and authorize() of an event also run before each retry of a webhook delivery

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Before each retry of a webhook delivery, on every runtime, the event's `authorities` and then its `authorize()` are asked whether the owner of the subscription may still get the event. They run as they do on a publish: in a request of the owner, with the stored `subscriber` and arguments, and without a token or headers. Together they have `events.webhook.delivery.timeoutMs` (10 seconds) to answer. A delivery has up to four retries (`events.webhook.delivery.maxAttempts`, 5 attempts), so `authorize()` may be called several times for one delivery. The first attempt is checked too when it comes later than `events.subscriptions.reauthorizeEveryMs` (5 minutes) after the last check.

- **A refusal** (the rule denies, or `authorize()` throws an `EventForbiddenError` or another `PublicMcpError`) ends the subscription and drops the delivery.
- **A check that cannot be made** (`authorize()` throws any other error, needs the owner's token, or does not answer in time) refuses nothing: the last check holds until it is older than `reauthorizeEveryMs`. After that the delivery is kept, without using an attempt, and waits until a check can be made or the client refreshes the subscription, at most until `events.webhook.delivery.retryWindowMs` (15 minutes) is over.
- **A hook that takes long:** an attempt whose hook of `events:deliver` needs longer than `timeoutMs` and 30 seconds counts as failed, and the event is sent again, also when the callback already took it.

To change: let `authorize()` answer from data the server can read without the owner's request, such as the owner's stored claims or an upstream asked with the server's own credentials. Let it answer quickly, as the delivery waits for it, and let it change nothing, as it may be called several times for one delivery.

**Before:**

```typescript
const invoicePaid = event({
  name: 'invoice.paid',
  inputSchema: { accountId: z.string() },
  payloadSchema: { invoiceId: z.string() },
  // needs the token of the owner's own request, which a retry does not have
  async authorize({ accountId }) {
    await this.callTool('crm:get_account', { accountId });
  },
});
```

**After:**

```typescript
const invoicePaid = event({
  name: 'invoice.paid',
  inputSchema: { accountId: z.string() },
  payloadSchema: { invoiceId: z.string() },
  // answers from what the server can read itself, and may run several times for one delivery
  async authorize({ accountId }, subscriber) {
    if (await memberships.has(accountId, subscriber.sub)) return;
    throw new PublicMcpError('not a member of this account', 'NOT_A_MEMBER', 403);
  },
});
```

**Automatic fix:** no

## BC-103: 1.15.14: an operation whose input schema can't be counted for its patterns refuses its inputs

**Package:** `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

An operation whose input schema can't be counted for its patterns refuses its inputs, and says which keyword is the reason. Before a text is matched with a pattern that can take too long, the steps for it are counted. That needs every keyword to have its own type:

- **`pattern`** is one text. As a list, it mostly can't be counted if one of its patterns can take too long, and it can never be counted beside such a pattern as below.
- **`prefixItems`** is a list of schemas. Anything else can't be counted beside a pattern that can take too long in a `oneOf`, in `contains` or in `patternProperties`.

This holds for the operations of a Skilled OpenAPI bundle, and for a tool of the OpenAPI adapter where `schemaTransforms.input` returns such a schema. For such a tool, a pattern in a `oneOf` beside the keyword is no reason.

The call fails with `its texts are not matched with the patterns of its schema: they are not counted where that has pattern at /properties/code`, and nothing is sent.

To change: correct the keyword that the message names, in the `inputSchema` of the operation in the bundle, or in what `schemaTransforms.input` returns.

**Before:**

```typescript
// The `inputSchema` of an operation in a Skilled OpenAPI bundle
const inputSchema = {
  type: 'object',
  properties: { code: { type: 'string', pattern: ['[a-z]+@', '[0-9]+@'] } },
};
```

**After:**

```typescript
const inputSchema = {
  type: 'object',
  properties: { code: { type: 'string', pattern: '[a-z]+@|[0-9]+@' } },
};
```

**Automatic fix:** no

## BC-104: 1.15.14: a package's tool refuses arguments that take too many steps to match with its patterns

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A tool that a package gives as a plain object with a JSON Schema `inputSchema` (`App.esm()`, `Tool.esm()`) counts the steps that a pattern can take for a text before it matches them. A pattern whose time grows in proportion to the text, such as `^[a-z]+@`, has no limit. For any other, the tool refuses the arguments with `Invalid tool input` in two cases:

- **A text needs too many steps.** All texts of one call can take 200,000,000 steps together. The message names the text and the pattern: `is not matched with the pattern [a-z]+@`.
- **The schema can't be counted.** That is a schema with a `$ref` to a part of a definition, such as `#/$defs/pack/properties/names`, or with a keyword of another type than its own, such as a list as `pattern`. The message names the keyword: `they are not counted where that has $ref at /properties/names`.

An answer to a question (`this.elicit()`) with a text that needs too many steps is refused in the same way.

To change: write the pattern so that no two alternatives, and no two repetitions beside each other, can take the same character, and anchor it at its start: `^[a-z]+@` for `[a-z]+@`. Point the `$ref` at a definition itself: `#/$defs/names`.

**Before:**

```typescript
// The `inputSchema` of a tool in the package
const inputSchema = {
  type: 'object',
  properties: {
    code: { type: 'string', pattern: '[a-z]+@' },
    names: { $ref: '#/$defs/pack/properties/names' },
  },
  $defs: { pack: { type: 'object', properties: { names: { type: 'array' } } } },
};
```

**After:**

```typescript
const inputSchema = {
  type: 'object',
  properties: {
    code: { type: 'string', pattern: '^[a-z]+@' },
    names: { $ref: '#/$defs/names' },
  },
  $defs: { names: { type: 'array' } },
};
```

**Automatic fix:** no

## BC-105: 1.15.14: the OTLP log sink sends an export again only when the collector was not reached or its answer asks for it

**Package:** `@frontmcp/observability` | **Category:** change | **Severity:** low

The OTLP log sink (`{ type: 'otlp', endpoint }` in `observability.logging.sinks`) follows the OTLP rules for a refused export:

- **Sent again**: an export that did not reach the collector, or that it answered with 408, 429, 502, 503 or 504. The sink waits 5 seconds, or longer (up to 60 seconds) where `Retry-After` says so.
- **Dropped**: an export with any other refusal, such as 400, 401, 413 or 500. The error output names the status and the number of entries: `[OtlpSink] Export failed: HTTP 401 (12 entries dropped)`. The sink does not follow redirects; configure the final address.

One text in an export (a message, an error's message or stack, an attribute) has up to 32,768 characters, and the rest of a longer one is cut off. An entry has up to 128 attributes of its own; `droppedAttributesCount` is the number of the others. The other sinks get all of it.

To change: nothing, where the collector or gateway answers as OTLP says. One that is unavailable for a while must answer 503 (or 429, 502, 504), not 500, for its entries to be sent again.

**Before:**

```typescript
// The gateway in front of the collector, while it restarts
response.status(500).end();
```

**After:**

```typescript
// 503 asks for the export again, after 10 seconds here
response.status(503).set('Retry-After', '10').end();
```

**Automatic fix:** no

## BC-106: 1.15.14: a `matches` rule denies a value that takes too many steps to match with its pattern

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

A `matches` condition of `authorities` counts the steps that its pattern can take for a value before it matches it. A pattern whose time grows in proportion to the value, such as `^\w+$`, has no limit. For any other, a value that needs more than 200,000,000 steps can't be checked, and access is denied. That holds below `not` too: a rule that denies on a match denies such a value. In `anyOf`, or with `operator: 'OR'`, another rule can still grant.

The denial says `could not be checked: the pattern can take too long to match the value`.

To change: write the pattern so that no two alternatives, and no two repetitions beside each other, can take the same character. For a fixed set of values, use a list with `op: 'in'`.

**After:**

```typescript
@Tool({
  name: 'read_report',
  inputSchema: { kind: z.string() },
  authorities: { attributes: { conditions: [{ path: 'input.kind', op: 'in', value: ['weekly', 'monthly'] }] } },
})
```

**Automatic fix:** no

## BC-107: 1.15.14: what the server reads for itself has a time limit until the answer is read

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** low

What the server reads from another address for itself has a time limit, which holds until the answer is read. Most of these answers have a limit for their size too:

- **The instructions of a skill** (`instructions: { url }`): 30 seconds and 16 MiB.
- **A package** (`App.esm()`, `Tool.esm()`): 15 seconds for its list of versions, and 30 seconds for its code.
- **A provider that users sign in with** (`auth.provider`, `auth.providers`): 30 seconds for a token or a user, and 10 seconds for its metadata or the registration of a client. Each answer can have 1 MiB.
- **A remote app with a client of its own** (`remoteAuth: { mode: 'oauth', clientId, clientSecret }`): 30 seconds for the token and for each metadata document, and 60 seconds for all metadata documents together. Each answer can have 16 MiB.

A request that goes over a limit is ended, and what needs its answer fails. These limits have no option.

To change: let the address answer within its limit. Instructions that need longer can be a file of the project, or the skill's class can read them itself in `loadInstructions()`.

**Before:**

```typescript
@Skill({
  name: 'review',
  description: 'Review a change',
  // The address needs longer than 30 seconds, or answers with more than 16 MiB
  instructions: { url: 'https://docs.example.com/review.md' },
})
class ReviewSkill extends SkillContext {}
```

**After:**

```typescript
@Skill({
  name: 'review',
  description: 'Review a change',
  instructions: { file: './review.md' },
})
class ReviewSkill extends SkillContext {}
```

**Automatic fix:** no

## BC-108: 1.15.14: a sign-in belongs to the server that started it

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

With a Redis or SQLite `auth.tokenStorage`, or an adapter of your own there, a server writes its `info.name` into what it stores about a sign-in: the pending sign-in, the sign-in at a provider, the authorization code and the refresh token. A record that names another server is not found. This holds in local and remote mode.

The same holds for what a server signs: the links to authorize an app and to connect a credential name the server that made them, and another server does not accept them, also with the same `JWT_SECRET`.

- **Update all servers that share a store together.** To end the sign-ins from before the update, give each server its own `keyPrefix` or SQLite file. Everybody then signs in again once, and what else the server kept in that store starts empty.
- **All instances of a server need the same `info.name`.** Names are compared exactly, upper and lower case and spaces included. Instances with different names do not find each other's sign-ins, codes and refresh tokens.
- **After a change of `info.name`, everybody signs in again once.**
- **Give each server its own `info.name`.** Two servers with the same name still share these records on one store, and accept each other's links with one `JWT_SECRET`. Projects made with `frontmcp create` before 1.15.14 are all named `Demo 🚀` until you change it; a new one has the name of its project. Where two servers have to keep one name, give each its own `keyPrefix` on Redis, or its own SQLite file, and its own `JWT_SECRET`.
- **During a rolling update**, a sign-in under way may have to be started again: an authorization code without a name is refused.
- **A link made before the update** to authorize an app leads to the ordinary sign-in, and one to connect a credential is refused: run the tool again for a new one. If you sign a link yourself with `signCredentialResumeToken()`, give it the `info.name` as `server`.
- **A call that asks several questions** (MCP 2026-07-28) and is under way during the update asks again what it had answers to. In a rolling update it does so each time it moves between an earlier and an updated instance.

`StorageAuthorizationStore` and `StorageFederatedAuthSessionStore` have a new option, `serverName`. If you create one yourself without it, it finds every record.

To change: give all instances of a server one `info.name`.

**Before:**

```typescript
@FrontMcp({
  info: { name: `desk-${process.env['HOSTNAME']}`, version: '1.0.0' },
  apps: [DeskApp],
  auth: { mode: 'local', tokenStorage: { redis: { host: 'redis' } } },
})
export default class Server {}
```

**After:**

```typescript
@FrontMcp({
  info: { name: 'desk', version: '1.0.0' },
  apps: [DeskApp],
  auth: { mode: 'local', tokenStorage: { redis: { host: 'redis' } } },
})
export default class Server {}
```

**Automatic fix:** no

## BC-109: 1.15.14: on Cloudflare Workers and other edge runtimes, a call over the limit of a host waits for a free place

**Package:** `@frontmcp/plugin-skilled-openapi`, `@frontmcp/guard` | **Category:** change | **Severity:** low

OpenAPI skills on Cloudflare Workers and other edge runtimes: a call over `outbound.maxConcurrencyPerHost` waits for a free place. Waiting calls are served in no fixed order.

On an edge runtime such as Cloudflare Workers, a running call renews its place of a `concurrency` limit every 5 seconds, which is a write in a shared `throttle.storage`. A call that ends sooner renews nothing.

To change: raise `maxConcurrencyPerHost` (10 by default) where more calls may run at one host at a time, as below.

**Before:**

```typescript
// up to 10 calls run at one host at a time
SkilledOpenApiPlugin.init({ source });
```

**After:**

```typescript
// up to 20 calls run at one host at a time
SkilledOpenApiPlugin.init({ source, outbound: { maxConcurrencyPerHost: 20 } });
```

**Automatic fix:** no

## BC-110: 1.15.14: a secret of only spaces counts as unset

**Package:** `@frontmcp/sdk`, `@frontmcp/auth`, `@frontmcp/plugin-codecall`, `@frontmcp/plugin-remember` | **Category:** change | **Severity:** low

`MCP_SESSION_SECRET`, `MCP_ELICITATION_SECRET`, `MCP_EVENTS_SECRET`, `MCP_CODECALL_SECRET`, `MCP_SERVER_SECRET`, `REMEMBER_SECRET`, `MCP_MEMORY_SECRET`, `VAULT_SECRET` and `JWT_SECRET` count as unset when they hold only spaces, tabs or line breaks. The next variable in line is then used. Without one, the server behaves as without the secret: in production, a server that needs `MCP_SESSION_SECRET`, or that keeps event subscriptions in Redis or SQLite, does not start.

If a deployment has such a value, set a real secret. Sessions, waiting questions and stored values from before the update do not open with it.

A production server that keeps questions and answers (`elicitation`) in Redis or SQLite without a secret logs one warning, which names the variable to set: `MCP_ELICITATION_SECRET`. `MCP_SESSION_SECRET` or `MCP_SERVER_SECRET` does as well. After you set one, a persistent question that waited is asked again. 2.0 does not start without a secret there.

To change: set each secret to the output of `openssl rand -hex 32`, the same value on every instance of a server.

**Before:**

```bash
# counts as unset
MCP_SESSION_SECRET="   "
```

**After:**

```bash
# openssl rand -hex 32
MCP_SESSION_SECRET="<64 hex digits>"
```

**Automatic fix:** no

## BC-111: 1.15.14: a stored provider token without an expiry is kept for 30 days

**Package:** `@frontmcp/auth` | **Category:** change | **Severity:** low

A token of a provider that users sign in with (`auth.provider`, `auth.providers`) and that has no expiry is kept for 30 days after it was last stored. The 30 days start again each time the client refreshes its access token, so a user keeps the provider for as long as the sign-in lasts.

The same holds for `StorageOrchestratedTokenStore` and `InMemoryOrchestratedTokenStore` when you create one yourself without `defaultTtlMs`.

To change: nothing for the sign-in of a server. For a store of your own that keeps such tokens for longer, set `defaultTtlMs`.

**Before:**

```typescript
const tokens = new StorageOrchestratedTokenStore(storage, { encryptionKey });
```

**After:**

```typescript
const DAY_MS = 24 * 60 * 60 * 1000;
const tokens = new StorageOrchestratedTokenStore(storage, { encryptionKey, defaultTtlMs: 90 * DAY_MS });
```

**Automatic fix:** no

## BC-112: 1.15.14: in remote mode a link to authorize an app signs in at the provider

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** low

In remote mode with `incrementalAuth`, a link to authorize an app sends the browser to the identity provider. The app is added only when the user who signs in there is the user the link was made for. Anyone else gets an error page and no code, and the link stays used. The token the client then gets has a provider token of its own, so `this.orchestration.getToken()` finds one.

- **`incrementalAuth.requireSignIn` has no effect in remote mode.** The link signs in at the provider with `true`, with `false` and without the option, in every browser. A provider that still knows the user may send them back without asking anything.
- **Remote mode has no page for the link**, so a custom `@AuthUi` page for the slot `incremental` is shown in local mode only.
- **The link of an anonymous caller** (`allowDefaultPublic`) is an ordinary sign-in at the provider.
- **A page of a link opened before the update** cannot be submitted any more: run the tool again for a new link.

Local mode is the same as before. 2.0 has the same rule (BC2-219).

To change: nothing. You can remove `requireSignIn` from the options of a server in remote mode.

**Before:**

```typescript
auth: {
  mode: 'remote',
  provider: 'https://idp.example.com',
  clientId: 'desk',
  incrementalAuth: { enabled: true, requireSignIn: false },
},
```

**After:**

```typescript
// the link signs in at the provider, with or without the option
auth: {
  mode: 'remote',
  provider: 'https://idp.example.com',
  clientId: 'desk',
  incrementalAuth: { enabled: true },
},
```

**Automatic fix:** no

## BC-113: 1.15.14: a server without sessions needs no `MCP_SESSION_SECRET`

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A production server that keeps no sessions starts without `MCP_SESSION_SECRET`, and serves clients before MCP 2026-07-28 too: a Node server on `transport.protocol: 'stateless-api'`, `createFetchHandler()` (Next.js and other web frameworks), and a Cloudflare Worker without `sessions`. A route with `auth: true` (`http.routes`) needs no secret on any server. `/readyz` has no `session-secret` check on a server without sessions.

A server that has the secret behaves as before.

The secret stays the fallback for what a server stores: questions and answers (`elicitation`), event subscriptions, the runs of CodeCall and what Remember keeps. Where one of these is in Redis or SQLite, set `MCP_SESSION_SECRET` or the variable of that store.

To change: nothing. Where the secret was set only for older clients, you can leave it out.

**Before:**

```bash
# a server on Next.js, for clients before MCP 2026-07-28
MCP_SESSION_SECRET="<64 hex digits>"
```

**After:**

```bash
# nothing to set
```

**Automatic fix:** no

## BC-114: 1.15.14: a skill does not publish files whose names begin with a dot

**Package:** `@frontmcp/sdk`, `@frontmcp/adapters`, `frontmcp` | **Category:** change | **Severity:** low

A file or folder in a skill's folder whose name begins with a dot, such as `.eslintrc.json` or `.github/`, is not part of the skill. The same holds for a link that leads to one, except into the `..data` folder of a mounted Kubernetes volume. Clients do not see it in `skills/list`, `skills/get` and `resources/directory/read`, reading it answers "not found", and `frontmcp build`, `frontmcp skills install`, `frontmcp skills export` and the `install` command of a built CLI do not copy it. This applies to a folder loaded with `skillDir()` and to the resource folders of a `@Skill`.

Folders above the skill do not count: a skill in `.claude/skills` or in a package below `node_modules/.pnpm` works as before.

At startup the server logs one warning for each skill folder with such files: the folder, and how many it leaves out. `frontmcp skills export --check` reports a copy that still has one: export the skill again.

To change: give a file that clients need a name without the dot, and say in `SKILL.md` which name to save it under.

**Before:**

```text
skills/lint-setup/
  SKILL.md
  assets/.eslintrc.json   # not published
```

**After:**

```text
skills/lint-setup/
  SKILL.md                # says to save the file as .eslintrc.json
  assets/eslintrc.json
```

**Automatic fix:** no

## BC-115: 1.15.14: servers of one store can keep what they store apart

**Package:** `@frontmcp/sdk`, `@frontmcp/auth`, `@frontmcp/plugin-approval` | **Category:** change | **Severity:** medium

`future: { storesPerServer: true }` gives a server its own space in a Redis, SQLite or KV store that other servers use too. Its keys or records name the server by its `info.name`, as they do by default in 2.0. The option is off by default, and what the server stored stays where it is.

Servers of different names that share a store share these things while it is off:

- the approvals of the Approval plugin,
- the credentials of `authProvidersVault` and of `this.credentials`, and the secrets of `this.secureStore`,
- the consent and the apps that a user approved, and the clients registered at `/oauth/register`,
- sessions, elicitations that wait for an answer, and the tasks of a signed-in caller without a session.

A server warns once at startup when a server of another name used its store before it. It looks in `auth.tokenStorage`, else in the Redis store of the tasks. For this it keeps its own name there, under the key `store-server`. A server that is alone on its store gives no warning. `storesPerServer: false` keeps the stores shared without the warning and the key. Servers that share nothing but another store, such as the `storage` of the Approval plugin or the SQLite file of the sessions, are not warned.

**When you turn it on, the server does not find what it stored before:**

- Clients open a new session, so people who are connected connect again. Sign-ins themselves stay valid, but consent is asked once more.
- A tool that was approved or denied before asks again.
- Users connect the credentials of `authProvidersVault` and `this.credentials` again. A `factory` runs again.
- Secrets of `this.secureStore` have to be stored again.
- Tasks that a caller started without a session are not found. Let them end first.

Registered clients stay known. The old keys stay in the store until they expire or you delete them.

What to know:

- Turn it on for all instances of a server at once, and give them the same `info.name`. In a distributed deployment the sessions, the heartbeats and the messages between instances move together.
- A prefix that you set stays as it is: `redis.keyPrefix` for the sessions, `namespace` of the Approval plugin, `authProvidersVault.namespace`. The default value written out counts as not set. Two servers with the same prefix still share what is under it.
- After a change of `info.name` the server does not find what it stored under the old name.
- Job runs, limits, cached results, remembered values and the runs of CodeCall are not part of the option. Give each server its own `jobs.store.keyPrefix` and `throttle.keyPrefix`, and its own `keyPrefix` or namespace in these plugins.

Without the option, a database, a file or a key prefix of its own keeps each server apart. The SQLite store of the sessions has no prefix, so there it takes a file of its own.

**Before:**

```typescript
// two servers, "desk" and "billing", on one Redis
@FrontMcp({
  info: { name: 'desk', version: '1.0.0' },
  apps: [DeskApp],
  redis: { host: 'redis' },
})
export default class Server {}
```

**After:**

```typescript
@FrontMcp({
  info: { name: 'desk', version: '1.0.0' },
  apps: [DeskApp],
  redis: { host: 'redis' },
  future: { storesPerServer: true },
})
export default class Server {}
```

**Automatic fix:** no

## BC-116: 1.15.14: `login.subject` can tell accounts apart by letter case

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

`auth.login.subject` with `strategy: 'per-account'` makes the `sub` of a login from the lower-case form of the field's value, so `Dana` and `dana` are one account. The new option `ignoreCase: false` takes the value as it was submitted, as 2.0 does by default.

A server with `per-account` and no `ignoreCase` warns once at startup. Nothing else changes until you set the option.

- **`ignoreCase: false`** is right where `authenticate()` tells the two values apart, as for an API key. An account whose value has a capital letter gets a new `sub` at its next sign-in: what the server and your tools keep under the old one is not found under the new one. Other accounts keep their `sub`.
- **`ignoreCase: true`** is right for a value that `authenticate()` accepts in any letter case, such as an email address. It keeps every `sub`, also in 2.0.

**Before:**

```typescript
login: { subject: { fromField: 'apiKey', strategy: 'per-account' } },
```

**After:**

```typescript
login: { subject: { fromField: 'apiKey', strategy: 'per-account', ignoreCase: false } },
```

**Automatic fix:** no

## BC-117: 1.15.14: an app with its own sign-in keeps what callers store apart from other apps

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

On a server whose apps sign users in in more than one way (`splitByApp` or a standalone app with an `auth` of its own), a caller of such an app is named with the issuer of the app's sign-in in everything the server keeps per caller. Two people who have the same subject at two providers no longer share it. `user` credentials did this already.

This is about what a caller without a session keeps:

- the `session` credentials of `authProvidersVault`, and `this.secureStore`,
- the results and budgets that CodeCall and the result handles plugin keep per caller,

and about the approvals of the Approval plugin and the `userId` and `caller` limits, with or without a session. The `userId` that the Approval plugin writes into its records and webhook requests is `issuer-principal:<encoded issuer>:<subject>` for these callers.

What such callers stored before is not found after the update: a tool asks for its approval again, and counts start anew.

Nothing changes for a server with one sign-in, for the users of the server's own `auth`, and for apps whose own `auth` names the same transparent provider.

To change: nothing in most servers. A webhook that reads the `userId` of an approval, and code that writes grants into the store, use `approvalUserId(sub, { principalIssuer })` of `@frontmcp/plugin-approval` with the issuer of the app's sign-in.

**Before:**

```typescript
// the user 1042 who signs in at the provider of the app "payroll"
await store.grantApproval({ toolId, userId: '1042', scope: ApprovalScope.USER, grantedBy });
```

**After:**

```typescript
const userId = approvalUserId('1042', { principalIssuer: 'https://payroll-idp.example.com' });
await store.grantApproval({ toolId, userId, scope: ApprovalScope.USER, grantedBy });
```

**Automatic fix:** no

## BC-118: 1.15.14: a provider can send people back to the public address, and sign-in links work with an entry path

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

**The return address of a provider.** In remote mode, and in local mode with `auth.providers`, FrontMCP tells the provider where to send people back to after the sign-in. That address starts with `local.issuer`, else with `http://<FRONTMCP_PUBLIC_HOST or localhost>:<port>`. It does not follow `FRONTMCP_PUBLIC_URL`, and it has the entry path in it (`http: { entryPath: '/mcp' }`), where the server answers 404.

`future: { publicReturnAddress: true }` makes it `<public address>/oauth/provider/<id>/callback`, as in 2.0: `local.issuer` first, then `FRONTMCP_PUBLIC_URL`, then the address with `FRONTMCP_PUBLIC_HOST`, without the entry path. The path of an app with its own sign-in stays in it.

The option is off by default, because the provider must allow the address first. A server warns once at startup for each provider whose address would change, and names both. To change it:

1. Allow the new address at the provider, beside the old one.
2. Set the option on all instances of the server. A sign-in under way may have to be started again.
3. Remove the old address at the provider, and a proxy rule that rewrites `/mcp/oauth/...` to `/oauth/...`.

With `providerConfig.dcrEnabled` the server registers itself again with the new address and gets a new client, so people sign in at the provider again.

**What works now without an option,** on a server with an entry path:

- The links to the page where a user connects an account (`/oauth/connect`), and the form of that page, lead to the page. They led to `/mcp/oauth/connect`, which answers 404. The links of `this.credentials` follow `FRONTMCP_PUBLIC_URL` too.
- With a `local.issuer` that leaves out the entry path, the server answers `/.well-known/oauth-authorization-server` where that issuer leads a client, and `jwks_uri` leads to the keys.

**Before:**

```typescript
// FRONTMCP_PUBLIC_URL=https://desk.example.com, entry path /mcp
// the provider gets http://localhost:3000/mcp/oauth/provider/idp/callback
auth: { mode: 'remote', provider: 'https://login.example.com', clientId: 'desk', providerConfig: { id: 'idp' } },
```

**After:**

```typescript
// the provider gets https://desk.example.com/oauth/provider/idp/callback
auth: { mode: 'remote', provider: 'https://login.example.com', clientId: 'desk', providerConfig: { id: 'idp' } },
future: { publicReturnAddress: true },
```

**Automatic fix:** no

## BC-119: 1.15.14: a sign-in can end 90 days after it started

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In local and remote mode each refresh returns a refresh token that lasts 30 days, however long ago the user signed in. `future: { limitGrantAge: true }` ends the refresh tokens of a sign-in 90 days after it, as 2.0 does. Each token still lasts 30 days, and none lasts longer than its sign-in.

A refresh after the end answers 400 `invalid_grant`, as for an expired refresh token, and an MCP client then starts a sign-in. An app that is added without a sign-in (`incrementalAuth`) stays in the sign-in it adds to, and its link asks for a sign-in once that one has ended.

The option is off by default. A server in remote mode without it warns once at startup, because there the provider may have removed the user in the meantime.

Set the option on all instances of a server. Nobody signs in again because of the update: a refresh token stored before 1.15.14 counts from when it was issued. With the option, access tokens carry `frontmcp_grant_start`, which only the server writes; `authenticate()` cannot set a claim of that name.

**Before:**

```typescript
auth: { mode: 'remote', provider: 'https://login.example.com', clientId: 'desk' },
```

**After:**

```typescript
auth: { mode: 'remote', provider: 'https://login.example.com', clientId: 'desk' },
future: { limitGrantAge: true },
```

**Automatic fix:** no

## BC-120: 1.15.14: a remembered consent holds for one tenant and one host the code returns to

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** medium

In local and remote mode, `consent.rememberConsent` (the default) keeps that a user approved a client, and with `consent.enabled` the tools selected for it. It keeps this per user, tenant (`auth.tenant`), client and the host the authorization code returns to. A user is asked once for each: when the client returns to another host (`https://app.example.com`, then `https://beta.example.com`), and when the user signs in to another tenant.

`localhost`, `127.0.0.1` and `[::1]` on any port are one host, so a native client that picks a new port each time asks once. For any other redirect URI the scheme and the host count, not the path.

A consent remembered before 1.15.14 names no host, so each user is asked once more after the update. Tokens already issued stay valid, and `rememberConsent: false` asks every time, as before.

To change: nothing for a server. Code that reads or deletes a record of a `ConsentStore` passes the host as the third argument of `get()` and `delete()`; `consentDestinationOf(redirectUri)` of `@frontmcp/auth` returns it. A record that your code writes names it as `destination`. A `ConsentStore` of your own that takes only the user and the client goes on working: it tells the hosts apart once it keeps `destination` with the record.

**Before:**

```typescript
const record = await consentStore.get(user, clientId);
```

**After:**

```typescript
const record = await consentStore.get(user, clientId, consentDestinationOf(redirectUri));
```

**Automatic fix:** no

## BC-121: 1.15.14: settings for servers that accept users of several issuers

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** medium

A server accepts users of another issuer than its own with `providerConfig.additionalIssuers` or `providerConfig.verifyIssuer: false`, and in local mode with a provider that names its users (`federatedAuth.subjectFrom: 'provider'`). Two issuers can give two people the same subject, and each issuer can name any tenant. Nothing changes without the two settings below. A server with several issuers says at startup which one it could set.

`future: { qualifiedSubjects: true }` names the issuer in what a rule compares. For a user of another issuer, `user.sub` in `authorities`, the `userSub` of a `relationshipResolver` and what `audience.sub` of an event is compared with are then `issuer-principal:<encoded issuer>:<subject>`. The server's own users keep the subject alone, and `this.auth.user.sub` stays the subject alone for everyone.

`auth.issuerTenants` lists the tenants that each other issuer may name, or is a function `(issuer, tenant) => boolean`. With it, a token of such an issuer that names another tenant gets a 401 (with `tenantRequired: false` it is served without a tenant), and `user.tenantId` in a rule is `undefined` for it when `claimsMapping.tenantId` reads the tenant.

New without a setting: a rule can read `user.subject`, the subject alone, and `user.principalIssuer`, the other issuer (`undefined` for the server's own users). The subscriber of an event has `principalIssuer` too.

To change: where a rule, a relationship or an audience is meant for a user of another issuer, name that user with `qualifiedSubject(subject, { issuer })` from `@frontmcp/auth`, then turn `qualifiedSubjects` on. List the tenants of each additional issuer in `issuerTenants`. In 2.0 both hold without a setting, and an issuer that is not listed names no tenant.

**Before:**

```typescript
auth: {
  mode: 'transparent',
  provider: IDP,
  tenant: 'org_id',
  providerConfig: { additionalIssuers: [PARTNER] },
},
```

**After:**

```typescript
future: { qualifiedSubjects: true },
auth: {
  mode: 'transparent',
  provider: IDP,
  tenant: 'org_id',
  providerConfig: { additionalIssuers: [PARTNER] },
  issuerTenants: { [PARTNER]: ['globex'] },
},
```

**Automatic fix:** no

## BC-122: 1.15.14: `auth.connect.requireSignedInBrowser` opens a connect link only for its user

**Package:** `@frontmcp/sdk`, `@frontmcp/auth` | **Category:** change | **Severity:** medium

A connect link (the page of `this.credentials`, and the page of an `authProvidersVault` provider that declares `connect`) opens in any browser until it is used or ten minutes have passed. Whoever has an unused link can connect a credential for its user. That stays so by default. A server in local or remote mode that has connect pages, or makes such a link for the first time, names the new setting in one warning.

With `auth.connect: { requireSignedInBrowser: true }` a sign-in that ends on this server leaves an HttpOnly cookie in the browser that names who signed in there, for 30 days. A connect link then opens only in a browser where its user signed in. In any other browser the page answers 403 `signed_in_browser_required`, no attempt is counted, and the link stays usable for its user. In `transparent`, `static` and `public` mode people don't sign in on the server, so the setting does not exist there.

To change: set it to `true` when your users sign in to this server in a browser and open the links in the same browser. Users who signed in before you set it sign in once more. Leave it unset, or set `false` to turn the warning off, when callers get their tokens without a browser, such as with client credentials, because they could not open their links. In 2.0 it is `true` by default.

**Before:**

```typescript
auth: { mode: 'local', authenticate },
```

**After:**

```typescript
auth: { mode: 'local', authenticate, connect: { requireSignedInBrowser: true } },
```

**Automatic fix:** no

## BC-123: 1.15.14: `partitionBy: 'ip'` counts one client address once, however it is written

**Package:** `@frontmcp/guard`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

A rate or concurrency limit with `partitionBy: 'ip'`, the limit of refused sign-ins per address, and the sign-in limit of an HTTP route count an IPv4 client together with its IPv4-mapped form (`198.51.100.7` and `::ffff:198.51.100.7`), and an IPv6 client in its long, short and bracketed spelling together. Before, each spelling had a budget of its own.

`metadata.clientIp` and what a `partitionBy` function gets stay as they arrive. The counters of clients whose spelling changes start anew once with the update.

To change: nothing. In a `partitionBy` function of your own that returns `clientIp`, return `clientAddressKey(clientIp)` from `@frontmcp/utils` to count the same way.

**Before:**

```typescript
partitionBy: ({ clientIp }) => clientIp ?? 'unknown',
```

**After:**

```typescript
partitionBy: ({ clientIp }) => (clientIp ? clientAddressKey(clientIp) : 'unknown'),
```

**Automatic fix:** no

## BC-124: 1.15.14: what sign-in, tokens and rules answer in a few cases

**Package:** `@frontmcp/auth`, `@frontmcp/sdk` | **Category:** change | **Severity:** low

- **Own tokens with `foreignTokens: 'anonymous'`:** a token that names this server as its issuer and is no longer valid is answered with 401, so a client refreshes it. Only tokens of other issuers are read as anonymous.
- **Error page:** the page set as `auth.ui.error` is shown in every sign-in flow, and `auth.extras` items reach the page after a sign-in at a provider. Before, some flows showed the built-in page.
- **One answer per sign-in:** when a user answers a sign-in twice (two tabs, or approve and deny together), the first answer counts and the second gets a 400.
- **Rules:** a condition with `contains`, `startsWith`, `endsWith` or `matches` that compares with a `{ fromInput }` or `{ fromClaims }` value denies when that value is an empty text, as it does when the value is absent. A rule whose `matches` pattern is a `{ fromInput }` works as before and is named in one warning at startup; 2.0 refuses it.
- **Unverified email:** an access token whose email comes from a provider that answers `email_verified: false` carries `email_verified: false`, and `/oauth/userinfo` repeats it. Nothing is added when the provider says `true` or nothing.
- **Provider keys:** an RSA key of a provider below 1024 bits verifies no token. After a fetch that finds no keys, the next one is made 5 seconds later.
- **Logs:** a server that starts in production without `auth` logs one warning. A credential that cannot be loaded is logged with the name, code, status and shortened message of its error, not the whole error.

To change: write the pattern of `matches` in the rule, or compare the argument with `eq` or `in`. Set `auth: { mode: 'public' }` when a server is open on purpose. Ask the operator of a provider with an RSA key below 1024 bits for a key of 2048 bits.

**Before:**

```typescript
{ path: 'claims.org', op: 'matches', value: { fromInput: 'org' } }
```

**After:**

```typescript
{ path: 'claims.org', op: 'eq', value: { fromInput: 'org' } }
```

**Automatic fix:** no

## BC-125: 1.15.14: a Node server can limit open connections and arriving bodies

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Two new options, both without a limit by default:

- **`http.maxConnections`**: the connections the listener holds at once. It closes one more without an answer. An open SSE or Streamable HTTP stream holds its connection.
- **`http.maxPendingBodies`**: the JSON and form requests whose body may still be arriving at the same time. One more answers the request that has waited longest with `503` and `Retry-After`, and closes its connection. While an earlier answer on that connection is still open, it closes without the `503`.

A production server that other machines can reach, and that sets neither, logs one warning at startup (`OPEN_REQUESTS_UNLIMITED`).

A shared local server (`runShared()`) applies both, and now `headersTimeout`, `requestTimeout` and `landingPage` of `http` too.

To change: set both options above what your clients need, or keep such limits at your proxy.

**Before:**

```typescript
http: { port: 3000 },
```

**After:**

```typescript
http: {
  port: 3000,
  maxConnections: 2_000,
  maxPendingBodies: 200,
},
```

**Automatic fix:** no

## BC-126: 1.15.14: a request listener can check the names it answers to

**Package:** `@frontmcp/sdk`, `@frontmcp/nestjs` | **Category:** change | **Severity:** low

`http.security.dnsRebindingProtection.embedded: true` checks `Host` and `Origin` where your own HTTP server hands requests to FrontMCP: `createRequestListener()`, `createHandler()` and `FrontMcpModule` of `@frontmcp/nestjs`. While that server listens on a loopback address, it answers `localhost`, `127.0.0.1` and `[::1]` at any port and the host of `FRONTMCP_PUBLIC_URL`. A request with another name in `Host` or `X-Forwarded-Host`, or another `Origin`, gets `403`.

The default is as before: such a server answers any name, unless `allowedHosts` or `FRONTMCP_ALLOWED_HOSTS` is set. It logs one warning, which names the option, with the first request on a loopback address. A server on another address and a serverless platform are not checked and log nothing. 2.0 checks by default (BC2-256).

To change: set `embedded: true`. Where a reverse proxy on the same machine passes the public name on, set `FRONTMCP_PUBLIC_URL` or `allowedHosts` as well.

**Before:**

```typescript
const listener = await FrontMcpInstance.createRequestListener(config);
http.createServer(listener).listen(3000, '127.0.0.1');
```

**After:**

```typescript
const listener = await FrontMcpInstance.createRequestListener({
  ...config,
  http: { security: { dnsRebindingProtection: { embedded: true } } },
});
http.createServer(listener).listen(3000, '127.0.0.1');
```

**Automatic fix:** no

## BC-127: 1.15.14: a Worker can sign the caller in before it opens a session's object

**Package:** `@frontmcp/edge`, `frontmcp` | **Category:** change | **Severity:** low

For a Worker that keeps sessions in a Durable Object (`createEdgeMcp({ sessions })`, or `deployments[].sessions` in `frontmcp.config`):

- **`sessions.admitFirst: true`** opens the object of a session only for an `initialize` whose caller is signed in, and gives the session an id the server issued. A request with another session id gets `404`, one without an id `400`. The default is as before: a request opens the object of the id it names. A Worker without the option logs one warning at startup. 2.0 always works this way (BC2-258).
- **What an object stores is deleted** once its session went unused for `transport.sessions.idleTimeoutMs`, 30 minutes by default. With `false` or `0` it is kept.

To change: set `admitFirst: true`. Clients whose session was open before then initialize again once.

**Before:**

```typescript
const mcp = createEdgeMcp({ ...config, sessions: {} });
```

**After:**

```typescript
const mcp = createEdgeMcp({ ...config, sessions: { admitFirst: true } });
```

**Automatic fix:** no

## BC-128: 1.15.14: an elicitation ends with the error its client answers

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Over HTTP (Streamable HTTP and SSE) a client may answer an elicitation with a JSON-RPC error, as when it can show no form. `this.elicit()` now throws at once: a `McpError` of `@frontmcp/protocol` with the code and message of the client. Before, Streamable HTTP refused that answer with `400`, and the tool waited until the time of the question was over, 5 minutes by default, for an `ElicitationTimeoutError`.

The answers to the server's other questions arrive over Streamable HTTP too: `NotificationService.listRoots()` returns the roots of the client, where it returned an empty list after 30 seconds.

To change: code that catches `ElicitationTimeoutError` to go on without an answer catches `McpError` too.

**Before:**

```typescript
try {
  return await this.elicit('Go on?', schema);
} catch (error) {
  if (error instanceof ElicitationTimeoutError) return goOnWithoutAnswer();
  throw error;
}
```

**After:**

```typescript
import { McpError } from '@frontmcp/protocol';

try {
  return await this.elicit('Go on?', schema);
} catch (error) {
  if (error instanceof ElicitationTimeoutError || error instanceof McpError) return goOnWithoutAnswer();
  throw error;
}
```

**Automatic fix:** no

## BC-129: 1.15.14: requests that contradict themselves are refused, and a caller is counted per tenant

**Package:** `@frontmcp/sdk`, `@frontmcp/guard` | **Category:** change | **Severity:** low

What a server answers differently, over HTTP:

- **`DELETE` of a session** while the Redis or Upstash session store was not reached since the start: `503` with `Retry-After` and `SESSION_END_UNCONFIRMED`, where it was `204`. The session is ended in memory; a `DELETE` sent again once the store is reached answers `204`.
- **A web-standard route on a Node host** whose request URL has another path than the one it was matched on (dot segments, backslashes): `400`.
- **MCP 2026-07-28:** `400` for `tasks/get`, `tasks/update` and `tasks/cancel` with an `Mcp-Name` header that is not the task id (none is needed), and for a number in an `Mcp-Param-*` header that is not spelled in decimal, such as `0x10`. A `task` field in the params of a request is ignored: the server decides what runs as a task.
- **MCP 2026-07-28:** `429` with `QUOTA_EXCEEDED` for a `subscriptions/listen` of a signed-in user who holds 500 such streams open. Callers who are not signed in count by address, and one address holds as many as `transport.sessions.maxSessions`, 10,000 by default: behind a reverse proxy, set `FRONTMCP_TRUST_PROXY` so that the server sees the clients' addresses.

With `auth.tenant`, the same user in two tenants counts as two callers for `partitionBy: 'session'` without a session, for `partitionBy: 'ip'` where the host knows no address, and for detached job runs. Such counters start anew once. A `requestState` that a client of MCP 2026-07-28 got before the upgrade is refused once, and the tool asks again.

To change: nothing for clients that follow the protocol. A `partitionBy` function that reads `ctx.sessionId` of requests without a session uses `ctx.userId` and `ctx.tenant`.

**Before:**

```text
DELETE /  (session store not reached since the start)  ->  204
```

**After:**

```text
DELETE /  (session store not reached since the start)  ->  503, Retry-After, SESSION_END_UNCONFIRMED
```

**Automatic fix:** no

## BC-130: 1.15.14: hooks of a provider that never run are named in a warning, and can be turned on

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

Some hooks a class declares never run in 1.x. The server now names them in warnings, those of the third group on the console (`stderr`) and not in `logging.transports`:

- the hooks of a `ProviderScope.CONTEXT` provider with `useFactory` or `useValue`, and of the own `providers` of an `@Agent`;
- the hooks of a provider whose value, factory or static `with()` gives nothing, or an instance of a class without those hooks;
- the hooks on an `@App`, `@FrontMcp`, `@Skill`, `@Adapter`, `@Channel`, `@Workflow`, `@Event`, `@HttpRoute`, `@LogTransport` or `@AuthProvider` class.

Most warnings come at startup. For an instance that is built for each request, the warning comes with the first call that builds it. Nothing else changes by default.

`future: { strictProviderHooks: true }` turns on the 2.0 behaviour for the first two (BC2-338). The hooks of a provider are then those of the class it names, in `useClass` or else in `provide`, and they run however the provider is registered. A provider that gives no instance with those hooks stops the server at startup, or fails the call when its scope is `CONTEXT`.

To change: set the option when a hook of a provider is a check that has to run. Move a hook from a class of the third group to a provider or a plugin.

**Before:**

```typescript
// the hook of OwnerCheck does not run
providers: [
  { name: 'owner-check', provide: OwnerCheck, scope: ProviderScope.CONTEXT, inject: () => [], useFactory: () => new OwnerCheck() },
],
```

**After:**

```typescript
providers: [
  { name: 'owner-check', provide: OwnerCheck, scope: ProviderScope.CONTEXT, inject: () => [], useFactory: () => new OwnerCheck() },
],
future: { strictProviderHooks: true }, // in @FrontMcp: the hook runs
```

**Automatic fix:** no

## BC-131: 1.15.14: the status of a task goes to the client that started it

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

`notifications/tasks/status` goes to the connection a task was started on, over HTTP and in process, also when another connection of the same caller cancels the task. Once that connection is closed, nobody gets it. A session that gets a new connection, because the server released it while it was idle or because another instance took it over, is not told about tasks started before. `tasks/get` and `tasks/result` answer as before. A task that was cancelled just before its start does not run its tool.

What a widget's `ui/callServerTool` call sends with `this.notify()` goes to the client of that widget.

`NotificationService.listRoots()`, `supportsRoots()` and `getCachedRoots()` take the `authInfo` of the request that asks, and then answer for the client of that request. Without it they answer for the client that has the session, as before. Roots that a client sent before it said that they changed are not kept.

`this.listRoots()` and MCP 2026-07-28, which has no such notification, are unchanged. 2.0 has the same rule (BC2-336).

To change: a client that waits for a task reads `tasks/get` too, as the specification asks, because the notification is optional. A tool that calls `listRoots()` of the service passes `this.authInfo`.

**Before:**

```typescript
const roots = await this.scope.notifications.listRoots(sessionId);
```

**After:**

```typescript
// the client of this call, also where several clients share a session id
const roots = await this.scope.notifications.listRoots(sessionId, { authInfo: this.authInfo });
```

**Automatic fix:** no

## BC-132: 1.15.14: an answered question of a client without elicitation: what the tool's error says, and forms without fields

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

When a client without elicitation answers a question with `sendElicitationResult` and the tool then fails, the text after `Error re-invoking <tool>:` is what a call of the tool itself answers. In production an internal error is `Internal FrontMCP error. Please contact support with error ID: <id>`, and the log has the message under that id. A public error (`PublicMcpError`, `this.fail()` with one) keeps its message, and outside production every message is shown as before.

A form with no fields (`z.object({})`) can be accepted with no `content`, and `result.content` is then `{}`. Before, such an answer failed with `INVALID_INPUT`.

To change: throw a `PublicMcpError` for a failure that the user should read about.

**Before:**

```typescript
throw new Error('The archive is closed'); // the client read this text, also in production
```

**After:**

```typescript
throw new PublicMcpError('The archive is closed', 'ARCHIVE_CLOSED', 409);
```

**Automatic fix:** no

## BC-133: 1.15.14: `tasks.runner: 'cli'`: a warning names tasks that no limit counts, and an option counts them

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

With `tasks.runner: 'cli'` each task runs in a worker process, and the rate and concurrency limits of the server do not count it: neither the tool's `rateLimit` and `concurrency` nor those of `throttle`. The server now names the tools this is true for in a warning at startup.

`future: { strictTaskLimits: true }` turns on the 2.0 behaviour (BC2-247). The server takes the place of each run in its limits before it starts the worker, and the concurrency slot is free again when the worker ended. A run that a limit refuses ends its task as `failed` with the error of a call (`RATE_LIMIT_EXCEEDED`, `CONCURRENCY_LIMIT` or `QUEUE_TIMEOUT`). A tool that the task's tool calls within the worker is not counted.

To change: set the option. Set `concurrency.queueTimeoutMs` where tasks should wait for a slot, and raise the limits that your tasks need.

**Before:**

```typescript
tasks: { runner: 'cli', sqlite: { path: 'tasks.db' } },
```

**After:**

```typescript
tasks: { runner: 'cli', sqlite: { path: 'tasks.db' } },
future: { strictTaskLimits: true }, // tasks count in the limits
```

**Automatic fix:** no

## BC-134: 1.15.14: a task that ended keeps its state

**Package:** `@frontmcp/sdk`, `@frontmcp/storage-sqlite` | **Category:** change | **Severity:** low

A task that is `completed`, `failed` or `cancelled` does not change any more, also when a cancel and the end of its tool come at the same moment, on one instance or on several, with Redis, SQLite or memory: the first of them stays. `tasks/cancel` of a task that ended meanwhile answers that it ended already. A task that waits for input is resumed once when two `tasks/update` requests come together, and it is not marked as failed because the worker process that asked has ended.

`update()` of a task store writes only over the record it read. It returns `null` for a task that ended, and takes a condition as its fourth argument (`{ ifStatus: ['working'] }`).

To change: nothing on a server. Code that calls `update()` of a task store on a task that ended gets `null`.

**Before:**

```typescript
await store.update(taskId, sessionId, { status: 'completed' }); // also replaced 'cancelled'
```

**After:**

```typescript
const updated = await store.update(taskId, sessionId, { status: 'completed' }); // null: it was cancelled
```

**Automatic fix:** no

## BC-135: 1.15.14: apps with an endpoint of their own: each one's schedules run, and an option keeps their stored events apart

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

This concerns servers with `splitByApp` or standalone apps, where an app has an endpoint of its own.

**Schedules.** Two apps with a `trigger: 'schedule'` workflow of the same name each run it. Before, they shared one lease, and only one of them ran. The lease of such an app has a new name (`:app:<app id>` at the end) and goes on from the last run under the old one. A scheduled time whose run was still owed there gets one run, not two. While the old lease cannot be read, the schedule waits, logs one error and tries again every 20 seconds. While instances of the old and the new version run side by side, a scheduled time can start one run in each.

**Stored events.** The event subscriptions, deliveries and cursors of all apps are under the one key prefix of `events.store`. With a store in Redis or SQLite the server names each such app in a warning at startup. `future: { eventKeysByApp: true }` turns on the 2.0 behaviour (BC2-259): each app keeps them under `<keyPrefix>app:<hash of its id>:`. Subscriptions stored before that are not found after it, and their clients subscribe again.

A server with one endpoint is not affected.

To change: set the option on a server whose apps have endpoints of their own and store events, at a time when clients can subscribe again.

**Before:**

```typescript
@FrontMcp({ apps: [Desk, Partners], splitByApp: true, events: { store: { redis } } })
```

**After:**

```typescript
@FrontMcp({
  apps: [Desk, Partners],
  splitByApp: true,
  events: { store: { redis } },
  future: { eventKeysByApp: true }, // each app has its own keys
})
```

**Automatic fix:** no

## BC-136: 1.15.14: a webhook subscription is suspended only once its callback failed for 15 minutes, and a stop leaves deliveries that have not begun

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

**Suspension.** Before, the twentieth failed attempt in a row suspended a webhook subscription. With many events waiting, an outage of a second or two was enough, and later events skipped the subscription until its client called `events/subscribe` again. Now the first of those failures must also be at least 15 minutes ago, or one minute while more than 250 deliveries of the same owner wait for a slot in the process. On a serverless runtime 20 failures are enough, as before. A callback that stays away therefore gets attempts for longer, and `active: false` and `frontmcp_events_suspended_total` come later.

**Stop of the server.** With `events.store.sqlite` or `events.store.redis`, a server that stops waits only for the deliveries under way. Those still waiting for a slot stay in the store for the next process. With the store in memory they are still made first.

**Replay.** An item that `check()` returns again, with the same `eventId`, is sent with the same `webhook-id`, so a receiver that deduplicates drops the repeat.

To change: nothing. An alert that expects a suspension within seconds of an outage should watch failed deliveries instead.

**Before:**

```typescript
// 20 failed attempts within two seconds
subscription.active === false;
```

**After:**

```typescript
// 20 failed attempts within two seconds: still active
subscription.active === true;
// 20 failed attempts over 15 minutes
subscription.active === false;
```

**Automatic fix:** no

## BC-137: 1.15.14: options that keep channel messages and runtime workflows to one tenant

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

Nothing changes for a server that sets neither option. Each has a startup warning that names it where it matters.

**Channels.** `audience` on `@Channel`, on the notification that `onEvent()` returns, or on `channelNotifications.send(name, content, meta, { audience })` names who a message is for: `sub`, `tenantId` or `roles`, or `'everyone'`. Other sessions, `subscriptions/listen` streams and replays do not get it, and an anonymous caller is never named. Without one a message goes to every subscribed session. On a server with `auth.tenant` the startup warning names the channels without an audience; 2.0 does not send their messages (BC2-221).

**Workflows registered at runtime** (`jobs.allowDynamicRegistration`). `future: { privateRuntimeEntries: true }` lists such a workflow to the caller who registered it only, and only they run it, or a caller its `execute` rules admit. Without the option every caller is listed it and runs it. 2.0 does so by default (BC2-253).

To change: give each channel of a server with tenants an `audience`, and set the option on a server where callers of several tenants register workflows.

**Before:**

```typescript
@FrontMcp({ jobs: { enabled: true, allowDynamicRegistration: true } })

return { content: `Invoice ${id} paid` }; // every subscribed session
```

**After:**

```typescript
@FrontMcp({
  jobs: { enabled: true, allowDynamicRegistration: true },
  future: { privateRuntimeEntries: true },
})

return { content: `Invoice ${id} paid`, audience: { tenantId: invoice.tenantId } };
```

**Automatic fix:** no

## BC-138: 1.15.14: jobs and workflows: refused scripts, a limit on runtime workflows, retries and error codes

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

- `register_job` answers `SCRIPT_JOB_NOT_SUPPORTED` and registers nothing. It answered success before, but `execute_job` could never run the script. Declare the job with `@Job`.
- One caller keeps at most 1000 workflows registered with `register_workflow`, and gets `WORKFLOW_REGISTRATION_LIMIT` past that. Anonymous callers share one count, where the oldest makes room once it is an hour old. `jobs.maxRuntimeWorkflowsPerCaller` sets another number.
- The job and workflow tools answer `JOBS_DISABLED`, `WORKFLOW_ALREADY_EXISTS`, `JOB_RUN_NOT_FOUND` and `INVALID_INPUT` where they answered a masked server error. Codes they already had are the same.
- A failed attempt is retried, within `retry.maxAttempts`, after `LAZY_APP_LOAD_FAILED` that can pass and after `SKILL_BUNDLE_NOT_LOADED`.
- A job that completed is not run again when a hook around `finalize` fails after `next()`. The caller gets the hook's error, and the run stays `completed`.
- The owner of a run is the same caller whether their issuer ends in a slash or not.
- A key of `jobs.store` that is not read (such as `host`) is named in a startup warning. 2.0 does not start with it (BC2-357).

To change: put connection fields of `jobs.store` into `redis`, and raise the limit if one caller registers more than 1000 workflows.

**Before:**

```typescript
jobs: { enabled: true, store: { host: 'cache.internal' } } // runs stayed in memory, without a word
```

**After:**

```typescript
jobs: { enabled: true, store: { redis: { host: 'cache.internal', port: 6379 } } }
```

**Automatic fix:** no

## BC-139: 1.15.14: channels and lazy apps: reply errors in production, events of a call in a browser build, and lazy apps on Vercel, Lambda and Cloudflare

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

- **Reply errors.** When `onReply()` throws, `channel-reply` answers in production with the message of a `PublicMcpError` only, and with an error id for any other error. The server's log has the text. In development nothing changes.
- **Events of a call.** In a browser build without `AsyncContext`, a channel handles an app event, or the end of a job or an agent, after the call that raised it. Before, it was handled inside that call, which waited for the channel.
- **Lazy apps in serverless builds.** `frontmcp build` for `vercel`, `lambda` and `cloudflare` puts the manifest of a server with lazy apps into the bundle. Before, such a server did not start in production, because it looked for the manifest next to the script that the platform starts.
- **Plugins installed once per server** (`oncePerServer`). A lazy app that lists one can load again after a load that failed.
- **Kept channels.** A client that comes back to its session has the channels it followed, also when several others had the session in between and chose none.

To change: throw a `PublicMcpError` from `onReply()` when the client is to read why a reply did not go out.

**Before:**

```typescript
async onReply(text: string) {
  throw new Error('This chat is muted until noon'); // read by the client in production
}
```

**After:**

```typescript
async onReply(text: string) {
  throw new PublicMcpError('This chat is muted until noon', 'CHAT_MUTED', 409);
}
```

**Automatic fix:** no

## BC-140: 1.15.14: the cache keys arguments by value

**Package:** `@frontmcp/plugin-cache` | **Category:** change | **Severity:** low

The key of a cached call holds the arguments as the tool's input schema returned them, each by its value: plain JSON, bigints, numbers that are not finite, `Date`, `URL`, `Map`, `Set` and typed arrays. Two calls with different dates have an entry each, and a call with a bigint is cached. A call with anything else in its arguments, such as an instance of your own class, runs uncached, and the plugin warns once per tool: `CachePlugin does not cache a call of "<tool>"`. `keyBy` results and `keyByCredential()` are read in the same way.

The keys of plain JSON arguments did not change. Calls whose arguments hold one of the other values, or an object key that starts with `$`, miss the cache once after the update.

**Servers that share a cache with `invalidation`:** update all of them at once. A server of an earlier version does not drop the entries this version keeps for such arguments, nor the other way round. If a cached tool takes objects whose keys its caller chooses, start with an empty cache or a new `keyPrefix`.

To change: nothing for plain JSON arguments. For the warning, have the schema return a plain object and build the instance in `execute()`. 2.0 has the same rule (BC2-248).

**Before:**

```typescript
// each call with a class instance in its arguments shared one entry per tool
const inputSchema = { price: z.string().transform((text) => new Money(text)) };
```

**After:**

```typescript
// a plain object is cached; the tool builds the instance
const inputSchema = { price: z.string().transform((text) => ({ amount: text, currency: 'EUR' })) };
```

**Automatic fix:** no

## BC-141: 1.15.14: a cached tool runs while the cache's store does not answer

**Package:** `@frontmcp/plugin-cache` | **Category:** change | **Severity:** low

A store that fails costs a call its cache, never its answer. When a lookup fails, the tool runs and its result is not stored. When the store does not take a result, the call keeps it. An outage gives one warning for each thing the store no longer does (lookups, writes, locks, invalidations), once a minute at most.

In an outage identical calls each run the tool. The cache is no guard against a repeated effect: for a tool that sends or charges something, use an idempotency key.

An invalidation the store did not take is tried again by one later lookup at a time, with a pause of 5 seconds after a try that failed. Until the store takes it, that instance does not serve the entries it names. `this.cache.invalidate()` still rejects when the store does not take it.

A call waits until the store's client gives up. `commandTimeout` (milliseconds, off unless set) limits that for a Redis host or cluster: in `config` with `type: 'redis'`, beside `type` with `type: 'global-store'`. 2.0 waits 2 seconds by default (BC2-342).

To change: nothing. Set `commandTimeout` where calls should not wait for a Redis that hangs.

**Before:**

```typescript
// a call failed when Redis did not answer, also after the tool had run
CachePlugin.init({ type: 'redis', config: { host, port } });
```

**After:**

```typescript
// the tool runs uncached; a command waits 2 seconds at most
CachePlugin.init({ type: 'redis', config: { host, port, commandTimeout: 2000 } });
```

**Automatic fix:** no

## BC-142: 1.15.14: a tool for the app page only is not offered to a model

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

A tool whose `_meta.ui.visibility` leaves out `'model'` (`visibility: ['app']`) is one the MCP Apps page calls. Since 1.12.3 only a client that renders pages finds it. Three more places leave it out now:

- **CodeCall:** `codecall:search` does not find it, `codecall:describe` lists it under `notFound`, and a script or `codecall:invoke` cannot call it.
- **Formats for a model:** `connectOpenAI()`, `connectClaude()`, `connectLangChain()`, `connectVercelAI()` and `formatToolsForPlatform()` leave it out; the `raw` format keeps it. A client in process that renders pages declares the MCP Apps extension in its `capabilities`, also one named after OpenAI.
- **Agents with `execution.inheritParentTools: true`** do not inherit it. An agent that has it in its own `tools` keeps it.

The page's own calls and `this.callTool()` did not change.

**Scripts that call such a tool:** `codecall: { enabledInCodeCall: true }` on the tool keeps it in CodeCall, and the server names it in a warning at startup. In 2.0 that setting does not keep it (BC2-225).

To change: a tool that scripts or the model use names both, `_meta: { ui: { visibility: ['model', 'app'] } }`. A tool for the page alone needs no change.

**Before:**

```typescript
// a script of codecall:execute calls the tool
@Tool({ name: 'confirm_order', inputSchema: {}, _meta: { ui: { visibility: ['app'] } } })
class ConfirmOrderTool extends ToolContext {}
```

**After:**

```typescript
// for the page and for the model
@Tool({ name: 'confirm_order', inputSchema: {}, _meta: { ui: { visibility: ['model', 'app'] } } })
class ConfirmOrderTool extends ToolContext {}
```

**Automatic fix:** no

## BC-143: 1.15.14: an agent's tools get parsed arguments without the tool flow, and its invoke tool runs that agent

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

**Agents with `execution.useToolFlow: false`:** their own tools get the arguments the tool's `inputSchema` gives, as through the tool flow: defaults filled in and transforms applied. The tool's `authorities` decide on that same value. Arguments the schema refuses do not run the tool: the model reads `Invalid tool input` with the fields, and can call again.

Arguments the `inputSchema` does not declare still reach such a tool, and the server warns once per tool. `execution.stripUndeclaredInput: true` leaves them out, as 2.0 does (BC2-250). In nested objects the schema leaves them out in either case.

**Two apps with an agent of the same id:** `<app>:invoke_<id>` runs the agent of its own app, with that agent's hooks and the peers it sees (`swarm`). It ran the agent registered last.

**The functions of an input schema run once per call,** also for a tool with `authorities` and for an agent, so an agent's schema may transform an argument into another type. They run again only when a hook changed the arguments in between.

**Code that runs the `agents:call-agent` flow itself:** its input takes the agent to run as `agent`, and `gatedBy: 'tools:call-tool'` leaves the checks to the tool flow for that agent only.

**Tool names a provider refuses:** OpenAI and Anthropic take only letters, digits, `_` and `-` in a tool's name, 64 characters at most. The model now reads `codecall_search` for `codecall:search`, also at an OpenAI-compatible endpoint that took the longer form, and a call comes back under the MCP name. Write the names in an agent's `systemInstructions` the same way.

To change: declare in the `inputSchema` every argument the tool reads. For the warning, set `stripUndeclaredInput: true` afterwards.

**Before:**

```typescript
// the tool got { city: ' Lisbon ' }
@Tool({ name: 'forecast', inputSchema: { city: z.string().trim(), days: z.number().default(3) } })
class ForecastTool extends ToolContext {}
@Agent({ name: 'weather', tools: [ForecastTool], execution: { useToolFlow: false }, llm })
class WeatherAgent extends AgentContext {}
```

**After:**

```typescript
// the tool gets { city: 'Lisbon', days: 3 }, and nothing its inputSchema does not declare
@Agent({ name: 'weather', tools: [ForecastTool], execution: { useToolFlow: false, stripUndeclaredInput: true }, llm })
class WeatherAgent extends AgentContext {}
```

**Automatic fix:** no

## BC-144: 1.15.14: `tools.global.write` decides who writes global memory through the memory tools

**Package:** `@frontmcp/plugin-remember` | **Category:** change | **Severity:** low

`global` memory is shared by every caller: what one stores with `remember_this`, every other caller's `recall` reads. `tools.global.write` decides who may store and forget it through the tools: `'none'`, `'authenticated'` (signed-in callers) or `'any'` (every caller, anonymous ones included).

Without the option every caller may, as before, and a server with `tools.enabled: true` warns at startup. From 2.0 the default is `'none'` (BC2-154). `tools.allowedScopes` without `'global'` leaves the scope out of all four tools, and needs no option. Reading global memory through the tools, and `this.remember` in your own code, did not change.

The plugin also works without `REMEMBER_SECRET` in a browser, a Web Worker and an edge runtime: it uses a random secret in memory and warns once.

To change: set `tools.global.write`. `'any'` keeps what a server does today, without the warning.

**Before:**

```typescript
// every caller stores and forgets global memory; the server warns at startup
RememberPlugin.init({ type: 'memory', tools: { enabled: true } });
```

**After:**

```typescript
// only signed-in callers do
RememberPlugin.init({ type: 'memory', tools: { enabled: true, global: { write: 'authenticated' } } });
```

**Automatic fix:** no

## BC-145: 1.15.14: an approval request names the call's arguments, and an `alwaysPrompt` approval is for that call

**Package:** `@frontmcp/plugin-approval` | **Category:** change | **Severity:** low

**New fields:** a request to `webhook.url` and a poll of `recheck.url` carry `arguments`, the call's arguments as the client sent them, and `argumentsDigest`, the SHA-256 of their JSON with sorted keys. Arguments over 16 KiB are left out, and `argumentsOmitted` is `true`. `webhook.includeArguments: false` and `recheck.includeArguments: false` send the digest alone.

**Tools with `alwaysPrompt: true`:** an approval by webhook lets one call through, with the arguments the request named. A call with other arguments sends a request of its own, and polls `recheck.url` with a `requestId` of its own. An approval your server grants itself (`this.approval`), or one kept by an earlier version, names no arguments and lets any one call through, as before. `this.approval.isApproved()` does not report an approval that is for one call's arguments. A denial refuses every call of the tool in the session while it lasts, as before.

**A limit on pending requests:** `webhook.maxPendingRequests` is `{ perUser: 50, withoutUser: 500 }` by default: requests that wait for a decision of one signed-in user, and of all callers without a user together. Past it a call is refused as pending without a request, and the server warns once a minute at most. A decision frees the place; without one, it is free after twice `challengeTtl` at most. A storage that cannot count, such as Cloudflare KV, sets no limit.

**A store of your own:** `getApprovals()` gets the digest as a fifth argument, and a grant may have `argumentsDigest`. A store that ignores both works as before.

To change: nothing. Let the approval system show `arguments` to the people who decide. If its schema refuses unknown fields, allow the new ones.

**Before:**

```typescript
// the request named the tool alone; the next call of the tool used the approval, whatever its arguments
@Tool({ name: 'send_money', approval: { required: true, alwaysPrompt: true } })
class SendMoneyTool extends ToolContext {}
```

**After:**

```typescript
// the request carries `arguments`; leave them out where the approval system must not see them
ApprovalPlugin.init({ mode: 'webhook', webhook: { url, secret, includeArguments: false } });
```

**Automatic fix:** no

## BC-146: A tool's exact name is found before a name that differs in - and \_

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Nothing to change, unless a server has two tools whose names differ only in `-` and `_`: check which of them your clients call. `tools/call`, `this.callTool()` and CodeCall find a tool the same way.

**Before:**

```typescript
// With close_order and close-order on one server, a call of either name reached
// whichever was registered first.
await client.callTool('close-order', {});
```

**After:**

```typescript
// The tool of the exact name is called. The other spelling is used only when no tool has the name.
await client.callTool('close-order', {});
```

**Automatic fix:** no

## BC-147: CodeCall budgets count anonymous callers without a session by their address

**Package:** `@frontmcp/plugin-codecall` | **Category:** change | **Severity:** low

If the shared count was meant to limit all anonymous calls together, set a `throttle.global` rate limit on the server. Behind a proxy, turn on proxy trust (`FRONTMCP_TRUST_PROXY`), else every caller has the address of the proxy and shares one count, as before. The server now also warns at startup when `budgets.storage.memory.maxEntries` is set, since a full store drops its oldest counts: leave the option out.

**Before:**

```typescript
// Every anonymous caller without a session shared one count.
CodeCallPlugin.init({ budgets: { limits: [{ name: 'calls', counts: 'toolCalls', limit: 100, windowSeconds: 3600 }] } });
```

**After:**

```typescript
// Each client address has a count of its own; calls whose address is unknown still share one.
CodeCallPlugin.init({ budgets: { limits: [{ name: 'calls', counts: 'toolCalls', limit: 100, windowSeconds: 3600 }] } });
```

**Automatic fix:** no

## BC-148: In production an agent's model reads an error id for an internal error of a tool

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

If an agent's model acts on the message of a failed tool, throw a `PublicMcpError` (or pass one to `this.fail()`) with text meant for it. Outside production the model still reads the text of any error. The full error stays in the server log.

**Before:**

```typescript
// The model read the text of any error a tool threw.
throw new Error('No table in this page');
```

**After:**

```typescript
// In production it reads what a client that calls the tool is told: an error id for an Error,
// the message of a public error.
throw new PublicMcpError('No table in this page');
```

**Automatic fix:** no

## BC-149: The dashboard page takes its token out of the address bar, and its cookie ends after 12 hours

**Package:** `@frontmcp/plugin-dashboard` | **Category:** change | **Severity:** low

Bookmark the link with the token yourself if you open the dashboard from it, and open that link again when the page answers `401`. The page also loads exact versions of React, React DOM and React Flow from `esm.sh`; set `cdn` to load others. Its answer is sent with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.

**Before:**

```typescript
// https://example.com/dashboard?token=... stayed in the address bar and the history,
// and the cookie the page set was accepted for as long as the token was.
DashboardPlugin.init({ auth: { enabled: true, token: process.env.DASHBOARD_TOKEN } });
```

**After:**

```typescript
// The address becomes https://example.com/dashboard once the page loads,
// and the cookie is accepted for 12 hours after the page was loaded.
DashboardPlugin.init({ auth: { enabled: true, token: process.env.DASHBOARD_TOKEN } });
```

**Automatic fix:** no

## BC-150: 1.15.14: the check of a remote tool's answer ends at a limit

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

The answers of a remote app's tools, and those a client of `connect()` gets, are checked with the output schema of their tool. That check now takes about a second at most. An answer above that is passed on without the check, and a warning says so once: `has a tool whose answers are not checked with its output schema: checking them takes more reads than the limit of a check`. Ordinary answers stay far below it, a table of 100,000 rows with 20 columns too.

An output schema that cannot be compiled no longer empties the list of tools of its app. Its answers are passed on without the check, and a warning gives the reason. On a Cloudflare Worker, which cannot compile any of them, that holds for each output schema of a remote app.

Where an answer has more than 100 problems, the error names the first 100.

To change: nothing. Where the warning names a tool that you own, simplify its output schema: fewer unions that hold themselves, no `uniqueItems` for long lists of objects.

**Before:**

```typescript
// "totals" has an output schema that cannot be compiled:
// no tool of the remote app is listed
await client.listTools();
```

**After:**

```typescript
// all tools of the remote app are listed, and a warning names the schema
await client.listTools();
```

**Automatic fix:** no

## BC-151: 1.15.14: a remote app's circuit breaker counts the failures of the remote

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Every tool call of a remote app (`App.remote()`) that failed counted for the app's circuit breaker, for its health (`/readyz`) and for the reconnect after three failures. Now the calls count that the remote itself fails: an HTTP 5xx answer, or no answer (a timeout, a lost connection) while the gateway's own check of the remote, a `tools/list`, fails too. A call that the remote refuses with another HTTP status or a JSON-RPC error counts no more.

A lost connection is opened again after `autoReconnectDelayMs`, then after a pause that doubles for `maxAutoReconnectAttempts` attempts and stays the same from there on. The pause did not grow before.

A remote's answer whose `resultType` is not `complete`, a question or a task, fails the call with `REMOTE_UNFINISHED_RESULT`. It was passed on as if it were the result.

To change: nothing.

**Before:**

```typescript
// five calls of one client with wrong arguments:
// { "isError": true, "_meta": { "code": "REMOTE_CIRCUIT_OPEN" } } for everybody
```

**After:**

```typescript
// the next call reaches the remote; 5 calls in a row that end with HTTP 503 open the circuit
```

**Automatic fix:** no

## BC-152: 1.15.14: the server's own resources serve a URI before a remote app's

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A resource URI that two apps name was served by the app that `apps` lists first, and a resource's exact URI before any template. Now the resources and templates of the server's own apps (local and npm apps) serve a URI before those of an `App.remote()` app or a `Resource.remote()` entry, in any order. The remote resource is then not in `resources/list`, and a warning names both.

Unchanged: the URIs that only a remote app names, those of `skill://` and `ui://`, and the order between two local or two remote apps.

To change: to serve the remote app's resource, remove or rename the resource or template of the server that matches its URI.

**Before:**

```typescript
// 'docs://policy' of both was the partner's, listed first
apps: [App.remote('https://partner.example.com/mcp', { name: 'partner' }), DocsApp];
```

**After:**

```typescript
// 'docs://policy' of both is that of DocsApp, in any order
apps: [App.remote('https://partner.example.com/mcp', { name: 'partner' }), DocsApp];
```

**Automatic fix:** no

## BC-153: 1.15.14: what the plain-object entries of a package declare

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

A tool, resource or prompt that a package exports as a plain object (`App.esm()`, `Tool.esm()`, a package specifier string) is served with its name, description, schemas and code. Other fields that it declares, such as `authorities`, `enabled`, `availableWhen`, `approval` or `rateLimit`, are left out. That stays the default. A warning at startup now names the limits that are left out, and the new option `applyDeclaredFields: true` of the `.esm()` entry applies every field, as on a decorated class.

The arguments of such a tool are now checked where its `inputSchema` is a whole `z.object()` or a schema of another library (Standard Schema): a call that does not match it is refused. They reached the tool unchecked before. The tool still gets them as they were sent; with `applyDeclaredFields: true` it gets the checked value, with the defaults and transforms of the schema. For an `inputSchema` that cannot be read, a warning says that nothing checks the arguments; with `applyDeclaredFields: true` it stops the load.

A warning also names the options of an `@App` or `@FrontMcp` that a package exports and that are not loaded, such as `plugins`, `adapters` and `authorities`.

The cache of downloaded packages keeps the bundles of each server apart, so each package is downloaded once more after the update.

To change: where the warning names a limit that you rely on, set `applyDeclaredFields: true`. Declare a guard plugin of a package on your own server.

**Before:**

```typescript
// served as if nobody had switched it off, and without a word
App.esm('@acme/bank@^1.0.0', { name: 'bank' });
```

**After:**

```typescript
// 'enabled', 'authorities' and the other fields apply; without the option, a warning names them
App.esm('@acme/bank@^1.0.0', { name: 'bank', applyDeclaredFields: true });
```

**Automatic fix:** no

## BC-154: 1.15.14: use Zod 4.6.1 or later

**Package:** `@frontmcp/lazy-zod` | **Category:** change | **Severity:** low

FrontMCP 1.15 takes any Zod 4 that your project installs (`^4.0.0`). With one before 4.5, checking an input with many levels can take seconds, and the limits for large inputs apply from 4.6.1 on.

To change: `npm install zod@^4.6.1` (`yarn add` or `pnpm add` with the same specifier).

**Before:**

```typescript
{ "dependencies": { "@frontmcp/sdk": "^1.15.13", "zod": "~4.4.0" } }
```

**After:**

```typescript
{ "dependencies": { "@frontmcp/sdk": "^1.15.14", "zod": "^4.6.1" } }
```

**Automatic fix:** no

## BC-155: 1.15.14: `this.fetch` can refuse internal addresses

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

`this.fetch` connects to any address, one that is built from a model's or a caller's input too. That stays the default. With the new option `fetch.egress` (`egress: {}` for its defaults) it refuses loopback, private, carrier-grade NAT, link-local and cloud metadata addresses with `EgressDeniedError` (`EGRESS_DENIED`). A name is judged by all addresses it resolves to, on Node.js the connection goes to the addresses that were checked, and each redirect is checked the same way.

The option has the names and the meaning of 2.0, where it is on by default: `allowPrivate: true` opens loopback and private addresses, `allow` and `deny` list hosts, `*.` domains, IP addresses and CIDR ranges, and `strict: true` refuses a request whose connection cannot be pinned, as behind a proxy. In a browser or on an edge runtime, which resolve names themselves, only the host in the URL is judged.

A server without the option logs one warning when `this.fetch` first sends a request to an internal address.

To change: set `fetch: { egress: {} }` where a URL can come from a model or a caller, and list the internal services that the server needs in `allow`.

**Before:**

```typescript
// a tool fetches any URL, internal ones too
await this.fetch('http://10.0.4.12/orders'); // sent
```

**After:**

```typescript
// opt in: loopback, private, link-local and metadata addresses are refused, but for those in allow
@FrontMcp({
  info,
  apps: [OrdersApp],
  fetch: { egress: { allow: ['orders.internal', '10.0.4.0/24'] } },
})
export default class Server {}
```

**Automatic fix:** no

## BC-156: 1.15.14: `publicAccess` and `incrementalAuth` can cover resources

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** medium

Two settings that limit tools can now limit resources too. Both are off unless you set them, and one startup warning names each where it applies.

`publicAccess.resources` is `'all'` or a list of URIs, URI templates and names. A resource that is not listed is left out of `resources/list` and `resources/templates/list`, and `resources/read`, `resources/subscribe` and its completion answer `PUBLIC_ACCESS_DENIED`. A read counts against `publicAccess.rateLimit`. The widget of a tool is readable when `tools` lists the tool, and `skill://` files follow the rules of skills. Without the setting, anonymous callers read every resource and no read is counted, as before. In 2.0 `resources` follows `tools` when it is left out.

`incrementalAuth.coverAllEntries: true` asks for the grant of an app (`authorized_apps` in the token) before its resources and prompts are used. Without the grant, `resources/read`, `resources/subscribe` and `prompts/get` answer `AUTHORIZATION_REQUIRED`, and a completion has no values. The error has no link: a call of one of the app's tools gives it. The lists still name every entry, as `tools/list` does. Jobs, events and channels are not covered in 1.x. In 2.0 the grant is always needed.

To change: set each option where its warning appears, or set `resources: 'all'` or `coverAllEntries: false` to keep the present behavior without the warning.

**Before:**

```typescript
// only `search` is public, yet anonymous callers read every resource
auth: { mode: 'public', publicAccess: { tools: ['search'] } }
```

**After:**

```typescript
// opt in: anonymous callers read only the resources in the list
auth: { mode: 'public', publicAccess: { tools: ['search'], resources: ['docs://readme', 'catalog://{sku}'] } }

// opt in: an app's resources and prompts need its grant, as its tools do
auth: { mode: 'local', incrementalAuth: { enabled: true, coverAllEntries: true } }
```

**Automatic fix:** no

## BC-157: 1.15.14: a widget page is read by the names of its tool, and follows its rules

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

The page of a widget is kept for its tool, and is read by every name that `tools/list` gives the tool: its `id`, else its name, and `app:tool` where two apps have a tool of that name. Each of two such tools has its own page and its own `ui.csp`; the bare name still reads the page of the last one that clients can call. Before, a tool with an `id` had a listed address that nothing answered, and two tools of one name shared one page.

Who reads a page follows the tool that the page was made for. A caller that may not see the tool gets "Resource not found": a tool with `visibility: 'internal'`, one that is switched off or not offered to clients, and one whose `authorities` refuse the caller whatever the arguments are. The page is gone with its tool. The route of a `'direct-url'` widget answers 404 while its tool is switched off; where the switch asks who the caller is, the route stays open, because a frame sends no credentials.

When two tools of one name set the same `ui.directPath`, the one that answers the bare name keeps it, and the other gets the default route of its full name.

Nothing to change, unless a host reads the page of an internal tool: give the page to a tool that clients can call.

**Before:**

```typescript
// tools/list names ui://widget/sales_report.html for a tool with an id
@Tool({ name: 'report', id: 'sales_report', ui: { template, servingMode: 'static' } })
// reading that address answers "Resource not found"
```

**After:**

```typescript
// the listed address reads the page of the tool
// two apps with a `report` tool: ui://widget/sales%3Areport.html and ui://widget/support%3Areport.html, a page each
```

**Automatic fix:** no

## BC-158: 1.15.14: a remote tool is listed without a page that another app answers

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

A host shows the results of a tool in the page that the tool names, and reads the page from your server. When a widget or a resource of your server, or another remote app, answers that address, the tool of the remote app is now listed without the address (`_meta.ui.resourceUri`, `ui/resourceUri` and `openai/outputTemplate`). Its results then show as text, not in a page that is not its own. Two apps at the same URL count as one server.

A `ui://widget/` address that no tool of your server has is now read from the remote app that lists it. Before, it answered "Resource not found".

To change: when the log says that a remote tool is listed without its page, give the page another address on one of the two servers, such as `ui://<server>/<page>`.

**Before:**

```typescript
// two remote apps both name ui://report/page: the tools of both are listed with it,
// and reading it answers the page of the first app
two:report -> _meta.ui.resourceUri = 'ui://report/page'
```

**After:**

```typescript
// only the app that answers the address keeps it
two:report -> no _meta.ui.resourceUri, and a warning in the log names the tool and the address
```

**Automatic fix:** no

## BC-159: 1.15.14: the comparison of two skill bundles covers their services and auth bindings

**Package:** `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

`diffBundles()` of `@frontmcp/adapters/skills` compares every field of a skill and of an operation, in any key order; before, it compared some of them. Its result has two more fields: `changedServices` (`{ id, from?, to? }`, each address as origin and path) and `changedAuthBindingRefs`. `isNoOp` is true only when nothing but `generatedAt`, `sourceDigest` and `integrity` differs.

The log line `[bundle-sync] applied <bundle>@<version> (...)` names each service that moved and each auth binding that changed; for the first bundle, all of them. `details.lastSync.status` of the `skilled-openapi:bundle-sync` readiness check reads `applied` where it read `unchanged` for such a bundle.

To change: nothing. A log filter that matches the whole summary allows for more text after `ops`.

**Before:**

```typescript
// the same version, with a service at another base URL
diffBundles(served, pulled).isNoOp; // true
formatDiffSummary(diffBundles(served, pulled)); // 'no-op'
```

**After:**

```typescript
diffBundles(served, pulled).isNoOp; // false
formatDiffSummary(diffBundles(served, pulled));
// '+0/-0/~0 skills, +0/-0/~0 ops, service billing: https://api.example.com/ -> https://api2.example.com/'
```

**Automatic fix:** no

## BC-160: 1.15.14: a call of an OpenAPI operation can be held back until it has every credential

**Package:** `@frontmcp/adapters` | **Category:** change | **Severity:** low

The OpenAPI adapter has the option `requireAllCredentials`. With `true`, a call goes out only when it has every credential of one alternative of the operation's `security`, from any source, `additionalHeaders` and `headersMapper` included. Otherwise it fails with `Authentication required for tool '...'`, which names the missing schemes. An alternative with a client certificate counts only with `staticAuth.clientCertificate` or a `securityResolver`.

Without the option nothing changes: a request with a part of the credentials is sent too. The server warns once at startup when the document has operations that need several.

To change: set `requireAllCredentials: true`, and give the adapter each credential that the document asks for. Set `false` to leave out the warning. FrontMCP 2.0 always asks for every credential.

**Before:**

```typescript
// GET /reports has `security: [{ UserToken: [], AppKey: [] }]`
OpenapiAdapter.init({
  name: 'desk',
  url,
  baseUrl,
  authProviderMapper: { UserToken: tokenOf, AppKey: () => appKey },
});
// a request with one of the two is sent
```

**After:**

```typescript
OpenapiAdapter.init({
  name: 'desk',
  url,
  baseUrl,
  requireAllCredentials: true,
  authProviderMapper: { UserToken: tokenOf, AppKey: () => appKey },
});
// a call without one of the two fails, and nothing is sent
```

**Automatic fix:** no

## BC-161: 1.15.14: an OpenAPI call is checked against the rest of its schema beside a keyword that is not checked

**Package:** `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

A tool of the OpenAPI adapter and an action of the Skilled OpenAPI plugin leave out a keyword of the input schema that they can't check by itself: `not` (other than `not: {}`), `if` with `then` and `else`, `unevaluatedProperties`, `unevaluatedItems`, `dependentSchemas`, `dependentRequired`, and a pattern that JavaScript can't read. The rest of the schema is checked. Before, one of them left the whole call unchecked. The warning at startup names the place of each keyword.

A pattern with `\p{...}` or `\u{...}` is read as Unicode, so `^\p{L}+$` takes `Zoë`. Before, it refused such a text.

To change: nothing for calls within their schema. Where the document is stricter than the API, correct it, with an overlay (`loadOptions.overlays`) for a document that is not yours.

**Before:**

```yaml
# inputSchema of createRefund
type: object
required: [amount]
properties:
  amount: { type: integer }
if: { required: [reason] }
then: { required: [note] }
# { amount: 'ten' } is sent to the API
```

**After:**

```yaml
# the same inputSchema
# { amount: 'ten' } is refused; only `if` and `then` are left to the API
```

**Automatic fix:** no

## BC-162: 1.15.14: what a Skilled OpenAPI action shows, sends and returns

**Package:** `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** low

- **The question of `confirm`** shows the whole input of an action, up to 8,192 characters. Before, it was cut at 1,000. A question about a longer input says how many characters it does not show. Characters that don't show as themselves, such as a zero-width space, are written as escapes (`\u200b`).
- **Defaults** of the input schema are filled in at every depth, before the rules are asked and the request is sent. Before, a default two or more objects deep was left out. Where a schema that contains itself has defaults without an end, one level is filled in as before.
- **The error of a failed action** has `[REDACTED]` where the API repeats the credential of the request.
- **A script of `run_workflow`** can return up to 8 MiB of JSON. A longer result fails the run.

To change: return only what is needed from a script. Where the API must not get a deep default, take it out of the schema.

**Before:**

```text
Run createRefund: Refund an invoice (POST /refunds) with {"note":"... the first 1,000 characters …?
```

**After:**

```text
Run createRefund: Refund an invoice (POST /refunds) with {"note":"... the whole input ...","amount":500}?
```

**Automatic fix:** no

## BC-163: 1.15.14: a cookie credential of an OpenAPI operation can be sent as it is given

**Package:** `@frontmcp/adapters` | **Category:** change | **Severity:** low

The OpenAPI adapter has the option `rawCookieCredentials`. With `true`, the credential of a cookie security scheme is sent as it is given, for an API that compares it as it arrives. A call whose credential a cookie can't carry (a space, a double quote, a comma, a semicolon, a backslash or a character outside ASCII) fails, without the credential in its message.

Without the option nothing changes: the credential is percent-encoded. The server warns when that changes a credential.

A header or cookie that the server sends as a credential, or as a cookie of `staticAuth.cookies`, is the server's alone. A parameter of the operation with the same name is left out when the document requires it or gives it as a default, and the server warns once. A call that gives an optional one fails with `INVALID_HEADER_PARAMETER` or `INVALID_COOKIE_PARAMETER`, and the message names the input to leave out. The same holds for the bundles of the Skilled OpenAPI plugin. To keep such a parameter out of the tool, take it out of the document, with an overlay (`loadOptions.overlays`) for one that is not yours.

To change: set `rawCookieCredentials: true` where the API refuses the encoded cookie. Set `false` to leave out the warning. FrontMCP 2.0 always sends the credential as it is given.

**Before:**

```typescript
// the scheme is `{ type: 'apiKey', in: 'cookie', name: 'sid' }`
OpenapiAdapter.init({ name: 'desk', url, baseUrl, staticAuth: { apiKey: 'dGVzdA==' } });
// Cookie: sid=dGVzdA%3D%3D
```

**After:**

```typescript
OpenapiAdapter.init({ name: 'desk', url, baseUrl, rawCookieCredentials: true, staticAuth: { apiKey: 'dGVzdA==' } });
// Cookie: sid=dGVzdA==
```

**Automatic fix:** no

## BC-164: 1.15.14: an OpenAPI body that is a list or a text is sent as that value

**Package:** `@frontmcp/adapters`, `@frontmcp/plugin-skilled-openapi` | **Category:** change | **Severity:** medium

A request body that is one list, number or text in the document was sent as an object with the field `body`, which no such API reads. It is sent as that value now: as JSON for `application/json` and the `+json` types, and as the text itself, with the declared `content-type`, for `text/*` and XML.

To change: nothing. A `bodyMapper` gets `{ body: value }` as before. What it returns is sent; for an object that holds only `body`, that value is sent. Where `inputTransforms` fills a field of the body, a list or a text is sent in the field `body` as before.

`buildRequest()` returns `wholeBody` for such a request: pass it to the new `serializeBody(body, headers, wholeBody)` in place of `JSON.stringify(body)`.

The server also warns at startup of operations whose body is sent as `application/json` though the document gives it another media type, such as a form or a file. FrontMCP 2.0 sends those in the declared type.

**Before:**

```typescript
// requestBody.content['application/json'].schema is `{ type: 'array', items: { type: 'string' } }`
await callTool('putTags', { body: ['a', 'b'] });
// PUT /tags, content-type: application/json, {"body":["a","b"]}
```

**After:**

```typescript
await callTool('putTags', { body: ['a', 'b'] });
// PUT /tags, content-type: application/json, ["a","b"]
```

**Automatic fix:** no

## BC-165: 1.15.14: what `ContentView` keeps of a tool's output

**Package:** `@frontmcp/ui` | **Category:** change | **Severity:** low

The renderers of `@frontmcp/ui/renderer` keep an output inside its own box:

- The HTML and Markdown renderers leave out `<style>`, `<link>`, forms and frames, and the attributes that act on other parts of the page: `data-tool-call`, `data-tool-args`, `form`, `formaction`, `popover` and `command` with their targets. What a form holds stays. The HTML renderer keeps `style` attributes, with `static`, `relative` or `absolute` as the only `position`.
- In a chart's JSON, a row sets the `fill` of its shape and no other attribute. In a flow's JSON, `domAttributes` of a node or an edge has no effect.
- `ContentView` and `renderContent()` still run a text that looks like the source of a React component. The browser console says so once. `registerAllRenderers({ jsx: false })` leaves that renderer out, and the source is shown as text. In 2.0 this is the only behavior.

`ui.contentSecurity` reads `position` in `style` attributes in the same way: `static`, `relative` and `absolute` stay.

To change: put styles for an output into `style` attributes or your app's own style sheet. Call `registerAllRenderers({ jsx: false })`, and show a component you wrote with `reactJsxRenderer.render(source)`.

**Before:**

```tsx
registerAllRenderers();
const preview = <ContentView content={greetingSource} />; // runs the component
```

**After:**

```tsx
registerAllRenderers({ jsx: false });
const preview = reactJsxRenderer.render(greetingSource); // a component you wrote
const shown = <ContentView content={toolOutput} />; // never run
```

**Automatic fix:** no

## BC-166: 1.15.14: messages, links and saved state of a widget

**Package:** `@frontmcp/ui` | **Category:** change | **Severity:** low

The bridge of a widget page, from `@frontmcp/ui` and `@frontmcp/uipack`:

- `sendMessage()` sends a message in the format of the MCP Apps specification, and as `{ prompt }` in ChatGPT. It fails when the host answers that it did not deliver the message.
- Tool calls, messages and links wait up to 5 minutes, since the host may ask the person to allow them. Every other request waits 10 seconds, as before.
- `openLink()` fails for `javascript:`, `vbscript:`, `data:`, `blob:` and `file:` URLs. Every other URL goes to the host, as before.
- The widget state in `localStorage` is kept by the server's `info.name` and the tool's name. State that an earlier version saved is not found once.
- A widget in a sandboxed page, which has no `localStorage`, starts.

To change: nothing in most widgets. Where one opens a `data:` or `blob:` URL, link to an `https:` page instead.

**Before:**

```tsx
await sendMessage('I hold A1'); // hosts refused the message, and the call ended after 10 seconds
await openLink('data:text/html,<p>Report</p>');
```

**After:**

```tsx
await sendMessage('I hold A1'); // is in the chat, or fails when the host does not deliver it
await openLink('https://example.com/report');
```

**Automatic fix:** no

## BC-167: 1.15.14: `ui.fileBundleOptions` works, and `html` checks URLs

**Package:** `@frontmcp/uipack` | **Category:** change | **Severity:** low

- `ui.fileBundleOptions` of a `{ file }` widget works: `minify` (default `false`), `sourceMaps` (default `false`) and `target` (default `'es2020'`). Without it, the page stays as it was. `sourceMaps: true` puts the widget's source code into the page. In 2.0 the page is minified by default.
- In a template, `` html`<a href="${url}">` `` writes `#` for a `javascript:` or `vbscript:` URL that fills an attribute such as `href`, `src` or `action`. An attribute with several parts is checked as a whole, up to its closing quote, also with tabs or line breaks between the parts. A value from `trustedHtml()` stays as it is, and so does a URL that the literal part of the template begins with `javascript:`.
- A widget whose code holds an HTML comment and a script tag in a text is shown.
- The error of a page shell that cannot be fetched names the address by its host.

To change: a tool that already sets `fileBundleOptions` gets what it asks for. Take the option out to keep the page as it was.

**Before:**

```typescript
ui: {
  template: { file: widgetPath },
  fileBundleOptions: { minify: true }, // had no effect
}
```

**After:**

```typescript
ui: {
  template: { file: widgetPath },
  fileBundleOptions: { minify: true }, // the page is minified
}
```

**Automatic fix:** no

## BC-168: 1.15.14: `future.sandboxedWidgetPages` gives a `'direct-url'` widget page an origin of its own

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

The page of a widget with `ui.servingMode: 'direct-url'` runs on the origin of the server, as before. `future: { sandboxedWidgetPages: true }` turns on what 2.0 does: the route sends a `sandbox` policy, and the page has an origin of its own. Its scripts run, but it has no cookies and no storage, and its requests to the server are cross-origin.

A server with local or remote auth that serves such a widget without the setting warns once at startup.

To change: set `future: { sandboxedWidgetPages: true }`. A widget that reads cookies or storage, or that calls the server with `fetch()`, uses the bridge for it: `callTool()` and `setWidgetState()`.

**Before:**

```typescript
@FrontMcp({
  auth: { mode: 'local' },
  // a widget with servingMode: 'direct-url' runs on the server's origin
})
```

**After:**

```typescript
@FrontMcp({
  auth: { mode: 'local' },
  future: { sandboxedWidgetPages: true },
})
```

**Automatic fix:** no

## BC-169: 1.15.14: `requireEncryptedStorage` encrypts the keys a browser keeps in IndexedDB

**Package:** `@frontmcp/utils` | **Category:** change | **Severity:** low

In a browser, `createKeyPersistence()` keeps its key records in IndexedDB as clear text, as before, and now warns once in the console. With `requireEncryptedStorage: true` or an `encryptionKey`, the records are encrypted at rest: with that key, or with a non-extractable key that the browser keeps. The first start with the option encrypts the clear-text records and deletes them. In 2.0 the records are always encrypted.

`new KeyPersistence({ storage, requireEncryptedStorage: true })` refuses an `IndexedDBStorageAdapter` without an `encryptionKey`, as it refuses such a `LocalStorageAdapter`. `IndexedDBStorageAdapter` takes `encryptionKey` and `bindRecordKey`.

To change: set `requireEncryptedStorage: true`, and load every open tab again after the first start: a tab of an earlier version does not find the encrypted records. A page that already passes `encryptionKey` gets encrypted IndexedDB records with this version.

**Before:**

```typescript
const keys = await createKeyPersistence(); // in a browser: clear text in IndexedDB
```

**After:**

```typescript
const keys = await createKeyPersistence({ requireEncryptedStorage: true });
```

**Automatic fix:** no

## BC-170: 1.15.14: what the stores answer for refused writes, claims and queues

**Package:** `@frontmcp/utils` | **Category:** change | **Severity:** low

- `mset()` of the Redis store fails when Redis refuses one of its writes. It resolved before, although a value was not stored. The other values of the call can be stored.
- `set()` with `ifNotExists` on the filesystem store creates the file in one step: of several processes on one folder, one sets the key.
- `keys()` on Workers KV finds the keys of an id that holds `*`, `?` or `\`, given with `escapeGlob()`.
- A pub/sub queue on Upstash ends 24 hours after its last message. A message that no server reads in that time is gone.

To change: nothing, unless your code relies on `mset()` to resolve whatever Redis answers.

**Before:**

```typescript
await redis.mset(entries); // resolved, although Redis refused a write
```

**After:**

```typescript
try {
  await redis.mset(entries);
} catch (error) {
  // Redis refused one of the writes, for example because it is out of memory
}
```

**Automatic fix:** no

## BC-171: 1.15.14: what spans and structured logs hold, and log lines at a stop

**Package:** `@frontmcp/observability` | **Category:** change | **Severity:** low

- The span of a `this.fetch()` names the scheme, host, path and query names of the URL, with `REDACTED` for each query value and for a user name and password, and no fragment. When the request fails, the spans of the call leave those values out of their status and `exception` event too.
- The structured log writes an object as `JSON.stringify()` does: what its `toJSON()` returns. `redactFields` also hides a field of a class instance inside a logged object or list; such an instance is a plain object in the entry. The same holds for `redactFields()` of `@frontmcp/utils`.
- When the server stops, or the last client of `connect()` closes, each log sink is closed, for at most 3 seconds, so the entries that waited for the next OTLP export are sent.

To change: nothing for most servers. A dashboard that reads a query value from `url.full` reads an attribute you set yourself with `this.telemetry.setAttributes()`.

**Before:**

```typescript
// the client span of this.fetch('https://api.example.com/items?cursor=c2&limit=50')
'url.full': 'https://api.example.com/items?cursor=c2&limit=50'
```

**After:**

```typescript
'url.full': 'https://api.example.com/items?cursor=REDACTED&limit=REDACTED'
```

**Automatic fix:** no

## BC-172: 1.15.14: how `TestServer` stops a server, and what `startRedisContainer()` publishes

**Package:** `@frontmcp/testing` | **Category:** change | **Severity:** low

- `TestServer.stop()` sends SIGTERM to the server first and to the processes it was started through afterwards, so a server started with `tsx` can finish its shutdown.
- `TestServer.start()` goes on with another port when another process holds the port on the other loopback address (`::1` or `127.0.0.1`).
- `startRedisContainer()` starts Redis with 512 MB of memory and publishes its port on 127.0.0.1. With Docker on another machine the port stays published on every address.

To change: nothing for most tests. Tests that keep more than 512 MB in that Redis start their own container.

**Before:**

```typescript
const redis = await startRedisContainer(); // no memory limit, port on every address
```

**After:**

```typescript
const redis = await startRedisContainer(); // 512 MB, port on 127.0.0.1
```

**Automatic fix:** no

## BC-173: 1.15.14: what `frontmcp install`, `create`, `dev`, `test` and the MCPB build do

**Package:** `frontmcp` | **Category:** change | **Severity:** low

- `frontmcp install`: Enter on an empty answer takes the default of the step, and asks again for a required one. Look at the `.env` of an app you installed before: an answer you left empty can hold the description of its step. `frontmcp configure <app>` asks again.
- `frontmcp install` warns when a package has no bundle under the name its manifest gives. It installs it as before; 2.0 refuses it.
- When a second install of an app fails or is stopped, the app keeps its `package.json`. A declined native addon that another package needs is named with that package.
- `frontmcp create` gives the server the name of the project. The `wrangler.toml` of a new Worker says that it needs no secret without `sessions`, and its Cron example has the key `crons`.
- `frontmcp dev --stdio` restarts one server at a time, also after a change of a `.mts` or `.cts` file. The client's answer to a question goes only to the server that asked it.
- `frontmcp test` and the Jest preset of `@frontmcp/testing` transform an ES-module package that npm installed inside another one.
- A build for MCPB leaves the default of a sensitive input in `deployments[].userConfig` out of the bundle and says so. The person who installs the bundle is asked for the value.

To change: nothing, unless an `.env` holds such a description.

**Before:**

```bash
frontmcp install ./desk   # Enter on an empty answer saved the description of the step in .env
```

**After:**

```bash
frontmcp install ./desk   # Enter takes the default, or asks again for a required answer
```

**Automatic fix:** no

## BC-174: 1.15.14: `this.orchestration`, `this.secureStore` and `this.credentials` are typed

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

The published types of `@frontmcp/sdk` declare `this.orchestration`, `this.secureStore` and `this.credentials` in tools and other contexts. What they do at run time has not changed.

To change: remove a declaration of these names that you added to `ExecutionContextBase` yourself. With another type than the one of FrontMCP it fails with TS2717. Rename a member with one of these names in your own tool class: it fails with TS2415 or TS2416, unless its type fits.

**Before:**

```typescript
const token = await this.orchestration.getToken('github'); // TS2339, although it runs
```

**After:**

```typescript
const token = await this.orchestration.getToken('github');
```

**Automatic fix:** no

## BC-175: 1.15.14: a built command-line program sends only the yes/no options it is given, and installs with its packages

**Package:** `frontmcp` | **Category:** change | **Severity:** low

What `frontmcp build --target cli` and `--target node` write does this after a new build:

- An optional yes/no option that is left out is not sent, so the tool's own case for it applies. 1.15.13 sends `false`. `--no-<option>` and `--<option> false` send `false`. A required yes/no option that is left out still counts as `false`, and a default in the input's schema is sent as before.
- A list of numbers (`--ids 1 2`), a choice between numbers, an input whose name starts with `no`, and an object input with a default reach the tool. Up to 1.15.13 such a call fails, or leaves the value out.
- `dist/cli` and `dist/node` have a `package.json`. It marks the bundles as CommonJS, so a project with `"type": "module"` builds and runs, and lists the packages the bundles load from `node_modules`. A `package.json` of your own there stays as it is, and the list is in `<name>.package.json`.
- `install-<name>.sh` and `<name> install` copy the whole program and run `npm install` for these packages. Up to 1.15.13 the installed program stops with `Cannot find module '@frontmcp/sdk'`. When npm fails, the install fails, unless the packages are already found from the install folder. A single executable needs no npm.
- The start script works through a symlink, such as the one npm makes for a global program. When the bundle is beside the symlink, that one runs, as before.
- `frontmcp dev` in a project without `tsx` names the command that installs it.

The error of a tool stays on stdout, with exit code 1. In 2.0 it is on stderr.

To change: nothing, unless a script needs the `false` of an optional option that it does not give: add `--no-<option>` there.

**Before:**

```bash
my-server find-orders               # sends { "late": false }, although nobody said so
```

**After:**

```bash
my-server find-orders               # sends {}
my-server find-orders --no-late     # sends { "late": false }, as --late false does
```

**Automatic fix:** no

## BC-176: 1.15.14: an answer of a remote app has a size limit of 16 MiB

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

An answer that a remote app (`App.remote()`) sends over Streamable HTTP or SSE is read up to 16 MiB: the whole body of a JSON answer, or each event of an event stream. The answer that goes over the limit is ended, and the call that waits for it fails. The next call works. Remote apps with `protocolVersion: '2026-07-28'` have this limit already, and so has every remote app in 2.0. It has no option.

To change: let the remote send large data in parts, or as a link to a resource.

**Before:**

```typescript
// The remote answers with 20 MiB of text, and the server holds all of it
await mcp.tools.call('archive:export', {});
```

**After:**

```typescript
// The remote has a tool that sends one part at a time
await mcp.tools.call('archive:export', { page: 1 });
```

**Automatic fix:** no

## BC-177: 1.15.14: a server of several instances says where it records used client assertions

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

For a server with `auth.clientCredentials: true` and a `private_key_jwt` entry in `dcr.clients`. Such a client gets one token for each client assertion, and the server records which ones were used in `auth.tokenStorage`. A serverless or distributed server without a persistent `tokenStorage` keeps that record in the memory of each instance. It starts as before, and one warning says so: `Used client assertions (private_key_jwt) are recorded once per instance`. With `future: { strictClientAssertionStorage: true }`, it does not start, as in 2.0. With the option, it does not start on a storage without a conditional write (Cloudflare KV) either.

To change: set `auth.tokenStorage` to a storage that all instances share, such as Redis.

**Before:**

```typescript
// FRONTMCP_DEPLOYMENT_MODE=serverless
auth: { mode: 'local', clientCredentials: true, dcr: { clients: [signingAgent] } },
```

**After:**

```typescript
auth: {
  mode: 'local',
  clientCredentials: true,
  dcr: { clients: [signingAgent] },
  tokenStorage: { redis: { host: 'redis.internal', port: 6379 } },
},
```

**Automatic fix:** no

## BC-178: 1.15.14: a server names a `JWT_SECRET` under 32 bytes that stands in for a `VAULT_SECRET`

**Package:** `@frontmcp/sdk` | **Category:** change | **Severity:** low

Without a `VAULT_SECRET`, a server signs `requestState` (`elicit()` and `sample()` for clients on MCP 2026-07-28) and connect links with `JWT_SECRET`, and encrypts what `authProvidersVault` keeps in a shared store with it. This stays so for a `JWT_SECRET` of any length. In `transparent` mode, a server whose `JWT_SECRET` has fewer than 32 bytes now says so in one warning at startup, with what it uses it for. The other modes check that length already. 2.0 does not use such a `JWT_SECRET` for `requestState` and connect links, and never uses `JWT_SECRET` for stored credentials.

To change: set `VAULT_SECRET` to a long value, the same on every instance. If `authProvidersVault` keeps credentials in a shared store, set `VAULT_SECRET_PREVIOUS` to the value of `JWT_SECRET` at the same time. Without that, the stored credentials cannot be read any more, and their users connect again. For a `JWT_SECRET` that contains a comma, use `authProvidersVault.keys` in place of both variables.

**Before:**

```bash
JWT_SECRET="<fewer than 32 bytes>"
```

**After:**

```bash
JWT_SECRET="<fewer than 32 bytes>"
VAULT_SECRET="<openssl rand -hex 32>"
VAULT_SECRET_PREVIOUS="<the value of JWT_SECRET>"   # only for stored credentials
```

**Automatic fix:** no
