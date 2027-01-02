---
name: openapi-adapter
description: Convert OpenAPI 3.x specifications into MCP tools with authentication, polling, transforms, format resolution, and $ref security
---

# OpenAPI Adapter

The OpenAPI adapter converts OpenAPI 3.x specifications into MCP tools — one tool per operation. It supports authentication, spec polling, operation filtering, input/output/tool transforms, format resolution, and built-in SSRF protection.

## When to Use This Skill

### Must Use

- Converting an OpenAPI/Swagger 3.x specification into MCP tools automatically
- Integrating a REST API that provides a public OpenAPI spec (Petstore, GitHub, Jira, Slack)
- Setting up authentication (API key, bearer token, OAuth) for adapter-generated tools

### Recommended

- Enriching tool schemas with format resolution (uuid, date-time, email, etc.)
- Filtering which API operations become tools
- Hiding sensitive inputs and injecting server-side values via input transforms
- Enabling spec polling to auto-refresh tools when the upstream API changes

### Skip When

- The external API has no OpenAPI spec (see `create-adapter` for custom adapters)
- You need to build tools manually with custom logic (see `create-tool`)
- You only need adapters overview and comparison (see `official-adapters`)

> **Decision:** Use this skill when you have an OpenAPI 3.x spec and want comprehensive guidance on `OpenapiAdapter` configuration.

## Quick Start

```typescript
import { OpenapiAdapter } from '@frontmcp/adapter-openapi';
import { App, FrontMcp } from '@frontmcp/sdk';

@App({
  name: 'MyApp',
  adapters: [
    OpenapiAdapter.init({
      name: 'petstore',
      url: 'https://petstore3.swagger.io/api/v3/openapi.json',
    }),
  ],
})
class MyApp {}

@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  http: { port: 3000 },
})
class MyServer {}
// Generated tools: addPet, getPetById, deletePet, etc. (`petstore.addPet` when another tool has the name `addPet`)
```

The package is `@frontmcp/adapter-openapi`. `@frontmcp/adapters` is deprecated: an app that imports `OpenapiAdapter`
from `@frontmcp/adapters` or `@frontmcp/adapters/openapi` still gets the same class, and changes the import when it can.

