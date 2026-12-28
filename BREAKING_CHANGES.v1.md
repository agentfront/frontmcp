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