Each OpenAPI operation becomes a tool named by its `operationId`. When another tool has that name, it is listed as
`<adapter name>.<operationId>`. A call is checked against the
operation's schema before any request goes out: a value outside an `enum` or a missing required field fails with
`Invalid arguments for tool '<name>': <field>: <problem>` (up to 1.9.1 such arguments were sent as given).
Every limit counts, also in a part of the schema without a `type`, beside a `$ref`, `enum` or `const`, and in combined
schemas. `not` (other than `not: {}`), `if` with `then` or `else`, a `$ref` that names nothing in the document, a
`type` that no value of the `enum` or `const` beside it has (`type: string` with `enum: [1, 2]`), `unevaluatedProperties` or
`unevaluatedItems` beside a combined schema, and `additionalProperties: false` for the properties a combined schema
adds are left to the API, each by itself; a warning at startup names them: `[createRefund] Arguments are not checked
against /properties/code/not of the input schema, only by the API`.
A mistake in the document (`type: int`, `enum: []`, a pattern that JavaScript can't read) is left out of the tool, and
another warning names its place in the document: `[OpenAPI Adapter: petstore] The spec has
mistakes in its schemas, so a tool can take a value that only the API refuses (/paths/~1pets/get/parameters/0/schema/type)`.
A `summary` or `description` of an operation that is no text is named the same way, and the tool is made as if it were
absent (since 2.0). A `pattern` matches whole Unicode characters, as JSON Schema wants (since 2.0), or, if it is
only valid without that, as a plain JavaScript regular expression. One that is only valid with it, such as
`[\u{1F600}-\u{1F64F}]`, is left to the API: the warning about unchecked arguments names it. A call whose texts would take
too long to match with the patterns is refused and not sent (since 2.0): 200,000,000 steps for all of them together, about
a second. A warning at startup names the patterns it finds to be too slow for 1,000 characters, such as `^([^,]+,?)+$`.
`format` is not enforced (an annotation in JSON Schema 2020-12), a `oneOf` passes when any branch matches, and a
credential argument (`securitySchemesInInput`) may be left out when the server supplies the credential. A required
parameter with a spec `default` that the model leaves out is sent with that default (up to 1.9.2 the call failed with
`Required query parameter '<name>' … is missing`).

An operation that makes no tool (a security scheme or a place of a parameter that can't be used) is named by its place
in the document in another warning at startup, and its reason is written to the console.
Where the document requires a security scheme and defines none, a warning names the operations that are called without a
credential: `staticAuth`, `authProviderMapper` and `securityResolver` can't fill them. Define the scheme in
`components.securitySchemes` of the document or of an overlay.

A header the HTTP client, a credential or a proxy sets (`Accept`, `Content-Type`, `Authorization`, `Host`,
`X-Forwarded-*`, ...) is not an input (send it with `additionalHeaders`, `headersMapper` or a security scheme), nor is
a `readOnly` property. Each property of an object body is an input of its own, but a body that takes properties it
doesn't name (`additionalProperties` or `unevaluatedProperties` other than `false`), whose properties are all
`readOnly`, or whose media type names no schema, is one `body` input, sent as the request body. A parameter defined with `content` (a media type instead of
a `schema`) takes the media type's schema, and its value is sent in that media type (see "Requests"). An optional body
that takes only `{}` is no input. An operation
whose security can't be satisfied (every requirement names a scheme that isn't defined or can't be sent) makes no tool.
Up to 1.12.2 those headers and `readOnly` properties were inputs, an open object body was split into the properties it
names, and a `content` parameter was a string the model wrote as JSON.

## Authentication

Five strategies with different security risk levels:

```typescript
// 1. Static Headers (Medium Risk) — server-to-server APIs
OpenapiAdapter.init({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',
  additionalHeaders: {
    'x-api-key': process.env.API_KEY!,
  },
});

// 2. Auth Provider Mapper (Low Risk) ⭐ Recommended — multi-provider
OpenapiAdapter.init({
  name: 'multi-auth-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',
  authProviderMapper: {
    GitHubAuth: (ctx) => ctx.authInfo.user?.githubToken,
    SlackAuth: (ctx) => ctx.authInfo.user?.slackToken,
  },
});

// 3. Custom Security Resolver (Low Risk) — full control
OpenapiAdapter.init({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',
  securityResolver: async (tool, ctx) => {
    // A credential issued for the API, never the caller's own ctx.authInfo.token
    return { jwt: await getApiToken(ctx) };
  },
});

// 4. Static Auth (Medium Risk) — fixed credentials
OpenapiAdapter.init({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',
  staticAuth: {
    jwt: process.env.API_TOKEN!,
  },
});

// 5. Dynamic Headers & Body Mapping (Low Risk) — context injection
OpenapiAdapter.init({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',
  headersMapper: (ctx, headers) => {
    const tenantId = ctx.authInfo.user?.tenantId;
    if (tenantId) headers.set('x-tenant-id', tenantId);
    return headers;
  },
});

// Opt-in token passthrough (High Risk) — only when the API accepts tokens issued for this MCP server
OpenapiAdapter.init({
  name: 'same-issuer-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',
  passthroughCallerToken: true,
});
```

With no `authProviderMapper`, `securityResolver` or `staticAuth`, the adapter sends **no** credentials: operations that require auth fail with `Authentication required for tool '…'` and a `SECURITY WARNING` is logged at startup. The caller's MCP token (`ctx.authInfo.token`) is never forwarded implicitly — not by default, and not when an `authProviderMapper` function returns `undefined` — because passing it to another API is token passthrough, which the MCP specification forbids. `passthroughCallerToken: true` is the explicit opt-in, used only without `staticAuth`, and when no `authProviderMapper` function returned a credential.

| Risk Level | Strategy                                                                            | Description                                          |
| ---------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------- |
| LOW        | `authProviderMapper` or `securityResolver`                                          | Auth from user context, not exposed to clients       |
| MEDIUM     | `staticAuth`, `additionalHeaders`, or none                                          | Static credentials, or no credentials at all         |
| HIGH       | `includeSecurityInInput` (`true` or a list of schemes), or `securitySchemesInInput` | Auth fields exposed to MCP clients (not recommended) |
| HIGH       | `passthroughCallerToken: true`                                                      | The MCP client's own token is sent to the API        |

`passthroughCallerToken: true` scores HIGH alongside an `authProviderMapper` too (the token is sent when no mapper function returns a credential); only a `securityResolver` or a non-empty `staticAuth` leaves it unused.

Resolution order: `securityResolver` → `authProviderMapper` → `staticAuth` (fills what the operation still needs; a mapped value wins) → `passthroughCallerToken`. A security scheme with no `authProviderMapper` entry is refused at startup unless `staticAuth` covers it, `additionalHeaders` carries its credential, `headersMapper` may set it (a header or cookie scheme, checked on each request), or `passthroughCallerToken` does for an HTTP bearer scheme (it sends the caller's token for it and logs a `SECURITY WARNING`; the caller's token never fills an API key, basic, OAuth2 or OpenID Connect scheme). An operation that requires auth is called only with every credential that it, or one of its alternatives, needs, from a credential option, the tool input (`securitySchemesInInput`, or `includeSecurityInInput`: `true` for every scheme, a list for the schemes it names, like `securitySchemesInInput`; the schemes a list leaves out still need a credential source), `additionalHeaders` or `headersMapper` (a header in the form its scheme names, such as `Bearer …`); otherwise it fails with `Authentication required for tool '…'`. A tool-input credential is used for a scheme only when no other source supplies one (a server credential always wins).

An answer that repeats a credential the server added (placed for a security scheme, or a header such as `authorization` or `x-api-key` from `additionalHeaders` / `headersMapper`) has `[REDACTED]` there, in its data and in errors, after `postToolTransform`. Credentials shorter than 8 characters, and those in the tool input, are left.

The operations of `@frontmcp/plugin-skilled-openapi` name their credential by their bundle auth binding's `vaultRef`,
not by security scheme. For a binding that sends each caller's own credential, its `authProviders` option maps the
`vaultRef` to the auth provider the caller connected (`authProviders: { 'billing-token': 'billing' }`), read from
`this.authProviders`, else `this.credentials`; a caller who hasn't connected it gets `-32001` with the connect URL in
the error's data (its message names the provider, not the URL). A provider that lists `origins` sends its credential
only to a service on one of them, whatever URL the bundle names; without `origins` it goes to the bundle's service.
A `vaultRef` listed in both `credentials` and `authProviders` is refused at startup (`VaultRefListedTwiceError`).
A `SkilledOpenApiCredentialResolver` is told the caller as `opts.authInfo`, to pick a per-tenant credential. The
nearest one, in `init({ providers })`, the `@App` that installs the plugin or `@FrontMcp({ providers })`, answers
`run_workflow`, `execute_action` and `this.callTool('<bundleId>.<operationId>')` alike.

## Spec Polling

Auto-refresh tool definitions when the upstream API changes:

```typescript
OpenapiAdapter.init({
  name: 'evolving-api',
  url: 'https://api.example.com/openapi.json',
  polling: {
    enabled: true,
    intervalMs: 300000, // Re-fetch every 5 minutes
  },
});
```

> **SSRF (GHSA-65h7-9wrw-629c):** the poll re-fetches the same attacker-influenceable
> spec `url` on a timer, so it runs through the **same SSRF guard** as the initial load —
> it inherits `loadOptions.refResolution` (validates the resolved IP, pins the connection,
> re-validates redirects). Loopback/private/internal spec servers are blocked by default;
> a blocked poll fails closed (no fetch, no update) and is logged. To poll an internal or
> localhost spec, set `loadOptions.refResolution.allowInternalIPs: true` — trusted/local only.

## Inline Spec

Provide the OpenAPI spec directly instead of fetching from URL:

```typescript
OpenapiAdapter.init({
  name: 'my-api',
  spec: {
    openapi: '3.0.0',
    info: { title: 'My API', version: '1.0.0' },
    paths: {
      '/users': {
        get: {
          operationId: 'listUsers',
          summary: 'List all users',
          responses: { '200': { description: 'OK' } },
        },
      },
    },
  },
});
```

To type the document, use `openapi-spec`: `OAS30.OpenAPIObject` for OpenAPI 3.0, `OAS31.OpenAPIObject` for 3.1 and
`OAS32.OpenAPIObject` for 3.2. A plain object, such as an imported JSON file, works too.

```typescript
import type { OAS30 } from 'openapi-spec';

const spec: OAS30.OpenAPIObject = {
  openapi: '3.0.0',
  info: { title: 'My API', version: '1.0.0' },
  paths: {},
};

OpenapiAdapter.init({ name: 'my-api', spec });
```

Since 2.0 the adapter types documents with `openapi-spec` and no longer installs `openapi-types` (BC2-207). A document
typed with `openapi-types` is still accepted. `forceJwtSecurity` and `removeSecurityFromOperations` return an
`OpenAPIDocument` from `openapi-spec`, and cover every operation the document's version defines: on an OpenAPI 3.2
document also the `query` operations and those under `additionalOperations`. `forceJwtSecurity` adds its scheme next to an
operation's own `security` list, and gives an operation without one the scheme alone.

## Multiple Adapters

Register adapters from different APIs in the same app:

```typescript
@App({
  name: 'IntegrationHub',
  adapters: [
    OpenapiAdapter.init({ name: 'github', url: 'https://api.github.com/openapi.json' }),
    OpenapiAdapter.init({ name: 'jira', url: 'https://jira.example.com/openapi.json' }),
    OpenapiAdapter.init({ name: 'slack', url: 'https://slack.com/openapi.json' }),
  ],
})
class IntegrationHub {}
// Tools: github:createIssue, jira:createTicket, slack:postMessage, etc.
```

## Options From Providers (`useFactory`)

Build the options at startup from injected providers. The factory returns `OpenApiAdapterOptions` (or a promise of them); the adapter is built from them under the `name` given to `init()`:

```typescript
OpenapiAdapter.init({
  name: 'billing',
  inject: () => [BillingConfig] as const,
  useFactory: (config: BillingConfig) => ({ name: 'billing', url: config.specUrl, baseUrl: config.baseUrl }),
});
```

Until 1.8.7 this form failed startup with `Cannot read properties of undefined (reading 'name')` plus an unhandled rejection that could end the Node process.

## Filtering Operations

Control which API operations become MCP tools. Every `generateOptions` field is passed to `mcp-from-openapi`'s generator, and an operation becomes a tool only when it passes every filter you set:

```typescript
// Filter by OpenAPI tag
OpenapiAdapter.init({
  name: 'billing-api',
  url: 'https://api.example.com/openapi.json',
  generateOptions: {
    includeTags: ['invoices', 'customers'], // carries one of these tags
    excludeTags: ['internal'], // carries none of these
  },
});

// Filter by path glob (`*` = within a segment, `**` = across segments, `?` = one character). A path is compared as the
// document writes it: `/admin/`, `/admin;v=1` and `/Admin` are not `/admin`, so prefer includePaths for a foreign document
OpenapiAdapter.init({
  name: 'billing-api',
  url: 'https://api.example.com/openapi.json',
  generateOptions: {
    includePaths: ['/invoices/**', '/customers/*'],
    excludePaths: ['/invoices/*/admin/**'],
  },
});

// Read-only tools only (annotations say readOnlyHint: true — GET/HEAD/OPTIONS/TRACE unless overridden)
OpenapiAdapter.init({
  name: 'billing-api',
  url: 'https://api.example.com/openapi.json',
  generateOptions: { readOnlyOnly: true },
});

// Filter by HTTP method (any case; a name that is not an HTTP method stops the adapter).
// `query`, which OpenAPI 3.2 adds, is one of them. An `additionalOperations` method (3.2) is not:
// filter it by operation id.
OpenapiAdapter.init({
  name: 'billing-api',
  url: 'https://api.example.com/openapi.json',
  generateOptions: { excludeMethods: ['delete', 'PUT'] }, // or includeMethods: ['get']
});

// Custom filter (runs after every other filter)
OpenapiAdapter.init({
  name: 'billing-api',
  url: 'https://api.example.com/openapi.json',
  generateOptions: {
    filterFn: (op) => op.path.startsWith('/invoices') || op.path.startsWith('/customers'),
  },
});

// Include only specific operations
OpenapiAdapter.init({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  generateOptions: {
    includeOperations: ['getUser', 'createUser', 'updateUser'], // operations without an operationId are left out, and all of an id that several have
  },
});

// Exclude specific operations
OpenapiAdapter.init({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  generateOptions: {
    excludeOperations: ['deprecatedEndpoint', 'internalOnly'],
  },
});
```

The adapter's own defaults are `preferredStatusCodes: [200, 201, 202, 204]`, `includeDeprecated: false` and `includeAllResponses: true`; every other generator option (`maxToolNameLength`, `descriptionStrategy`, `target`, …) takes the value you set.

## Input Transforms

Hide inputs from AI/users and inject values server-side:

```typescript
OpenapiAdapter.init({
  name: 'tenant-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',
  inputTransforms: {
    global: [
      // Hide tenant header from AI, inject from user context
      { inputKey: 'X-Tenant-Id', inject: ({ ctx }) => ctx.authInfo.user?.tenantId },
      // Add correlation ID to all requests
      { inputKey: 'X-Correlation-Id', inject: () => crypto.randomUUID() },
    ],
    perTool: {
      createAuditLog: [{ inputKey: 'userId', inject: ({ ctx }) => ctx.authInfo.user?.id }],
    },
  },
});
```

An `inputKey` is the name of a parameter or of a top-level body field of the operation, or an input of the tool. The
injected value fills every parameter and top-level body field of that name: for an `id` in the query and in the body,
which are the inputs `queryId` and `bodyId`, `inputKey: 'id'` fills both and `inputKey: 'queryId'` that one. For the one
place only, no entry for `id` may apply to the tool: use `perTool` or `generator` for it, not `global`. A line at
startup names the places. In an object body that is one `body` input (it takes properties it doesn't name), the top-level
property is filled where the document names it, in a body of its own when the call leaves out an optional one that
requires nothing else. Where only some variants of the body (`oneOf`, `anyOf`) name it, the value is sent only when the
call has the name, and a line at startup says so. Set a property of a nested object, or of the items of a body that is a
list, with `bodyMapper`. An injected list or object is left out where the request can't carry it, as in an object whose
properties are sent under their own names. A value for the input of a security scheme goes to that credential alone:
another parameter or body field of the name is not listed, or stays an argument of the call where the document requires
it. Names of headers are compared without case, all others are exact, except in an object whose properties are sent as
pairs (a query, a form or cookies): there `ID` and `id[]` count as `id`.

A value injected for any other key is not sent. The adapter warns at startup
(`inputTransforms: tool '<name>' has no input '<key>'`, or `no tool has an input '<key>'` for a `global` one), once per
tool and key, and keeps starting. The headers the HTTP client sets (`Authorization`, `Accept`, `Content-Type`, `Host`,
`X-Forwarded-*`) are not inputs; up to 1.12.2 a transform could fill them. Send such a header with `additionalHeaders`
(a fixed value) or `headersMapper` (from the request context).

When the model sends a value for an injected input anyway, that value is dropped before the arguments are checked and
the injected one is sent (in 1.9.2 such a call was refused with `Unrecognized key`). One property the tool still lists: a
body field that stands inside `oneOf`, `anyOf` or `allOf`. The model's value for it is checked like any other argument,
and then replaced.

## Generated Tool Metadata

Each tool starts from what `mcp-from-openapi` derives for its operation, and `tools/list` lists it: `annotations` inferred from the HTTP method (`GET` → `readOnlyHint`, `DELETE` → `destructiveHint`; turn off with `generateOptions: { inferAnnotations: false }`), the `title` from the operation summary, `icons` from `x-frontmcp.icons` / `x-mcp.icons` (or `info['x-logo']` with `generateOptions: { inheritDocumentIcons: true }`), and `_meta` with `dev.agentfront.openapi/operation` when `generateOptions: { emitMeta: true }`. `x-frontmcp` annotations merge over the derived ones and `toolTransforms` over both. Up to 1.9.1 the adapter dropped all four. `x-frontmcp` takes `annotations`, `cache`, `codecall`, `tags`, `hideFromDiscovery`, `examples`, `icons` and `meta`; any other field is ignored with an `Unknown field` warning (up to 1.9.2 `icons` and `meta` were warned about too, though they worked).

The tool's `outputSchema` lists the API's answer under `data`, built from the operation's responses. A 2xx response
(or a `2XX` range) the spec documents with a description only (no `content`) accepts any answer; a 204, a 205 and a
`HEAD` operation stay `null`. When the operation lists several status codes, `data` is an `anyOf` of their schemas, so
an answer that fits more than one passes. `writeOnly` properties are left out. Up to 1.11.0 a description-only
response was listed as `{ "type": "null" }`, so a client that checks `structuredContent` refused every JSON answer, and
the union was a `oneOf`.

A schema over `generateOptions.maxSchemaNodes` (default 25,000) is cut shallower. Up to 1.12.2 the default was 100,000
and a schema over it dropped its tool; set `maxSchemaNodes: 100000` for the deeper schemas back.

All generated tools together may hold 10,000,000 nodes, more for a document of over 1.7 million characters. Above it the
server stops at startup: choose the operations with `includeTags` or `includePaths`, or raise
`generateOptions.maxTotalSchemaNodes`.

The inputs of all tools together may have 250,000 parts (a schema, an object in one, or an item of a list such as
`enum`), where an input that several tools have counts once. A closed object (`additionalProperties: false`) counts again
for each `$ref` to it that has other properties beside it, and so does each name it takes from the schemas beside it. So
does a schema of `additionalProperties` for each name of `required` that `properties` lacks, and each name of such an
object for each pattern of `patternProperties`. Above it the
server stops at startup. The same option allows more, or fewer: a whole number up to 100,000,000.

The check of a call's arguments takes up to 800,000 steps of about 0.1 microseconds, where each part of the arguments
takes a step for every schema it is tried with. A larger call is refused before the check (`too much work to check`), and
the error names the argument that takes the most. Send fewer items at once, or raise `maxCheckSteps` (up to 10,000,000).
A union of more than about 19,500 branches that are not all constants is too large for any value by default: a warning at
startup names it.

## Format Resolution

Enrich generated tool schemas with concrete constraints from OpenAPI `format` values (uuid, date-time, email, int32, etc.):

```typescript
// Enable built-in format resolvers
OpenapiAdapter.init({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  generateOptions: {
    resolveFormats: true,
  },
});

// Add custom format resolvers (merged with built-ins when resolveFormats: true)
OpenapiAdapter.init({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  generateOptions: {
    resolveFormats: true,
    formatResolvers: {
      phone: (schema) => ({
        ...schema,
        pattern: '^\\+[1-9]\\d{1,14}$',
        description: 'E.164 phone number',
      }),
      currency: (schema) => ({
        ...schema,
        pattern: '^[A-Z]{3}$',
        description: 'ISO 4217 currency code',
      }),
    },
  },
});

// Custom resolvers only (no built-ins)
OpenapiAdapter.init({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  generateOptions: {
    formatResolvers: {
      phone: (schema) => ({ ...schema, pattern: '^\\+[1-9]\\d{1,14}$' }),
    },
  },
});
```

| Option            | Type                             | Default     | Description                                                                                  |
| ----------------- | -------------------------------- | ----------- | -------------------------------------------------------------------------------------------- |
| `resolveFormats`  | `boolean`                        | `false`     | Enable built-in format resolvers (uuid, date-time, email, int32, etc.)                       |
| `formatResolvers` | `Record<string, FormatResolver>` | `undefined` | Custom resolvers; merged with built-ins when `resolveFormats: true`, custom takes precedence |

## Spec Loading & $ref Resolution Security (SSRF)

> **Advisories: GHSA-v6ph-xcq9-qxxj, GHSA-65h7-9wrw-629c.** Loading a spec fetches
> attacker-influenceable URLs (the spec `url` and any external `$ref`s) — an SSRF
> vector. Hostname-string denylists are bypassable via DNS names that resolve to
> internal IPs (e.g. `http://127.0.0.1.nip.io/`), redirects, and IPv4-mapped IPv6.
> **Use `mcp-from-openapi` ≥ 2.5.0**, which resolves DNS and validates the
> _resolved IP_, guards the spec-URL fetch (not just `$ref`s), and re-validates
> every redirect hop.

FrontMCP's secure defaults:

- **External `$ref` resolution is disabled by default** — only internal `#/...`
  refs resolve; inline `spec:` is unaffected. Enable by listing a protocol in
  `loadOptions.refResolution.allowedProtocols`; the other options say only from
  where. A spec with external refs left
  unresolved logs one warning naming them.
- **Spec-URL redirects are not followed by default** — opt in with
  `loadOptions.followRedirects: true` (each hop is still re-validated).
- **Internal/private targets are blocked** for the spec `url` and `$ref`s alike
  (loopback, RFC 1918, CGNAT, link-local/cloud-metadata `169.254/16`, multicast,
  IPv6 ULA/link-local), and hostnames are **DNS-resolved** and re-checked.
- **`file://` is blocked** for `$ref`s (prevents local file reads). The spec
  `url` itself may name a local file (`./openapi.yaml`, an absolute path or a
  `file:` URL); a `$ref` to a file next to it needs
  `refResolution: { allowedProtocols: ['file'] }`, which allows any file the
  process can read, so set it only for a spec you trust.

### What a client reads when a call fails

A non-2xx answer from the API is an `isError` result whose text is `{ status, error, data }` as JSON and whose
`_meta` is `{ code: 'OPENAPI_UPSTREAM_ERROR', status, errorId, timestamp }` (`OpenApiUpstreamError`), so a client
reads the upstream HTTP status from `_meta.status`. An argument the request can't carry (`null` or an object inside a
list, an item that holds the separator of its list, a missing required parameter, a path parameter left unresolved) is
`INVALID_INPUT` with its message, which names the parameter and the operation and never the value. In 1.x the upstream
failure was `_meta.errorCode: 'OPENAPI_ERROR'`, and argument shape problems were masked as `TOOL_EXECUTION_ERROR` in
production (#1704).

### Tool-execution redirects (a separate phase)

The rules above cover _loading the spec_. **Calling** a generated tool is a different fetch,
and it never follows redirects either (**GHSA-qh67-4345-cw2q**): the adapter sets
`redirect: 'manual'` and refuses any 3xx -- and the status-0 `opaqueredirect` response browser
runtimes return instead -- with an `isError` result whose `_meta` is `{ code: 'OPENAPI_REDIRECT_NOT_FOLLOWED', status }`.

Following one would send the request to a destination the _upstream_ chose. Only `baseUrl` is
validated, and only for its scheme, so a 3xx is an unvalidated hop -- including to an internal
or cloud-metadata address. `fetch` also strips only `Authorization` and `Cookie` across
origins and **forwards custom headers**, which is exactly how this adapter injects API keys
(`security.headers`, `additionalHeaders`), so following would disclose the backend credential
to the redirect target.

If an operation legitimately redirects, point `baseUrl` at the final host instead.

Configure via `loadOptions.refResolution` (applies to the spec URL **and** `$ref`s):

```typescript
// DEFAULT: external $refs disabled, redirects not followed, internal targets blocked.
// (No config needed; shown for clarity.)
OpenapiAdapter.init({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  loadOptions: {
    refResolution: { allowedProtocols: [] },
  },
});

// Enable external $refs (public hosts only; internal targets stay blocked, DNS-validated)
OpenapiAdapter.init({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  loadOptions: {
    refResolution: { allowedProtocols: ['http', 'https'] },
  },
});

// Restrict the spec URL / $refs to specific hosts only
OpenapiAdapter.init({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  loadOptions: {
    refResolution: { allowedProtocols: ['http', 'https'], allowedHosts: ['schemas.example.com'] },
  },
});

// Local / internal development: allow loopback/private targets for the spec URL.
// External $refs stay off until allowedProtocols lists a protocol for them
OpenapiAdapter.init({
  name: 'local-api',
  url: 'http://localhost:3000/openapi.json',
  baseUrl: 'http://localhost:3000',
  loadOptions: {
    refResolution: { allowInternalIPs: true },
  },
});
```

These apply to **both** the spec-URL fetch and external `$ref` resolution (`mcp-from-openapi` ≥ 2.5.0):

| Option             | Type       | Default (FrontMCP) | Description                                                                                                                           |
| ------------------ | ---------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `allowedProtocols` | `string[]` | `[]`               | Protocols allowed for external `$ref` resolution. **FrontMCP defaults to `[]`** (external refs off); set `['http','https']` to enable |
| `allowedHosts`     | `string[]` | `undefined`        | When set, only the spec URL / `$ref` URLs to exactly these hosts are allowed (an IPv6 address embedding a listed IPv4 one is not)     |
| `blockedHosts`     | `string[]` | `undefined`        | Additional hostnames/IPs to block beyond the built-in internal-address list, however an address is written (IPv4-mapped, 6to4, ...)   |
| `allowInternalIPs` | `boolean`  | `false`            | Allow loopback/private/internal targets for the spec URL **and** `$ref`s (skips ranges + DNS recheck). Trusted/local only             |

> These options are for the documents that are read. The API that the tools call is named in `baseUrl`; with
> `baseUrl: ''` a server that the document names has to be at a public address, whatever `refResolution` allows.
>
> `followRedirects` (a `loadOptions` field, not `refResolution`) defaults to `false` in FrontMCP.

### Path parameters

A path parameter is percent-encoded into the operation's path template. A value equal to `.` or `..` would
otherwise be resolved as a dot segment when the URL is parsed (`/tickets/{id}/replies` with an `id` of `..` is
`/replies`), so the call fails with `INVALID_PATH_PARAMETER` (`Path parameter 'id' of operation '…' cannot be '.' or '..'`)
and nothing is sent. An empty value would drop its segment (`/tickets//replies`, or `/users/` for `/users/{id}`), so
it fails the same way (`Path parameter 'id' of operation '…' cannot be empty`); up to 1.13 it was sent. The built URL must also stay under the base URL's path plus the template's literal prefix;
one that doesn't (for example two adjacent parameters that together form `..`) fails the same way. Values that
merely contain dots or encoded dots (`v1.2`, `...`, `%2e%2e`, `..%2Fadmin`) are encoded and sent as before.

Since 2.0 a value that starts with `;`, `.;` or `..;` is refused the same way (`… cannot start with ';', '.;' or '..;'`): give it
without that start. For an API that takes matrix parameters, `style: matrix` in the document writes the `;id=` (`/;id=7`).
A path where only `.` or `..` stands before such a parameter in its segment (`/f/.{id}`) isn't supported, since every
value gives such a start (`/f/.;id=7`): leave the operation out with `generateOptions.excludeOperations`, and call it
from a tool of your own. `/f/v1.{id}` works.
A `;` after anything else (`a;b`) is sent as `%3B`.

A path value cannot contain a slash or a backslash (`Path parameter 'id' of operation '…' cannot contain '/' or '\'`,
the same `INVALID_PATH_PARAMETER`; earlier releases sent it as `%2F` or `%5C`). This holds for the text a value is
sent as: a `default` of the spec, or the JSON text of a parameter with a JSON media type. For an API
whose ids contain a slash (GitLab's `group/project`, a scoped npm name), set `allowPathSlashes: true` on that adapter:

```typescript
OpenapiAdapter.init({
  name: 'gitlab',
  baseUrl: 'https://gitlab.com/api/v4',
  url: './openapi/gitlab.json',
  allowPathSlashes: true, // { id: 'group/project' } is sent as /projects/group%2Fproject
});
```

With it a `/` is sent as `%2F`. A `\` stays refused, and so does a value with a segment between its slashes that is empty,
`.` or `..`, or starts with `;`, `.;` or `..;` (`a//b`, `a/../b`, also written `%2e` or `%3b`). Query, header, cookie and body values may contain slashes either way.

The same request builder runs the operations of `@frontmcp/plugin-skilled-openapi`, where the refusal reads
`request build failed: Path parameter …` and the option is `outbound.allowPathSlashes`. `useApiClient` of
`@frontmcp/react` refuses the same values and takes `allowPathSlashes` too.

### Requests

A request is built with `buildHttpRequest()` of `mcp-from-openapi`, as the OpenAPI document describes it: each parameter
by its `style` and `explode`, and the body in the media type of the operation.

| In       | `style`            | `explode`         | `['a', 'b']`   | `{ role: 'admin', size: 1 }`  |
| -------- | ------------------ | ----------------- | -------------- | ----------------------------- |
| `path`   | `simple` (default) | `false` (default) | `a,b`          | `role,admin,size,1`           |
| `path`   | `simple`           | `true`            | `a,b`          | `role=admin,size=1`           |
| `path`   | `label`            | `false`           | `.a,b`         | `.role,admin,size,1`          |
| `path`   | `label`            | `true`            | `.a.b`         | `.role=admin.size=1`          |
| `path`   | `matrix`           | `false`           | `;ids=a,b`     | `;ids=role,admin,size,1`      |
| `path`   | `matrix`           | `true`            | `;ids=a;ids=b` | `;role=admin;size=1`          |
| `query`  | `form` (default)   | `true` (default)  | `ids=a&ids=b`  | `role=admin&size=1`           |
| `query`  | `form`             | `false`           | `ids=a,b`      | `ids=role,admin,size,1`       |
| `query`  | `spaceDelimited`   | `false`           | `ids=a b`      | `ids=role admin size 1`       |
| `query`  | `pipeDelimited`    | `false`           | `ids=a\|b`     | `ids=role\|admin\|size\|1`    |
| `query`  | `deepObject`       | `true`            | `ids=a&ids=b`  | `ids[role]=admin&ids[size]=1` |
| `header` | `simple` (default) | `false` (default) | `a,b`          | `role,admin,size,1`           |
| `header` | `simple`           | `true`            | `a,b`          | `role=admin,size=1`           |
| `cookie` | `form` (default)   |                   | `ids=a,b`      | refused                       |
| `cookie` | `cookie` (OAS 3.2) | `true` (default)  | `ids=a; ids=b` | `role=admin; size=1`          |

The query values are shown before percent-encoding: a space is sent as `%20`, a pipe as `%7C` and the brackets of
`deepObject` as `%5B` and `%5D`. The commas that join values stay as they are, and so do `/`, `?`, `:` and `@` in a value with `allowReserved: true`. A
`deepObject` value can hold objects and lists (`ids[page][size]=5`); any other item or property that is itself a list or
an object is refused. An empty list of a query parameter that is not exploded is left out, and so is an empty object with
`spaceDelimited` or `pipeDelimited`. A cookie value is percent-encoded, except with `style: cookie`, where a value that
needs it has to be percent-encoded already.

A parameter defined with `content` is sent in its media type: a JSON type as JSON, `application/x-www-form-urlencoded` as
a form, and any other as the text it is, so its value can't be a list or an object. An OAS 3.2 parameter with
`in: querystring` is the whole query.

The body is sent in the media type the operation declares, which is its `content-type` too:

| Media type                          | Sent as                                                            |
| ----------------------------------- | ------------------------------------------------------------------ |
| `application/json`, `+json` types   | JSON                                                               |
| `application/x-www-form-urlencoded` | A form: a list repeats its field, an object is JSON                |
| `multipart/form-data`               | One part for each field and each item of a list: an object is JSON |
| any other                           | The text a body that is one string has, or the JSON of an object   |

A range (`*/*`, `application/*`, `application/*+json`) names no type to send: the body is sent as `application/json`, a
text as `text/plain` where the range takes it, and a binary body in the type of its `Blob` or `File`, else as
`application/octet-stream`. Declare the one type the API takes where that is another. A `GET` or `HEAD` operation sends no
body when the call gives none of its fields.

An Encoding Object sets the `contentType`, or the `style` and `explode`, of a field of a form. A field that is `null` is
left out of a form, and a line break in a part of a multipart body is sent as CRLF. The adapter sends a file when
`bodyMapper` or an `inputTransforms` entry returns a `Blob`, a `File`, a `Uint8Array` or an `ArrayBuffer` for the field of
a multipart body, or a list of them, which is one part for each, also where its Encoding Object has a `style`; a value
from the model is always sent as text.
`maxRequestSize` counts the bytes that are sent, with the boundaries and files of a multipart body.

`bodyMapper` gets the body before it is written: an object of its fields, or the list or text that is the whole body. It
is called when the call has a body, with `{}` when a required body has none of its fields. It returns the changed body, a
`URLSearchParams` or a `FormData` that is the whole form, the bytes of a body that is no form and no JSON, or `undefined`
for no body; `null` is a body in JSON only. An API that takes JSON where its document says a form gets JSON once the
document says `application/json`.

What the API reads has to be what the parameter was given, so these calls fail with `INVALID_INPUT` and send nothing:

- an exploded object with a property named like another parameter of the operation in the same place, like a property
  another exploded object declares, or like a credential
  (`Query parameter 'filter' cannot have a property that is sent as part of query parameter 'tenant'`). This holds for a
  query, for cookies, for `matrix` path parameters and for the fields of a form. `Tenant`, `tenant[]`, `tenant[id]` and
  `tenant.id` count as `tenant`, since some APIs read them so; `page[size]` beside a parameter `page[number]`, and
  `filter[created][gte]` beside `filter[created][lte]`, are two names and are sent;
- an exploded or `deepObject` object, or a body or a parameter that is one form, with a property its schema doesn't
  declare and some APIs read as another of its properties, such as `Status` where the schema names `status`
  (`Query parameter 'filter' cannot have a property 'Status', which some APIs read as its property 'status'`);
- a property the schema doesn't declare whose name isn't a text or a text with parts in brackets, such as `[size]`
  (`Query parameter 'filter' cannot have a property named '[size]': a name is a text such as 'size' or 'page[size]'`).
  A name the schema declares is sent as it is;
- an item, a property name or a value that holds the separator it is joined with
  (`Query parameter 'ids' joins its values with ',', so none of them can contain it`): declare
  `explode: true` for lists in a query whose items hold commas. A text for a parameter that takes a list or an object
  too, and is not exploded, can't hold the separator either: send `ids: ['a', 'b']`, not `ids: 'a,b'`. A `default` of the
  spec is sent as it is;
- an item, a property name or a value in a header with a `"` that is not closed, which a reader of quoted strings
  continues with the next one: `'"a"'` is sent, `'"a'` is not;
- a `;` in a `matrix` parameter, exploded or not, since the next matrix parameter begins there;
- a `deepObject` property whose name holds `[` or `]`, and an object nested deeper than 30 levels;
- an object of a `deepObject` parameter whose name is a part of another one the call gives: `page[number]` beside `page`;
- a text with half of a surrogate pair, which has no UTF-8 form.

A header value with a control character, a character above `U+00FF`, or a space at its beginning or end fails with
`INVALID_HEADER_VALUE`. A header or cookie parameter named like a credential the call has fails the call, and so does a
cookie parameter named like a cookie in a credential for the header `Cookie`.

`buildRequest(tool, input, security, baseUrl, options?)` of `@frontmcp/adapter-openapi` builds the same request in your own code
and returns `{ url, method, headers, body, rawBody }`: `body` is ready for `fetch`, and `rawBody` is the value it was
written from.

The operations of `@frontmcp/plugin-skilled-openapi` are sent the same way: `compileSkilledBundleFromOpenApi` keeps each
parameter's `style`, `explode` and media type in the operation's `mapper`. It loads the document with the adapter's
defaults: pass its `refResolution` option for a document with external `$ref`s.

Up to 1.15 every body was sent as JSON, a path, header or cookie parameter took a single value, a query was escaped as a
form is (`+` for a space, `%5B` for a bracket), and `buildRequest()` returned the body as an object.

## Load Options

Configure how the OpenAPI spec is loaded:

```typescript
OpenapiAdapter.init({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',
  loadOptions: {
    headers: { authorization: `Bearer ${process.env.SPEC_ACCESS_TOKEN}` },
    timeout: 10000,
    validate: true,
    dereference: true,
    overlays: curationOverlay, // OpenAPI Overlay 1.0 document(s), applied before validation
    secureDefaults: true, // no redirects, no external $refs (FrontMCP's defaults already are)
  },
});
```

Every `mcp-from-openapi` load option reaches the loader; up to 1.9.1 `overlays` and `secureDefaults` were dropped.

`validate: false` makes tools from a document that fails the check (`Invalid OpenAPI document: …`); the narrower way is an
overlay that corrects the one place, as the rest of the document is still checked, such as
`overlays: { overlay: '1.0.0', actions: [{ target: "$.paths['/keys/{id}'].get.parameters[0]", update: { required: true } }] }`
for a path parameter without `required: true`.

## Common Patterns

| Pattern              | Correct                                                                                                         | Incorrect                                                                                                           | Why                                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Adapter registration | `OpenapiAdapter.init({ ... })` in `adapters` array                                                              | Placing adapter in `plugins` array                                                                                  | Adapters go in `adapters`, not `plugins`                                                                |
| Tool naming          | Call a tool by its `operationId`, or by the name `tools/list` gives it                                          | Expecting `petstore.listPets` for every tool                                                                        | The adapter's `name` is put in front only when two tools have the same name                             |
| Auth configuration   | `staticAuth: { jwt: process.env.API_TOKEN! }`                                                                   | Hardcoding secrets: `staticAuth: { jwt: 'sk-xxx' }`                                                                 | Always use environment variables                                                                        |
| Spec source          | Use `url` for hosted specs or `spec` for inline                                                                 | Using both `url` and `spec` simultaneously                                                                          | Only one source; `spec` takes precedence                                                                |
| Multiple APIs        | Separate `OpenapiAdapter.init()` with unique `name` values                                                      | Same `name` for different adapters                                                                                  | Duplicate names cause tool collisions                                                                   |
| Spec/$ref SSRF       | Keep secure defaults (external refs off, redirects off, internal targets blocked) on `mcp-from-openapi` ≥ 2.5.0 | Setting `allowInternalIPs: true` in production; forwarding untrusted spec URLs without an `allowedHosts` allow-list | Defaults protect against SSRF (incl. DNS-name-to-internal); the spec **poller inherits the same guard** |
| Format resolution    | `generateOptions: { resolveFormats: true }`                                                                     | Writing manual patterns for standard formats                                                                        | Built-in resolvers handle uuid, date-time, etc.                                                         |

## Verification Checklist

### Configuration

- [ ] `@frontmcp/adapter-openapi` is installed
- [ ] `OpenapiAdapter.init()` is in the `adapters` array of `@App`
- [ ] Adapter has a unique `name` for tool namespacing
- [ ] `url` points to a valid, reachable OpenAPI JSON/YAML endpoint (or `spec` is inline)

### Runtime

- [ ] Generated tools appear in `tools/list` under their `operationId`
- [ ] Auth headers are sent correctly on API calls
- [ ] Spec polling refreshes tool definitions at the configured interval
- [ ] Invalid spec URL produces a clear startup error

### Production

- [ ] API tokens and secrets are loaded from environment variables
- [ ] Polling interval is appropriate for the API's update frequency
- [ ] Multiple adapter registrations use distinct names
- [ ] $ref resolution defaults are appropriate (or explicitly configured)

## Troubleshooting

| Problem                                                      | Cause                                                                    | Solution                                                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| No tools generated from spec                                 | Spec URL returns non-OpenAPI content or is unreachable                   | Verify URL returns valid OpenAPI 3.x JSON; check network access                                           |
| Authentication errors on API calls                           | Wrong auth config or missing credentials                                 | Configure `staticAuth`, `securityResolver`, `authProviderMapper`, or `additionalHeaders`; verify env vars |
| Duplicate tool name error                                    | Two adapters with the same `name`                                        | Give each adapter a unique `name`                                                                         |
| Stale tools after API update                                 | Spec polling not configured                                              | Add `polling: { intervalMs: 300000 }`                                                                     |
| External $refs not resolving                                 | External refs are **disabled by default** in FrontMCP                    | Set `loadOptions.refResolution.allowedProtocols: ['http','https']` (add `allowedHosts` to restrict)       |
| Spec URL / $ref to internal host blocked                     | Target is loopback/private, or a DNS name resolving to one (SSRF guard)  | Use `refResolution.allowInternalIPs: true` only in trusted/local environments                             |
| Polling never updates from an internal/localhost spec server | The poll re-fetch is SSRF-guarded and blocks internal targets by default | Set `loadOptions.refResolution.allowInternalIPs: true` (trusted/local only)                               |
| Spec URL redirect not followed                               | `followRedirects` defaults to `false`                                    | Set `loadOptions.followRedirects: true` (each hop is re-validated on `mcp-from-openapi` ≥ 2.5.0)          |
| TypeScript error importing adapter                           | Wrong import path                                                        | Import from `@frontmcp/adapter-openapi`                                                                   |

## Examples

| Example                                                                                                           | Level        | Description                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`basic-openapi-adapter`](../examples/openapi-adapter/basic-openapi-adapter.md)                                   | Basic        | Demonstrates converting an OpenAPI specification into MCP tools automatically using `OpenapiAdapter` with minimal configuration.                                |
| [`authenticated-adapter-with-polling`](../examples/openapi-adapter/authenticated-adapter-with-polling.md)         | Intermediate | Demonstrates configuring authentication (API key and bearer token) and automatic spec polling for OpenAPI adapters.                                             |
| [`format-resolution-and-custom-resolvers`](../examples/openapi-adapter/format-resolution-and-custom-resolvers.md) | Intermediate | Demonstrates using built-in and custom format resolvers to enrich tool input schemas with concrete constraints from OpenAPI format values.                      |
| [`ref-security-and-filtering`](../examples/openapi-adapter/ref-security-and-filtering.md)                         | Intermediate | Demonstrates configuring $ref / spec-URL resolution security to prevent SSRF attacks (GHSA-65h7-9wrw-629c) and filtering which API operations become MCP tools. |
| [`multi-api-hub-with-inline-spec`](../examples/openapi-adapter/multi-api-hub-with-inline-spec.md)                 | Advanced     | Demonstrates registering multiple OpenAPI adapters from different APIs in a single app, including one with an inline spec definition instead of a remote URL.   |

> See all examples in [`examples/openapi-adapter/`](../examples/openapi-adapter/)

## Reference

- [OpenAPI Adapter Documentation](https://frontmcp.dev/reference/adapters/openapi)
- Related skills: `official-adapters`, `create-adapter`, `create-tool`
