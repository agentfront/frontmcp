# @frontmcp/adapter-openapi

The OpenAPI adapter for FrontMCP servers. `OpenapiAdapter` reads an OpenAPI 3 description of a REST API when the server starts and gives your app one tool per operation, so you can put an API you already have in front of a model without writing a tool for each endpoint.

[![npm](https://img.shields.io/npm/v/@frontmcp/adapter-openapi.svg)](https://www.npmjs.com/package/@frontmcp/adapter-openapi) [![License](https://img.shields.io/npm/l/@frontmcp/adapter-openapi.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Install

```bash
npm install @frontmcp/adapter-openapi @frontmcp/sdk
```

Use it in a FrontMCP app: it depends on `@frontmcp/sdk`, so keep the two at the same version. It needs Node.js 24 or later.

## Usage

List the result of `OpenapiAdapter.init()` in an app's `adapters`:

```ts
import { OpenapiAdapter } from '@frontmcp/adapter-openapi';
import { App } from '@frontmcp/sdk';

@App({
  id: 'petstore',
  name: 'Pet Store',
  adapters: [
    OpenapiAdapter.init({
      name: 'petstore',
      url: 'https://petstore3.swagger.io/api/v3/openapi.json',
      baseUrl: 'https://petstore3.swagger.io/api/v3',
    }),
  ],
})
export class PetStoreApp {}
```

[`examples/basic`](https://github.com/agentfront/frontmcp/tree/main/adapters/adapter-openapi/examples/basic) is a small
server you can run, with an API of its own, a key from the environment, and a test.

Each tool checks its arguments against the operation's parameters and body schema before it sends the request.

Parsing the spec, generating the tools and building the requests is done by [`mcp-from-openapi`](https://www.npmjs.com/package/mcp-from-openapi). A request follows the document: each parameter's `style` and `explode`, and the media type of the body (JSON, a form, `multipart/form-data`, text).

### From `@frontmcp/adapters`

[`@frontmcp/adapters`](https://www.npmjs.com/package/@frontmcp/adapters) is deprecated. It still installs this package and re-exports it: `@frontmcp/adapters` and `@frontmcp/adapters/openapi` give the same `OpenapiAdapter`, not a copy of it. Import it from `@frontmcp/adapter-openapi` instead; nothing else changes.

`@frontmcp/adapter-openapi/output-schema` exports one function, `outputSchemaOf(tool)`, without the adapter: `@frontmcp/skill-bundles` uses it.

`@frontmcp/adapter-openapi/document-loader` loads an OpenAPI document as the adapter does, without the adapter: `loadDocument(document, options)`, `loadDocumentFromUrl()` and `loadDocumentFromFile()` give the generator of `mcp-from-openapi`. By default they follow no redirect and read no other document that a `$ref` names; `followRedirects` and `refResolution` change that.

## Options

| Option                   | Default         | Description                                                                                                                                           |
| ------------------------ | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                   | Required        | Names the adapter. It must be unique in the process, and prefixes a tool whose name clashes with another tool's.                                      |
| `baseUrl`                | Required        | Where the API is, without a `#`. Every request goes there: the `servers` of the document are not used. [An empty text](#without-a-baseurl) uses them. |
| `spec` or `url`          | Required        | The document as an object, or where to read it when the server starts: an `http:` or `https:` URL, or a local file.                                   |
| `loadOptions`            | See below       | How the document is loaded: validation, `$ref`s, headers, timeout, redirects and which hosts are allowed.                                             |
| `generateOptions`        | See below       | Which operations become tools, their names and how large a schema can be.                                                                             |
| `polling`                | Off             | `{ enabled: true }` reads the `url` again every `intervalMs` and rebuilds the tools when it changed.                                                  |
| `staticAuth`             | None            | One credential for every caller.                                                                                                                      |
| `authProviderMapper`     | None            | A function per security scheme that returns the credential of the call.                                                                               |
| `securityResolver`       | None            | A function that returns the credentials of a call to a tool.                                                                                          |
| `securitySchemesInInput` | None            | The security schemes whose credential is an argument of the tool.                                                                                     |
| `passthroughCallerToken` | `false`         | Sends the MCP client's own token to operations with an HTTP bearer scheme.                                                                            |
| `additionalHeaders`      | None            | Headers sent with every request.                                                                                                                      |
| `headersMapper`          | None            | Changes the headers of a request from the context of its call.                                                                                        |
| `bodyMapper`             | None            | Changes the body of a request from the context of its call.                                                                                           |
| `inputTransforms`        | None            | Takes arguments away from the model and fills them in on the server.                                                                                  |
| `toolTransforms`         | None            | Changes names, descriptions, annotations, tags and visibility of tools.                                                                               |
| `schemaTransforms`       | None            | Changes input and output schemas.                                                                                                                     |
| `descriptionMode`        | `'summaryOnly'` | Which texts of an operation make the tool's description.                                                                                              |
| `outputSchema`           | `'definition'`  | `mode` puts the output schema in the tool's definition, in its description, or in both.                                                               |
| `dataTransforms`         | None            | Changes the answer of the API before the tool returns it, and output schemas and descriptions.                                                        |
| `requestTimeoutMs`       | `30000`         | How long one request to the API can take.                                                                                                             |
| `maxRequestSize`         | 10 MB           | The largest request body, in bytes. A larger one is not sent.                                                                                         |
| `maxResponseSize`        | 10 MB           | The largest answer, in bytes. Reading stops there and the call fails.                                                                                 |
| `maxCheckSteps`          | `800000`        | The most work that the check of a call's arguments can take. See [Limits](#limits).                                                                   |
| `allowPathSlashes`       | `false`         | Accepts a `/` in a path parameter and sends it as `%2F`.                                                                                              |
| `logger`                 | The SDK's       | Where the adapter writes its log lines.                                                                                                               |

### Basic Options

```typescript
const adapter = new OpenapiAdapter({
  // Required
  name: 'my-api', // Adapter name (used for tool prefixing)
  baseUrl: 'https://api.example.com', // API base URL

  // One of:
  url: 'https://api.example.com/openapi.json', // OpenAPI spec URL
  // OR
  spec: openapiDocument, // OpenAPI spec object

  // Optional
  additionalHeaders: {
    // Static headers for all requests
    'User-Agent': 'FrontMCP/1.0',
  },
});
```

### Without a `baseUrl`

With `baseUrl: ''` each request goes to the server that the document names for its operation. The author of the document chooses it, so:

- It has to be at a public address. For an API inside your network, name it in `baseUrl`. `loadOptions.refResolution` is for the documents that are read, not for the servers: `allowInternalIPs` and `allowedHosts` change nothing here, and a host in `blockedHosts` gets no request either.
- An adapter that adds something to a request (`staticAuth`, `authProviderMapper`, `securityResolver`, `passthroughCallerToken`, `additionalHeaders`, `headersMapper`, `inputTransforms`, `bodyMapper`, or credentials in the tool input) sends requests only to the origin of the document's own `url`. For a document with another server it does not start: set `baseUrl`.
- The default of a server variable is a text. A `{name}` in it is no variable.

### Load Options

Control how the OpenAPI spec is loaded:

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',

  loadOptions: {
    validate: true, // Validate OpenAPI spec (default: true)
    dereference: true, // Resolve $refs for flat schemas (default: true)
    headers: {
      // Headers for fetching spec
      Authorization: 'Bearer token',
    },
    timeout: 30000, // Request timeout in ms (default: 30000)
    followRedirects: false, // Follow spec-URL redirects (FrontMCP default: false — secure; each hop is re-validated on mcp-from-openapi >= 2.5.0)
    // SECURITY: external $ref resolution is DISABLED by default (SSRF). Opt in
    // and restrict via refResolution; allowInternalIPs / allowedHosts also gate
    // the spec-URL fetch. See "Spec Loading & $ref SSRF" under Security.
    // refResolution: { allowedProtocols: ['http', 'https'], allowedHosts: ['schemas.example.com'] },
  },
});
```

`validate: false` makes tools from a document that fails the check (`Invalid OpenAPI document: …`); the narrower way is an
overlay that corrects the one place, as the rest of the document is still checked, such as
`overlays: { overlay: '1.0.0', actions: [{ target: "$.paths['/keys/{id}'].get.parameters[0]", update: { required: true } }] }`
for a path parameter without `required: true`.

### Generate Options

Control which tools are generated. With `includePaths` or `excludePaths`, a path that a server can read as another one
(`/users%2Fadmin`, `/users//admin`, a backslash) makes no tool, and a warning at startup names it: choose such an
operation with `includeOperations`, `includeTags` or `filterFn` instead. Every other path is compared as the document
writes it, with its percent-escapes decoded and without its query and fragment, so `/admin/`, `/admin;v=1` and `/Admin`
are other paths than `/admin`: for a document that is not your own, name what you want (`includePaths`,
`includeOperations`) rather than what you don't (`excludePaths`).

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',

  generateOptions: {
    // Filter operations (an operation must pass every filter set)
    includeOperations: ['getUser', 'createUser'], // Only these operations (an id that several have stands for none)
    excludeOperations: ['deleteUser'], // Exclude these operations
    includeTags: ['users'], // Only operations carrying one of these tags (excludeTags: the opposite)
    excludeMethods: ['delete'], // Drop these lower-case HTTP methods (includeMethods: keep only these)
    includePaths: ['/users/**'], // Only paths matching a glob (excludePaths: the opposite)
    readOnlyOnly: false, // Only operations annotated readOnlyHint: true (GET/HEAD/... by default)
    includeDeprecated: false, // Include deprecated ops (default: false)

    // Custom filter
    filterFn: (operation) => {
      return operation.tags?.includes('public') ?? false;
    },

    // Response handling
    preferredStatusCodes: [200, 201, 202, 204], // Preferred response codes
    includeAllResponses: true, // Include all response schemas (default: true)

    // A schema over this many nodes is cut shallower (default: 25,000; 100,000 up to 1.12.2, when its tool was dropped)
    maxSchemaNodes: 25000,

    // Security (see Authentication section)
    includeSecurityInInput: false, // Add auth to input schema: true for every scheme, or a list of scheme names (default: false)

    // Naming strategy
    namingStrategy: {
      toolNameGenerator: (path, method, operationId) => {
        return operationId || `${method}_${path.replace(/\//g, '_')}`;
      },
    },
  },
});
```

## Authentication

The examples read claims of your own from `ctx.authInfo.user`, such as `githubToken`. In TypeScript its type names the standard claims only, so cast it to the type of your claims.

### Forwarding the Caller's Token (opt-in)

By default the adapter never sends the MCP client's own token to the API: it was issued for your MCP server, and
forwarding it is token passthrough, which the MCP specification forbids. Without a credential source
(`authProviderMapper`, `securityResolver`, `staticAuth`), operations that require authentication fail. If the API is
meant to accept the same token (same issuer and audience), opt in with `passthroughCallerToken: true`:

```typescript
// OpenAPI spec with Bearer auth
{
  "components": {
    "securitySchemes": {
      "BearerAuth": {  // This name doesn't matter!
        "type": "http",
        "scheme": "bearer"
      }
    }
  },
  "security": [{ "BearerAuth": [] }]
}

// Adapter: forwards ctx.authInfo.token only because passthroughCallerToken is set
const adapter = new OpenapiAdapter({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',
  passthroughCallerToken: true,
});
```

The same option makes the caller's token the fallback when every `authProviderMapper` function returns `undefined`;
without it, nothing is sent for those schemes.

### Custom Headers (API Keys)

Add static authentication headers:

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',

  additionalHeaders: {
    'X-API-Key': process.env.API_KEY,
    'X-Client-ID': 'my-client-id',
  },
});
```

### Dynamic Headers from Auth Context

Map user session data to headers:

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',

  headersMapper: (ctx, headers) => {
    // Add tenant ID from session to header
    const user = ctx.authInfo.user as { tenantId?: string } | undefined;
    if (user?.tenantId) {
      headers.set('X-Tenant-ID', user.tenantId);
    }
    return headers;
  },
});
```

### Dynamic Body Mapping

Inject session data into request bodies:

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',

  bodyMapper: (ctx, body) => {
    // Add user ID to all request bodies
    return {
      ...body,
      userId: ctx.authInfo.user?.sub,
      createdBy: ctx.authInfo.user?.email,
    };
  },
});
```

A mapper gets the body before it is written in the operation's media type: an object of its fields, or the list or text
that is the whole body. What it returns is sent in that media type, so a mapper of a `multipart/form-data` operation adds
a file as a `Blob`, a `File`, a `Uint8Array` or an `ArrayBuffer`, and several files of one field as a list of them:

```typescript
bodyMapper: (ctx, body) => ({ ...body, avatar: new File([bytes], 'avatar.png', { type: 'image/png' }) }),
```

### Multiple Auth Providers

When you have multiple OAuth providers or different tools need different authentication, use one of these approaches:

#### Approach 1: Auth Provider Mapper (Recommended)

Map OpenAPI security scheme names to auth provider extractors:

```typescript
type Claims = { githubToken?: string; googleToken?: string; apiKey?: string; slackToken?: string };

const adapter = new OpenapiAdapter({
  name: 'multi-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',

  // Map security schemes to auth extractors
  authProviderMapper: {
    // GitHub OAuth security scheme
    GitHubAuth: (ctx) => (ctx.authInfo.user as Claims | undefined)?.githubToken,

    // Google OAuth security scheme
    GoogleAuth: (ctx) => (ctx.authInfo.user as Claims | undefined)?.googleToken,

    // API Key security scheme
    ApiKeyAuth: (ctx) => (ctx.authInfo.user as Claims | undefined)?.apiKey,

    // Slack OAuth security scheme
    SlackAuth: (ctx) => (ctx.authInfo.user as Claims | undefined)?.slackToken,
  },
});
```

**How it works:**

- Each tool uses security schemes defined in your OpenAPI spec
- The adapter looks up the scheme name in `authProviderMapper`
- It calls the corresponding extractor to get the token from `ctx.authInfo.user`
- Different tools automatically use different tokens based on their security requirements
- **Note:** Empty string tokens throw a descriptive error. Return `undefined` if no token is available.

#### Approach 2: Custom Security Resolver

For complex logic, provide a custom resolver per tool:

```typescript
type Claims = { githubToken?: string; googleToken?: string; stripeApiKey?: string };

const adapter = new OpenapiAdapter({
  name: 'multi-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',

  securityResolver: (tool, ctx) => {
    const user = ctx.authInfo.user as Claims | undefined;

    // Route by tool name prefix
    if (tool.name.startsWith('github_')) {
      return {
        jwt: user?.githubToken,
      };
    }

    if (tool.name.startsWith('google_')) {
      return {
        jwt: user?.googleToken,
      };
    }

    if (tool.name.startsWith('stripe_')) {
      return {
        apiKey: user?.stripeApiKey,
      };
    }

    // No credential for other tools. Don't return `ctx.authInfo.token`: it was issued for this
    // MCP server, not for the API (token passthrough).
    return {};
  },
});
```

#### Approach 3: Static Auth (Server-to-Server)

For server-to-server APIs with static credentials:

```typescript
const adapter = new OpenapiAdapter({
  name: 'internal-api',
  url: 'https://internal.example.com/openapi.json',
  baseUrl: 'https://internal.example.com',

  // Use static auth instead of dynamic context
  staticAuth: {
    jwt: process.env.INTERNAL_API_JWT,
    apiKey: process.env.INTERNAL_API_KEY,
  },
});
```

`apiKey` fills an operation with one API key scheme. Where an operation has several, also in different alternatives, give each key under the header, query parameter or cookie it is sent in, as the document writes it: `apiKeys: { 'X-App-Key': appKey, 'X-Org-Key': orgKey }`.

#### Approach 4: Hybrid Authentication (Per-Scheme Control)

When you need some security schemes to be provided by the user in tool inputs while others are resolved from context (session/headers), use `securitySchemesInInput`:

```typescript
// OpenAPI spec with multiple security schemes
{
  "components": {
    "securitySchemes": {
      "BearerAuth": {
        "type": "http",
        "scheme": "bearer",
        "description": "User's OAuth token"
      },
      "ApiKeyAuth": {
        "type": "apiKey",
        "in": "header",
        "name": "X-API-Key",
        "description": "Server API key"
      }
    }
  },
  "paths": {
    "/data": {
      "get": {
        "security": [
          { "BearerAuth": [], "ApiKeyAuth": [] }
        ]
      }
    }
  }
}

// Adapter configuration
type Claims = { apiKey?: string };

const adapter = new OpenapiAdapter({
  name: 'hybrid-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',

  // Only these schemes appear in tool input schema (user provides)
  securitySchemesInInput: ['BearerAuth'],

  // Other schemes (ApiKeyAuth) resolved from context
  authProviderMapper: {
    ApiKeyAuth: (ctx) => (ctx.authInfo.user as Claims | undefined)?.apiKey,
  },
});
```

**How it works:**

- `securitySchemesInInput: ['BearerAuth']` - Only `BearerAuth` appears in the tool's input schema
- User provides the Bearer token when calling the tool
- `ApiKeyAuth` is automatically resolved from `authProviderMapper` (not visible to user)
- This is useful when:
  - Some credentials are user-specific (OAuth tokens) and must be provided per-call
  - Other credentials are server-side secrets (API keys) managed by your application

**Use cases:**

1. **Multi-tenant with user OAuth**: Server API key for tenant access + user OAuth token for identity
2. **Third-party integrations**: Your API key for rate limiting + user's token for their data
3. **Hybrid auth flows**: Some endpoints need user tokens, others use service accounts

### Auth Resolution Priority

The adapter resolves authentication in this order:

1. **Custom `securityResolver`** (highest priority) - Full control per tool
2. **`authProviderMapper`** with `securitySchemesInInput` - Hybrid: some from input, some from context
3. **`authProviderMapper`** - Map security schemes to auth providers
4. **`staticAuth`** - Static credentials; with an `authProviderMapper`, fills what the operation still needs (a mapped value wins)
5. **`passthroughCallerToken: true`** - Uses `ctx.authInfo.token` when nothing above supplied a credential (off by default: no credentials are sent). Never reached when `staticAuth` is set. It fills only HTTP bearer schemes: it also covers such a scheme when it has no `authProviderMapper` entry (otherwise refused at startup, unless `additionalHeaders` carries its credential or `headersMapper` may set it for a header or cookie scheme), never an API key, basic, OAuth2 or OpenID Connect scheme. An operation is called only with every credential that it needs, or that one of its alternatives needs, from any of these, the tool input, `additionalHeaders` or `headersMapper`. A tool-input credential is used for a scheme only when none of the others supplies one: the model chooses it

With `authProviderMapper`, an operation with alternatives gets the credential of one alternative. For an API that needs an
app key with every request, set it in `additionalHeaders`. They are added after the credentials: one with the name of a
credential's header replaces the credential. A `headersMapper` runs after both. Where a request lacks a credential,
also one that the mapper took out, it runs again for the request of the next alternative. Where a function of
`authProviderMapper` returned a credential, only the first complete alternative is tried, or a request whose credentials
all come from the mapper. Where no alternative is complete, each one that has a credential is tried, and the mapper can
complete it, also one with a credential of `staticAuth`. That ends where the mapper takes out a value of
`authProviderMapper`, or replaces it with one of another form.
A header that these two set counts as a credential only in the form its scheme names, such as `Bearer …` for a bearer
scheme. For an API that takes `token …` there, make the scheme an API key with an overlay (`loadOptions.overlays`):
`{ target: '$.components.securitySchemes.BearerAuth', update: { type: 'apiKey', in: 'header', name: 'Authorization' } }`.
The credential is then the whole text, also where `authProviderMapper` returns it.
Where an operation has alternatives, only what `staticAuth` has for the chosen one is sent, also of the cookies that the
schemes of the operation name.
Cookies in `staticAuth.cookies` that no security scheme of the document names go out with every request, also beside the
credential of a caller, except one whose name a returned `Cookie` header already has. Keep the session cookie of an
account out of them unless a cookie scheme names it.

**Note:** When using `securitySchemesInInput`, only the specified schemes appear in the tool's input schema. All other schemes must have mappings in `authProviderMapper` or will use the default resolution.

`generateOptions.includeSecurityInInput` also takes a list of scheme names (`includeSecurityInInput: ['BearerAuth']`), which works the same way: the named schemes are in the input and their values are sent, and the others still need a credential source.

## Several callers

The tools are the same for every caller: they are made once from the document, and again when `polling` finds a change. The adapter keeps nothing of a call: no arguments, credentials or answers.

Whose account a request uses depends on where its credential comes from:

- `staticAuth` and `additionalHeaders` are the server's own. Every caller who can call the tool uses that account, a caller with no identity too.
- An answer of the API that repeats a credential the server added to the request, in its data or in an error, has `[REDACTED]` there, after `postToolTransform`. That is a credential placed for a security scheme, or a header `additionalHeaders` or `headersMapper` set under a name of a credential (`authorization`, `cookie`, `x-api-key`, `x-auth-token`, ...), of 8 characters or more, also without the scheme word before it. It is found percent-encoded and with JSON or HTML escapes too, and not in another letter case, in base64 or hex, in bytes, or cut into two texts; a number that holds it becomes a text. With 8 or more backslashes in a row in the credential, a form that writes each of them with a backslash before it can be missed, or keep the last of them; as it is, the credential is found. Where an answer has `\ufffd` for some of the credential's characters outside ASCII and not for others, it is found while its length times 2 to the power of their number is at most 16,384, divided by the number of texts looked for together (4 for a `Basic` credential, its pair and its password among them); with `\ufffd` for all of them, or for none, it is always found. A credential in the tool input is the caller's and is left.
- `authProviderMapper`, `securityResolver`, `headersMapper`, `bodyMapper` and `inputTransforms` run for each call and get its context, so they can use the credential of `ctx.authInfo.user`.
- `passthroughCallerToken: true` sends the token the caller signed in to your server with.

When one is missing for a caller, the call fails with `Authentication required for tool '…'`, which names its scheme, and nothing is sent. An operation without a security scheme is sent for every caller.

## Real-World Examples

### Multi-Tenant SaaS API

```typescript
const adapter = new OpenapiAdapter({
  name: 'saas-api',
  url: 'https://api.saas.com/openapi.json',
  baseUrl: 'https://api.saas.com',

  // Inject tenant context
  headersMapper: (ctx, headers) => {
    const user = ctx.authInfo.user as { organizationId?: string } | undefined;
    if (user?.organizationId) {
      headers.set('X-Organization-ID', user.organizationId);
    }
    return headers;
  },

  // Filter to only public endpoints
  generateOptions: {
    filterFn: (operation) => {
      return !operation.tags?.includes('internal');
    },
  },
});
```

### GitHub API

```typescript
const adapter = new OpenapiAdapter({
  name: 'github',
  url: 'https://raw.githubusercontent.com/github/rest-api-description/main/descriptions/api.github.com/api.github.com.json',
  baseUrl: 'https://api.github.com',

  additionalHeaders: {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  },

  headersMapper: (ctx, headers) => {
    const user = ctx.authInfo.user as { githubToken?: string } | undefined;
    if (user?.githubToken) {
      headers.set('Authorization', `Bearer ${user.githubToken}`);
    }
    return headers;
  },
});
```

### Multi-Provider Integration Platform

When building a platform that integrates multiple third-party APIs:

```typescript
// OpenAPI spec with multiple security schemes
{
  "components": {
    "securitySchemes": {
      "GitHubOAuth": {
        "type": "http",
        "scheme": "bearer",
        "description": "GitHub OAuth token"
      },
      "SlackOAuth": {
        "type": "http",
        "scheme": "bearer",
        "description": "Slack OAuth token"
      },
      "StripeAuth": {
        "type": "apiKey",
        "in": "header",
        "name": "Authorization",
        "description": "Stripe secret key"
      }
    }
  },
  "paths": {
    "/github/repos": {
      "get": {
        "security": [{ "GitHubOAuth": [] }]
      }
    },
    "/slack/messages": {
      "post": {
        "security": [{ "SlackOAuth": [] }]
      }
    },
    "/stripe/customers": {
      "get": {
        "security": [{ "StripeAuth": [] }]
      }
    }
  }
}

// Adapter configuration
type Claims = {
  integrations?: { github?: { token?: string }; slack?: { token?: string }; stripe?: { apiKey?: string } };
};

const adapter = new OpenapiAdapter({
  name: 'integration-platform',
  url: 'https://platform.example.com/openapi.json',
  baseUrl: 'https://platform.example.com',

  // Map each security scheme to the right auth provider
  authProviderMapper: {
    // GitHub tools use GitHub OAuth token
    'GitHubOAuth': (ctx) => (ctx.authInfo.user as Claims | undefined)?.integrations?.github?.token,

    // Slack tools use Slack OAuth token
    'SlackOAuth': (ctx) => (ctx.authInfo.user as Claims | undefined)?.integrations?.slack?.token,

    // Stripe tools use Stripe API key
    'StripeAuth': (ctx) => (ctx.authInfo.user as Claims | undefined)?.integrations?.stripe?.apiKey,
  },
});
```

**Result:**

- `github_getRepos` tool → Uses GitHub token from `ctx.authInfo.user.integrations.github.token`
- `slack_postMessage` tool → Uses Slack token from `ctx.authInfo.user.integrations.slack.token`
- `stripe_getCustomers` tool → Uses Stripe key from `ctx.authInfo.user.integrations.stripe.apiKey`
- Each tool automatically gets the correct authentication!

## Input Schema Transforms

Hide inputs from the AI/users and inject values at request time. This is useful for tenant headers, correlation IDs, and
other server-side data that shouldn't be exposed to MCP clients.

An `inputKey` is the name of a parameter or of a top-level body field of the operation, or an input of the tool. The
injected value fills every parameter and top-level body field of that name, and the tool lists none of them. A name that
a parameter and the body both have is two inputs (`queryId` and `bodyId` for `id`), also when the body only lists it in
`required`: `inputKey: 'id'` fills both, and a line at startup names them; `inputKey: 'queryId'` fills that one.

- **A body that is one input**: an object body that takes properties it doesn't name (`additionalProperties`, `oneOf`)
  is one `body` input. Its top-level property of that name is filled where the document names it, and is never the
  caller's. The tool still lists it where it stands inside `oneOf`, `anyOf` or `allOf`: what the caller sends there is
  checked like any other argument, and then replaced. Where only some of the variants name it, the value is sent only
  when the call has the name (a line at startup names these places). A call that leaves out such a body or object sends
  one with the server's value, unless it's required, or the document requires another property in it or takes fewer
  properties than the server fills (`maxProperties`). The document's default for it is kept, without the names the
  server fills. When it has the name of a parameter beside the object, or a name that only another object there
  declares, no object is sent. When the call gives one of its names in another object, the default isn't sent; when the
  document requires the object, or the object requires that name, the call fails. A GET or HEAD request has no body.
- **An object whose properties are sent under their own names**: the same goes for it. An object in the query is sent
  this way by default (`style: form`, `explode: true`), and one in a form where its `encoding` says so (`style: form`).
  In a form that has a field of the name itself, a call that gives such an object the name too is refused.
- **An optional body whose fields are inputs**: when no parameter has the name of the field, the body is sent with the
  server's value also when the call gives none of its fields. A field that shares its name with a parameter is filled
  only when the call gives another field of the body, or the server has a value for each.
- **A value that is a list or an object** is sent only where the request can carry it. It is left out of an object whose
  properties are sent under their own names (one in brackets, `style: deepObject`, takes it), of an optional field of a
  form that can't hold it, such as a list of objects in one whose `encoding` has a `style`, and of an optional parameter
  that shares the name and can't hold it, such as an object in a cookie. `bodyMapper` gets no such field either. What
  the call sends under the name is dropped there all the same. A parameter or field the document requires is not listed
  either: when it can't hold the value, or the server has none, every call fails, also where the document has a default
  for it, and the error names it. Give that tool a `perTool` or `generator` transform for the one input the value is for
  (`bodyId`), and the required one stays an argument of the call.
- **A text that its place can't carry** makes the call fail, also where the parameter is optional: one with a line break
  in a header, or one with a space or a `;` in a cookie that is sent as it is (`style: cookie`). In a path that is any
  text a call can't give there either: an empty one, `.`, `..`, one that begins with `;` or contains a `/` or `\`, and
  for a `matrix` parameter one with a `;`. (1.15.10 leaves the text out of an optional header, and percent-encodes it in
  every cookie.)
- **Nested objects and lists**: a property of an object inside the body is another field, and the items of a body that is
  a list are not filled (a line at startup names them). Set these with `bodyMapper`.
- **Objects that take any name**: when the document doesn't name the property in one, what a call sends under the name
  is dropped, or replaced where the operation has the name in another place (a line at startup names these objects).
- **Names**: the names of headers are compared without case, as HTTP does. Names in the query, the path, a cookie and
  the body are exact: when an API reads the names in a JSON body without case, the document should name the field; other
  spellings of the name are still sent there, before the server's value. In an object that is sent as pairs (a query, a
  form or cookies), `ID` and `id[]` count as `id`.
- **Credentials**: a value injected for the input of a security scheme (`securitySchemesInInput`) goes to that credential
  alone. An optional parameter or body field of the same name is not listed, and not sent. One the document requires
  stays an argument of the call: `pathWorkspace` when the scheme `workspace`, the path `/w/{workspace}` and the body
  share the name. So does a field of an optional body whose fields are inputs (the tool doesn't know which of them the
  document requires). Lines at startup name both kinds. A `perTool` or `generator` transform for its own input
  (`pathWorkspace`) fills such a place, and `bodyMapper` a property of a body that is one input. In the adapter's other
  tools a `global` value for such an input fills the input of that very name and nothing else: other parameters and body
  fields of the name stay arguments of the call (a line at startup names them). A `perTool` or `generator` transform for
  the name fills them. Where a credential is sent as a query parameter or a cookie, a property of that name in an
  object whose properties are sent as parameters of the same kind is left out: the credential already has the name
  there. So is one whose name an API can read as that name (`api.key` beside `api_key`). A line at startup names the
  transforms for them. For a credential that only the resolver of a call names, the call fails, and the error names
  `inputTransforms`.
- **One place only**: for a value in one of the places, no entry for the name itself may apply to the tool. Give that
  tool a `perTool` or `generator` entry for the one input (`queryId`), and the others one for `id`, instead of a
  `global` entry. A body that is one input has no such choice: every entry for the name fills its property.
- **An object for a whole input**: an object injected for an object whose properties are sent under their own names
  can't have a property with the name of another parameter in the same place, of a credential the request sends there,
  or of a property that only another object there declares. Every call fails then, whatever its arguments are, and the
  error names `inputTransforms`. An object in brackets can't have any property where its own name can be read as the
  credential's (`all` beside `All`); a line at startup names it. A call for which two entries send the very same name in
  two objects fails too. The library refuses two parameters whose names a server may read as one, such as `id` beside an
  `id[]` that an entry fills in an object; the message then names the parameter, not the entry. A call that gives one of
  the object's names in another object is refused. Inject the value for that parameter (`limit`) instead of a property
  of the object.
- **`null` and `undefined`**: when `inject` returns `undefined`, or `null` for a property of an object, nothing is sent
  there, and what the call sends under the name is dropped all the same.

A `perTool` key is the name of a tool, in every option that has `perTool`. When several operations of the document share a
tool name, the first by path and method has it and the names of the others end in a hash, so what is set for the name
applies to that one only. A line at startup names them: give them an `operationId` of their own, in the document or in an
overlay (`loadOptions.overlays`), and use the name the tool gets from it as the key.

A value injected for any other key is not sent. The adapter warns at startup, once per tool and key, for a `perTool` or
`generator` transform whose key its tool doesn't have, and for a `global` transform whose key no tool has. The headers
the HTTP client or a proxy sets (`Authorization`, `Accept`, `Content-Type`, `Host`, `X-Forwarded-*`, `X-Real-IP`, ...) are not inputs (up to 1.12.2 a
transform could fill them): send such a header with `additionalHeaders` or `headersMapper`.

### Basic Usage

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  inputTransforms: {
    // Global transforms applied to ALL tools
    global: [
      {
        inputKey: 'X-Tenant-Id',
        inject: ({ ctx }) => (ctx.authInfo.user as { tenantId?: string } | undefined)?.tenantId,
      },
      { inputKey: 'X-Correlation-Id', inject: () => crypto.randomUUID() },
    ],
  },
});
```

### Per-Tool Transforms

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  inputTransforms: {
    perTool: {
      createUser: [{ inputKey: 'createdBy', inject: ({ ctx }) => ctx.authInfo.user?.email }],
      updateUser: [{ inputKey: 'modifiedBy', inject: ({ ctx }) => ctx.authInfo.user?.email }],
    },
  },
});
```

### Dynamic Transforms with Generator

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  inputTransforms: {
    generator: (tool) => {
      // Add correlation ID to all mutating operations
      if (['post', 'put', 'patch', 'delete'].includes(tool.metadata.method)) {
        return [{ inputKey: 'X-Request-Id', inject: () => crypto.randomUUID() }];
      }
      return [];
    },
  },
});
```

### Transform Context

The `inject` function receives a context object with:

- `ctx` - The context of the call: `ctx.authInfo`, `ctx.sessionId`, `ctx.traceId`
- `env` - Environment variables (`process.env`)
- `tool` - The OpenAPI tool being executed (access metadata, name, etc.)

## Tool Transforms

Customize generated tools with annotations, tags, descriptions, and more. Tool transforms can be applied globally,
per-tool, or dynamically using a generator function.

### Basic Usage

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  toolTransforms: {
    // Global transforms applied to ALL tools
    global: {
      annotations: { openWorldHint: true },
    },
  },
});
```

### Per-Tool Transforms

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  toolTransforms: {
    perTool: {
      createUser: {
        annotations: { destructiveHint: false },
        tags: ['user-management'],
      },
      deleteUser: {
        annotations: { destructiveHint: true },
        tags: ['user-management', 'dangerous'],
      },
    },
  },
});
```

### Dynamic Transforms with Generator

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  toolTransforms: {
    generator: (tool) => {
      // Auto-annotate based on HTTP method
      if (tool.metadata.method === 'get') {
        return { annotations: { readOnlyHint: true, destructiveHint: false } };
      }
      if (tool.metadata.method === 'delete') {
        return { annotations: { destructiveHint: true } };
      }
      return undefined;
    },
  },
});
```

### Available Transform Properties

| Property            | Type                 | Description                                  |
| ------------------- | -------------------- | -------------------------------------------- |
| `name`              | `string \| function` | Override or transform the tool name          |
| `description`       | `string \| function` | Override or transform the tool description   |
| `annotations`       | `ToolAnnotations`    | MCP tool behavior hints                      |
| `tags`              | `string[]`           | Categorization tags                          |
| `examples`          | `ToolExample[]`      | Usage examples                               |
| `hideFromDiscovery` | `boolean`            | Hide tool from listing (can still be called) |
| `ui`                | `ToolUIConfig`       | UI configuration for tool forms              |

### Tool Annotations

```typescript
annotations: {
  title: 'Human-readable title',
  readOnlyHint: true,      // Tool doesn't modify state
  destructiveHint: false,  // Tool doesn't delete data
  idempotentHint: true,    // Repeated calls have same effect
  openWorldHint: true,     // Tool interacts with external systems
}
```

## Output Transforms

Transform output schemas and response data before they're returned to MCP clients. Output transforms provide a final
transformation layer that runs after all other transforms (description mode, tool transforms, input transforms).

### Output Schema Description Mode

Add the output schema to tool descriptions automatically, making it easier for AI models to understand what the tool
returns:

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  outputSchema: {
    mode: 'both', // or 'definition' (default), 'description'
    descriptionFormat: 'summary', // (default) or 'jsonSchema'
  },
});
```

| `mode`          | Where the output schema is                  |
| --------------- | ------------------------------------------- |
| `'definition'`  | In the tool's `outputSchema` only (default) |
| `'description'` | In the description only                     |
| `'both'`        | In both                                     |

| `descriptionFormat` | What is added to the description                                          |
| ------------------- | ------------------------------------------------------------------------- |
| `'summary'`         | `## Returns` and a line per property: `- **id**: string (required) - ...` |
| `'jsonSchema'`      | `## Output Schema` and the JSON Schema as a code block                    |

#### Custom Schema Formatter

Write the text yourself. The function can be async:

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  outputSchema: {
    mode: 'both',
    descriptionFormatter: (schema) =>
      `\n\nReturns a ${schema.type} with ${Object.keys(schema.properties || {}).length} properties.`,
  },
});
```

### Pre-Tool Transforms

Transform the `McpOpenAPITool` definition before it's converted to a FrontMCP tool. Use this to modify the output
schema, description, or remove the output schema entirely.

#### Change the Description from the Schema

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  dataTransforms: {
    preToolTransforms: {
      global: {
        // Gets the schema after `transformSchema`
        transformDescription: (desc, schema) =>
          schema ? `${desc}\n\nReturns: ${JSON.stringify(schema, null, 2)}` : desc,
      },
    },
  },
});
```

#### Filter Internal Properties from Schema

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  dataTransforms: {
    preToolTransforms: {
      global: {
        transformSchema: (schema) => {
          if (!schema || schema.type !== 'object') return schema;
          // Remove internal properties starting with underscore
          const filteredProps = Object.fromEntries(
            Object.entries(schema.properties || {}).filter(([key]) => !key.startsWith('_')),
          );
          return { ...schema, properties: filteredProps };
        },
      },
    },
  },
});
```

#### Per-Tool Transforms

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  dataTransforms: {
    preToolTransforms: {
      perTool: {
        listUsers: {
          transformDescription: (desc) => `${desc}\n\nNote: Results are paginated.`,
        },
        getUser: {
          transformSchema: (schema) => ({
            ...schema,
            description: 'Single user object',
          }),
        },
      },
    },
  },
});
```

#### Dynamic Transforms with Generator

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  dataTransforms: {
    preToolTransforms: {
      generator: (tool) => {
        // Add method info to all tool descriptions
        return {
          transformDescription: (desc) => `[${tool.metadata.method.toUpperCase()}] ${desc}`,
        };
      },
    },
  },
});
```

### Post-Tool Transforms

Transform API response data at runtime, after the HTTP request completes but before returning to the MCP client.

#### Extract Nested Data

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  dataTransforms: {
    postToolTransforms: {
      perTool: {
        // Extract users array from paginated response
        listUsers: {
          transform: (data) => (data as { users: unknown[] })?.users ?? data,
        },
        // Extract single item from wrapper
        getUser: {
          transform: (data) => (data as { data: unknown })?.data ?? data,
        },
      },
    },
  },
});
```

#### Add Metadata to Responses

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  dataTransforms: {
    postToolTransforms: {
      global: {
        transform: (data, ctx) => ({
          data,
          _meta: {
            toolName: ctx.tool.name,
            timestamp: new Date().toISOString(),
            status: ctx.status,
          },
        }),
      },
    },
  },
});
```

#### Conditional Transforms with Filter

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  dataTransforms: {
    postToolTransforms: {
      generator: (tool) => {
        // Only transform successful GET requests
        if (tool.metadata.method === 'get') {
          return {
            filter: (ctx) => ctx.ok && ctx.status === 200,
            transform: (data) => ({ cached: false, data }),
          };
        }
        return undefined;
      },
    },
  },
});
```

### Transform Context

#### Pre-Tool Transform Context

```typescript
interface PreToolTransformContext {
  tool: McpOpenAPITool; // The OpenAPI tool being transformed
  adapterOptions: OpenApiAdapterOptions; // Adapter configuration
}
```

#### Post-Tool Transform Context

```typescript
interface PostToolTransformContext {
  ctx: FrontMcpContext; // FrontMCP request context (authInfo, sessionId, etc.)
  tool: McpOpenAPITool; // The OpenAPI tool that was executed
  status: number; // HTTP status code
  ok: boolean; // Whether response was successful (2xx)
  adapterOptions: OpenApiAdapterOptions; // Adapter configuration
}
```

### Transform Priority

Transforms are applied in this order:

1. **descriptionMode** - Basic description generation from OpenAPI summary/description
2. **toolTransforms** - Tool metadata modifications (annotations, tags, etc.)
3. **inputTransforms** - Input schema modifications (hide/inject fields)
4. **outputSchema** and **dataTransforms** - Output schema and response modifications
   - `outputSchema` runs first
   - `preToolTransforms` run second, and get the description and the schema it left
   - `postToolTransforms` are stored and run at execution time

### Error Handling

Post-tool transforms include graceful error handling. If a transform fails:

- A warning is logged with the error details
- The original (untransformed) data is returned
- The tool call does not fail

```typescript
// If transform throws, original data is returned
postToolTransforms: {
  global: {
    transform: (data) => {
      throw new Error('Transform failed');
      // Warning logged, original data returned
    },
  },
}
```

## Requests

Each request is built with `buildHttpRequest()` of [`mcp-from-openapi`](https://www.npmjs.com/package/mcp-from-openapi),
as the OpenAPI document describes it:

- A parameter in the path, the query, a header or a cookie is sent by its `style` and `explode`, so it can be a list or
  an object (`/orders/7,8`, `?filter%5Bstate%5D=open`). A parameter with `content` is sent in its media type.
- A body is sent in the media type its operation declares: JSON, `application/x-www-form-urlencoded`,
  `multipart/form-data`, or a text. For a range such as `*/*` that is JSON, or `text/plain` for a text.
  `maxRequestSize` counts the bytes that are sent.
- A value the API would read as another one is refused with `INVALID_INPUT`, `INVALID_PATH_PARAMETER` or
  `INVALID_HEADER_VALUE`, and nothing is sent: an item that holds the separator of its list, or a property of an exploded
  object that has the name of another parameter.

`buildRequest(tool, input, security, baseUrl, options?)` builds the same request in your own code:

```typescript
const { url, method, headers, body } = buildRequest(tool, { ids: ['7', '8'] }, security, 'https://api.example.com');
const response = await fetch(url, { method, headers, body });
```

`body` is written in the operation's media type, and `rawBody` is the object, list or text it was written from.

## Description Mode

Control how tool descriptions are generated from OpenAPI operations:

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  descriptionMode: 'combined', // Default: 'summaryOnly'
});
```

| Mode                | Description                                 |
| ------------------- | ------------------------------------------- |
| `'summaryOnly'`     | Use only the OpenAPI summary (default)      |
| `'descriptionOnly'` | Use only the OpenAPI description            |
| `'combined'`        | Summary followed by description             |
| `'full'`            | Summary, description, and operation details |

## x-frontmcp OpenAPI Extension

Configure tool behavior directly in your OpenAPI spec using the `x-frontmcp` extension. This allows API designers to
embed FrontMCP-specific configuration in the spec itself.

### Basic Example

```yaml
paths:
  /users:
    get:
      operationId: listUsers
      summary: List all users
      x-frontmcp:
        annotations:
          readOnlyHint: true
          idempotentHint: true
        cache:
          ttl: 300
        tags:
          - users
          - public-api
```

### Full Extension Schema

```yaml
x-frontmcp:
  # Tool annotations (AI behavior hints)
  annotations:
    title: 'Human-readable title'
    readOnlyHint: true
    destructiveHint: false
    idempotentHint: true
    openWorldHint: true

  # Cache configuration
  cache:
    ttl: 300 # Time-to-live in seconds
    slideWindow: true # Slide cache window on access

  # CodeCall plugin configuration
  codecall:
    enabledInCodeCall: true # Allow use via CodeCall
    visibleInListTools: true # Show in list_tools when CodeCall active

  # Categorization
  tags:
    - users
    - public-api

  # Hide from tool listing (can still be called directly)
  hideFromDiscovery: false

  # Usage examples
  examples:
    - description: Get all users
      input: {}
      output: { users: [], total: 0 }
```

### Extension Properties

| Property            | Type       | Description                                         |
| ------------------- | ---------- | --------------------------------------------------- |
| `annotations`       | `object`   | Tool behavior hints (readOnlyHint, etc.)            |
| `cache`             | `object`   | Cache config: `ttl` (seconds), `slideWindow`        |
| `codecall`          | `object`   | CodeCall: `enabledInCodeCall`, `visibleInListTools` |
| `tags`              | `string[]` | Categorization tags                                 |
| `hideFromDiscovery` | `boolean`  | Hide from tool listing                              |
| `examples`          | `array`    | Usage examples with input/output                    |

### Priority: Spec vs Adapter

When both `x-frontmcp` (in the OpenAPI spec) and `toolTransforms` (in adapter config) are used:

1. `x-frontmcp` in OpenAPI spec is applied first (base layer)
2. `toolTransforms` in adapter config overrides/extends spec values

This allows API designers to set defaults in the spec, while adapter consumers can override as needed.

### Complete Example

```yaml
openapi: '3.0.0'
info:
  title: User Management API
  version: '1.0.0'
paths:
  /users:
    get:
      operationId: listUsers
      summary: List all users
      description: Returns a paginated list of users with optional filtering
      x-frontmcp:
        annotations:
          title: List Users
          readOnlyHint: true
          idempotentHint: true
        cache:
          ttl: 60
        tags:
          - users
          - public-api
        examples:
          - description: List all users
            input: { limit: 10 }
            output: { users: [{ id: '1', name: 'John' }], total: 1 }
    post:
      operationId: createUser
      summary: Create a new user
      x-frontmcp:
        annotations:
          destructiveHint: false
          idempotentHint: false
        tags:
          - users
          - admin
    delete:
      operationId: deleteUser
      summary: Delete a user
      x-frontmcp:
        annotations:
          destructiveHint: true
        tags:
          - users
          - admin
          - dangerous
```

## Logger Integration

The adapter uses logging for diagnostics and security analysis. The logger is handled automatically:

### Within FrontMCP Apps (Recommended)

When using the adapter within a FrontMCP app, the SDK automatically injects the logger before `fetch()` is called:

```typescript
import { OpenapiAdapter } from '@frontmcp/adapter-openapi';
import { App } from '@frontmcp/sdk';

@App({
  id: 'my-api',
  name: 'My API',
  adapters: [
    OpenapiAdapter.init({
      name: 'my-api',
      baseUrl: 'https://api.example.com',
      spec: mySpec,
      // logger is automatically injected by the SDK
    }),
  ],
})
export default class MyApiApp {}
```

### Standalone Usage

For standalone usage (outside FrontMCP apps), the adapter automatically creates a console-based logger:

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  // Console logger is created automatically: [openapi:my-api] INFO: ...
});
```

### Custom Logger

You can provide a custom logger that implements `FrontMcpLogger`:

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  logger: myCustomLogger, // Optional - uses console fallback if not provided
});
```

## How It Works

### 1. Spec Loading & Validation

```typescript
// Loads and validates OpenAPI spec
const generator = await OpenAPIToolGenerator.fromURL(url, {
  dereference: true, // Resolves all $refs for flat schemas
  validate: true, // Validates against OpenAPI spec
});
```

### 2. Tool Generation

Each OpenAPI operation becomes a FrontMCP tool with full type safety:

```yaml
# OpenAPI Operation
paths:
  /users/{id}:
    get:
      operationId: getUser
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
```

```typescript
// Becomes FrontMCP Tool
{
  name: 'getUser',
  description: 'Get user by ID',
  parameters: z.object({ id: z.string() }), // Auto-generated Zod schema
  execute: async (args, ctx) => {
    // Automatic request building with auth
  }
}
```

The tool's output schema lists the API's answer under `data`, built from the operation's responses. A 2xx response
(or a `2XX` range) the spec documents with a description only (no `content`) accepts any answer; a 204, a 205 and a
`HEAD` operation stay `null`. Several status codes give an `anyOf` of their schemas, so an answer that fits more than
one passes. `writeOnly` properties are left out. Up to 1.11.0 a description-only response was listed as
`{ "type": "null" }`, which every JSON answer failed, and the union was a `oneOf`.

### 3. Argument Check

A call's arguments are checked against the operation's schema before a request goes out, and one that breaks a limit
fails with `INVALID_INPUT` and the field's name. Every limit counts, also in a part of the schema without a `type`,
beside a `$ref`, `enum` or `const`, and in combined schemas; `format` is an annotation, and a `oneOf` passes when any
branch matches. A keyword that can't be checked is left to the API by itself: `not` (other than `not: {}`), `if` with
`then` or `else`, a `$ref` that names nothing in the document, a `type` that no value of the `enum` or `const` beside it
has (of `type: string` with `enum: [1, 2]` only the `enum` is checked), `unevaluatedProperties` or `unevaluatedItems`
beside a combined schema, `additionalProperties: false` for the properties a combined schema adds, and a pattern that is
only valid with Unicode, such as `[\u{1F600}-\u{1F64F}]`. With `loadOptions: { dereference: false }`, so is a `$ref` into
the document; in a schema that `schemaTransforms.input` returns, also where that is the one it is given, `#` is that
schema, and it is checked. One warning at startup names up to ten of the places:

```text
[createRefund] Arguments are not checked against /properties/code/not of the input schema, only by the API
```

A call whose texts would take too long to match is refused, and not sent: the matching of all its texts with the patterns
of the operation can take 200,000,000 steps together, about a second. Usual texts stay far below that. But `^([^,]+,?)+$`
can take one item in many ways, so a short list with `,,` at its end is too much for it. `^[^,]+(,[^,]+)*,?$` takes the
same lists, of any length. A warning at startup names the patterns it finds to be too slow for 1,000 characters. It tries
texts that repeat one character or two, so a pattern without a warning can still be too slow for another text.

A mistake in the document (`type: int`, `enum: []`, a pattern that JavaScript can't read) is left out of the tool, and a
schema `$ref` that leads to nothing takes any value. Another warning names their places in the document, to correct them there:

```text
[OpenAPI Adapter: billing] The spec has mistakes in its schemas, so a tool can take a value that only the API refuses (/paths/~1refunds/post/parameters/0/schema/type)
```

Warnings of the same form name operations that make no tool (a required security scheme or a place of a parameter
that can't be used; the reason of each is written to the console), security requirements that can't be read, and paths
with a fragment, which a request doesn't send.

A document that requires a security scheme and defines none makes tools without a place for a credential. `staticAuth`,
`authProviderMapper` and `securityResolver` can't fill them, so one warning for each scheme names the operations that are
called without one. Define the scheme in `components.securitySchemes`, also with `loadOptions.overlays`. The warning
says so when `additionalHeaders` or `headersMapper` could add the credential, and an `Authorization` in
`additionalHeaders` turns it off.

`compileSchemaCheck(jsonSchema)` returns the `schema` and the keywords left `unchecked` for a JSON Schema of your own, and
`checkValue(schema, value)` checks a value: `{ ok: true, value }` with the defaults filled in, or `{ ok: false, problems }`.
For a schema taken out of a document, whose `#` is not the schema itself, call `compileSchemaCheck(jsonSchema, false)`.

`compileAnswerCheck(jsonSchema)` is for the answer to a request that has been made: `(answer) => { ok, … }`. An answer with a
text that would take too long to match is checked without the slow patterns and what depends on them (the schema for the names
that one matches and the `additionalProperties` beside it, `maxContains` where the `contains` has one, and that only one branch
of a `oneOf` takes the answer), and `unmatched` names the text and the pattern.

### 4. Request Building

The adapter automatically builds requests using the parameter mapper:

- **Path parameters** → URL path (`/users/{id}` → `/users/123`). A value that is empty, `.` or `..`, starts with `;`, `.;` or `..;`,
  or contains `/` or `\`, fails the call with `INVALID_PATH_PARAMETER`, and nothing is sent. For an API whose ids
  contain a slash (`group/project`), `allowPathSlashes: true` sends it as `%2F`.
- **Query parameters** → Query string (`?page=1&limit=10`), by each parameter's `style` and `explode`. By default
  (`form`, `explode: true`) an array repeats its key (`?ids=1&ids=2`) and an object sends each property as its own
  parameter. With `explode: false` the items are joined: by commas for `form`, spaces for `spaceDelimited`, pipes for
  `pipeDelimited`. `deepObject` sends `?filter[status]=open`, with its brackets as `%5B` and `%5D`. A name or a value the API could read as another one is not
  sent (see below). Up to 1.11.0 every array was sent comma-joined and an object was refused.
- **Header parameters** → HTTP headers. A header the HTTP client, a credential or a proxy sets (`Accept`,
  `Content-Type`, `Authorization`, `Host`, `X-Forwarded-*`, `X-Real-IP`, `X-HTTP-Method-Override`, ...;
  `isReservedHeader(name)` knows them all) is not an input; send it with `additionalHeaders`,
  `headersMapper` or a security scheme.
- **Body parameters** → Request body (JSON). Each property of an object body is an input, except `readOnly` ones. A
  body that takes properties it doesn't name (`additionalProperties` or `unevaluatedProperties` other than `false`),
  whose properties are all `readOnly`, or whose media type names no schema, is one `body` input, sent as the request body.
  An optional body that takes only `{}` is no input.
- **Parameters defined with `content`** (a media type instead of a `schema`) → the media type's schema; with a JSON
  media type the value is sent as its JSON text.
- **Security** → Authentication headers (resolved from context)

A call fails with `INVALID_INPUT`, and nothing is sent, when in its query:

- a property of an exploded object has the name of another query parameter of the operation, of a part of one or of the
  whole of it. Names are compared by their parts, which brackets or dots separate, without letter case, positions in a
  list and the difference between a dot, a space and `_`. `Tenant`, `tenant[]`, `tenant[id]` and `tenant.id` count as
  `tenant`; `filter[created][gte]` and `filter[created][lte]` are two names;
- a property the schema does not declare has, by those rules, the name of another property of its object (`Status` beside
  `status`), or a name that is not a text or a text with parts in brackets (`size`, `page[size]`). A name the schema
  declares is sent as it is;
- a joined item, or a text for an unexploded parameter that takes a list or an object too, contains the delimiter. A
  default of the document is sent as it is;
- a `deepObject` property name contains `[` or `]`.

Up to 1.12.2 those headers and `readOnly` properties were inputs, an open object body was split into the properties it
names, so the others could not be sent, and a `content` parameter was a string the model wrote as JSON.

### 5. Authentication Resolution

Security is resolved automatically using the `SecurityResolver`. Tokens are routed to the correct context field based on the security scheme type:

| Scheme Type    | Context Field         |
| -------------- | --------------------- |
| `http: bearer` | `context.jwt`         |
| `apiKey`       | `context.apiKey`      |
| `http: basic`  | `context.basic`       |
| `oauth2`       | `context.oauth2Token` |

```typescript
// 1. Extract security from OpenAPI spec
// (the context comes from securityResolver / authProviderMapper / staticAuth, see "Auth Resolution Priority")
const security = await securityResolver.resolve(tool.mapper, {
  jwt: apiToken, // A credential issued for the API
});

// 2. Apply to request
fetch(url, {
  headers: {
    ...security.headers, // Authorization: Bearer xxx
    ...customHeaders,
  },
});
```

## Security

- **Addresses come from the options.** Requests go to `baseUrl`, which must be `http:` or `https:` and can be an internal address. Neither an argument nor the document's `servers` can change it, and a redirect of the API is not followed. With [an empty `baseUrl`](#without-a-baseurl), a server of the document gets no credential unless it is at the origin of the document's own URL.
- **The document is trusted.** Its names, descriptions and `x-frontmcp` extension become the tools a model reads. Use a document from someone you trust, or keep a copy as `spec`.
- **Logged URLs hold no credential.** A request's URL is logged without its user name, password, query and fragment.
- **Answers are data.** What the API returns reaches the model as it is, errors included. Use `dataTransforms` to leave out what a model should not read.
- **Left to you:** who can call which tool, how often, and which of the caller's rights the API checks. With one credential for every caller, the API can't tell them apart.

### Checks

| Protection            | Description                                                                           |
| --------------------- | ------------------------------------------------------------------------------------- |
| SSRF Prevention       | Validates server URLs, blocks dangerous protocols (`file://`, `javascript:`, `data:`) |
| Header Injection      | Rejects control characters (`\r`, `\n`, `\x00`, `\f`, `\v`) in header values          |
| Prototype Pollution   | Blocks reserved JS keys (`__proto__`, `constructor`, `prototype`) in input transforms |
| Request Size Limits   | Content-Length validation with integer overflow protection (`isFinite()` check)       |
| Query Param Collision | Detects conflicts between security and user input parameters                          |

See [`openapi.security.ts`](./src/openapi.security.ts), [`openapi.utils.ts`](./src/openapi.utils.ts) and [`openapi.tool.ts`](./src/openapi.tool.ts) for implementation details.

### Spec Loading & `$ref` SSRF (GHSA-65h7-9wrw-629c)

Fetching the spec `url` and external `$ref` targets is an SSRF vector. This
requires `mcp-from-openapi` >= 2.5.0, which DNS-resolves hosts and validates the
**resolved IP** (not just the hostname string), guards the spec-URL fetch, and
re-validates every redirect hop. FrontMCP's secure defaults:

- **External `$ref` resolution is OFF by default** — only internal `#/...` refs
  resolve; list a protocol in `loadOptions.refResolution.allowedProtocols` to opt in
  (the other options say only from where). A spec with external refs
  left unresolved logs one warning naming them. A `url` naming a local file
  (`./openapi.yaml`, an absolute path or a `file:` URL) is read from disk; a
  `$ref` to a file next to it needs `allowedProtocols: ['file']`.
- **Spec-URL redirects are NOT followed by default** — set
  `loadOptions.followRedirects: true` to opt in.
- **Internal/private targets are blocked** for the spec URL and `$ref`s alike
  (loopback, RFC 1918, CGNAT, link-local / cloud-metadata, multicast, IPv6
  ULA/link-local); hostnames are DNS-resolved and re-checked.

`loadOptions.refResolution` (`allowedHosts` / `blockedHosts` / `allowInternalIPs`)
governs **both** the spec URL and `$ref`s. `blockedHosts` matches an address
however it is written (IPv4-mapped, NAT64 or 6to4 IPv6, decimal, a Unicode
name), and `allowedHosts` admits exactly the hosts it lists: an IPv6 address
that embeds a listed IPv4 address is not admitted. For local/internal specs (e.g.
`http://localhost:3000/openapi.json`) set `refResolution.allowInternalIPs: true`
(trusted environments only); it opens no `$ref`. The API that the tools call is named in
`baseUrl`, whatever these options say. See the
[OpenAPI adapter docs](https://frontmcp.dev/reference/adapters/openapi)
for the full reference.

## Supported Authentication Types

| Type             | OpenAPI          | Resolved From                                            |
| ---------------- | ---------------- | -------------------------------------------------------- |
| Bearer Token     | `http: bearer`   | `authProviderMapper` / `securityResolver` / `staticAuth` |
| Basic Auth       | `http: basic`    | Custom resolver                                          |
| Digest Auth      | `http: digest`   | Custom resolver                                          |
| API Key (Header) | `apiKey: header` | `additionalHeaders`                                      |
| API Key (Query)  | `apiKey: query`  | `additionalHeaders`                                      |
| OAuth2           | `oauth2`         | `authProviderMapper` / `securityResolver` / `staticAuth` |
| OpenID Connect   | `openIdConnect`  | `authProviderMapper` / `securityResolver` / `staticAuth` |
| mTLS             | `mutualTLS`      | Custom resolver                                          |
| HMAC Signature   | Custom           | Custom resolver                                          |
| AWS Signature V4 | Custom           | Custom resolver                                          |
| Custom Headers   | `apiKey`         | `additionalHeaders`                                      |
| Cookies          | Context          | Custom resolver                                          |

The MCP client's own token (`ctx.authInfo.token`) is used only with `passthroughCallerToken: true`.

See the [mcp-from-openapi documentation](https://github.com/agentfront/mcp-from-openapi) for detailed authentication examples.

## Security Validation

The adapter automatically validates your security configuration on startup and provides helpful error messages if
authentication is not properly configured.

### Automatic Validation

When the adapter loads, it:

1. **Extracts all security schemes** from your OpenAPI spec
2. **Validates your auth configuration** matches the security requirements
3. **Calculates a security risk score** (low/medium/high)
4. **Fails early** with clear errors if auth mapping is missing

### Security Risk Scores

| Score         | Configuration                                     | Description                                   |
| ------------- | ------------------------------------------------- | --------------------------------------------- |
| **LOW** ✅    | `authProviderMapper` or `securityResolver`        | Auth from context - Production ready          |
| **HIGH** ❌   | `securitySchemesInInput` (with or without others) | The model provides those schemes' credentials |
| **MEDIUM** ⚠️ | `staticAuth` or default                           | Static credentials - Secure but less flexible |
| **HIGH** ❌   | `includeSecurityInInput` (`true` or a list)       | User provides auth - High security risk       |
| **HIGH** ❌   | `passthroughCallerToken: true`                    | The MCP client's own token is sent to the API |

`passthroughCallerToken: true` scores HIGH alongside an `authProviderMapper` too (the token is sent when no mapper function returns a credential); only a `securityResolver` or a non-empty `staticAuth` leaves it unused.

### Example: Missing Auth Configuration

If you have an OpenAPI spec with security schemes but no auth configuration:

```typescript
// OpenAPI spec has security schemes
{
  "components": {
    "securitySchemes": {
      "GitHubAuth": { "type": "http", "scheme": "bearer" },
      "SlackAuth": { "type": "http", "scheme": "bearer" }
    }
  }
}

// ❌ This will FAIL on startup
const adapter = new OpenapiAdapter({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',
  // No auth configuration provided!
});
```

**Error message you'll see:**

```
[OpenAPI Adapter: my-api] Invalid security configuration.
Missing auth provider mappings for security schemes: GitHubAuth, SlackAuth

Your OpenAPI spec requires these security schemes, but no credential option covers them.

Add one of the following to your adapter configuration:

1. authProviderMapper (recommended): a function per scheme that returns the credential issued for the API:
   authProviderMapper: {
     'GitHubAuth': (ctx) => getApiCredential(ctx), // the jwt
     'SlackAuth': (ctx) => getApiCredential(ctx), // the jwt
   }

2. securityResolver:
   securityResolver: async (tool, ctx) => ({ jwt: await getApiCredential(ctx) })

3. staticAuth (one credential for every caller):
   staticAuth: { jwt: process.env.API_CREDENTIAL }

4. passthroughCallerToken: true, for the HTTP bearer schemes (GitHubAuth, SlackAuth) only, and only if the API
   accepts the MCP client's own token (same issuer and audience). It sends nothing for other schemes.
```

### Example: Valid Configuration

```typescript
// ✅ This will SUCCEED with security risk score: LOW
type Claims = { githubToken?: string; slackToken?: string };

const adapter = new OpenapiAdapter({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',

  authProviderMapper: {
    GitHubAuth: (ctx) => (ctx.authInfo.user as Claims | undefined)?.githubToken,
    SlackAuth: (ctx) => (ctx.authInfo.user as Claims | undefined)?.slackToken,
  },
});
```

**Console output:**

```
[OpenAPI Adapter: my-api] Security Analysis:
  Security Risk Score: LOW
  Valid Configuration: YES

  Messages:
    - INFO: Using authProviderMapper for auth resolution.
```

### Runtime Validation

Each tool execution also validates authentication:

```typescript
// If a tool requires GitHubAuth but no token is available
await tool.execute({/* ... */}, ctx);

// Error:
// Authentication required for tool 'github_getRepos': no credential for its security schemes.
// Required security schemes: GitHubAuth (http)
```

### Bypassing Validation (Not Recommended)

For testing or internal tools only:

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',

  generateOptions: {
    // ⚠️ HIGH SECURITY RISK: Users provide auth directly
    includeSecurityInInput: true,
  },
});

// Console output:
// [OpenAPI Adapter: my-api] Security Analysis:
//   Security Risk Score: HIGH
//   Valid Configuration: YES
//
//   Messages:
//     - SECURITY WARNING: includeSecurityInInput is enabled. Users will provide
//       authentication directly in tool inputs. This increases security risk as
//       credentials may be logged or exposed.
```

## Limits

| Limit                                  | Default                                       | Option                                            |
| -------------------------------------- | --------------------------------------------- | ------------------------------------------------- |
| Time for a request                     | 30 seconds                                    | `requestTimeoutMs`                                |
| Request body                           | 10 MB                                         | `maxRequestSize`                                  |
| Answer                                 | 10 MB                                         | `maxResponseSize`                                 |
| Time to download the document          | 30 seconds                                    | `loadOptions.timeout`                             |
| Size of a downloaded document          | 10 MB                                         | None                                              |
| Time for an `inputTransforms` function | 5 seconds                                     | None                                              |
| Size of a tool's schema                | 25,000 nodes, then it is cut shallower        | `generateOptions.maxSchemaNodes`                  |
| Size of all generated tools            | 10,000,000 nodes, then the start fails        | `generateOptions.maxTotalSchemaNodes`             |
| Inputs of all tools, each once         | 250,000 parts, then the start fails           | `generateOptions.maxTotalSchemaNodes`             |
| Work to check a call's arguments       | 800,000 steps, then the call is refused       | `maxCheckSteps`, up to 10,000,000                 |
| Levels of a call's arguments           | 500, fewer where objects have many properties | None                                              |
| What the error of a refused call names | 20 problems, about 4,000 characters in all    | None                                              |
| Polling                                | Every 60 seconds, 10 seconds for a request    | `polling.intervalMs` and `polling.fetchTimeoutMs` |
| A poll that fails                      | 3 more tries, after 1, 2 and 4 seconds        | `polling.retry`                                   |

- `generateOptions.maxTotalSchemaNodes` sets both limits for all tools, lower or higher: a whole number up to 100,000,000. Inputs with more parts stop the start with an error that names the option. Raise it only as far as the document needs: a part takes up to 26 microseconds and 2.7 KB, so 250,000 parts can take 6.5 seconds and 670 MB.
- In the inputs of all tools, a closed object (`additionalProperties: false`) counts again for each `$ref` to it that has other properties beside it, and so does each name it takes from the schemas beside it. So does a schema of `additionalProperties` for each name of `required` that `properties` lacks, and each name of such an object for each pattern of `patternProperties`. The branches of a union that has more than a hundredth of `maxCheckSteps` (8,000 by default), and the schemas that refer to it, count once more, as they are read to find whether it is too large for that limit.
- A step of `maxCheckSteps` is about 0.1 microseconds. Each part of the arguments takes at least one for every schema it is tried with, so items and schemas multiply: 5,000 items against an `anyOf` of 50 schemas take about 260,000, and 5,000 rows of 10 texts with a `maxLength` about 650,000. The steps are counted before the check. A call above the limit is refused as one with wrong arguments, nothing is sent, and the error names the argument that takes the most. An `anyOf` or `oneOf` of constants alone (texts, numbers, `true`, `false` and `null`) is one comparison, as an `enum` is. Each branch of another union counts about 41 steps, once for a value: by default a union of more than about 19,500 branches is too large for any value, and a warning at startup names the tool and the place of the union. Raise the limit for larger calls: 10,000,000 steps are a check of about a second, and nothing else of the process runs in that time.
- Arguments can have 500 levels that the schema reads. Each 25 properties that the schema of an object declares, after the first five, count as one level more, and so do each 4 unions in each other, 7 schemas of an `allOf` and 7 patterns of `patternProperties`. So objects of 30 properties can be in each other 250 times, of 55 properties 166 times and of 300 properties 39 times. An object whose schema declares more than 12,480 properties takes no value, and a warning at startup names the tool and the place: put some of them into objects of their own, or describe equal ones with `additionalProperties` or `patternProperties`. This limit has no option: the check would use the call stack up.
- There is no limit on the number of tools. Choose operations with `generateOptions`, or use [`@frontmcp/plugin-skilled-openapi`](https://www.npmjs.com/package/@frontmcp/plugin-skilled-openapi) for an API too large to list as tools.
- A failed request is not sent again.
- An answer is read to its end before the tool returns it. JSON (`application/json`) is parsed, and everything else is returned as text, binary data too.

## Best Practices

### 1. Use Environment Variables

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  url: process.env.OPENAPI_URL,
  baseUrl: process.env.API_BASE_URL,
  additionalHeaders: {
    'X-API-Key': process.env.API_KEY,
  },
});
```

### 2. Filter Endpoints

```typescript
generateOptions: {
  filterFn: (operation) => {
    return (
      operation.tags?.includes('public') &&
      !operation.deprecated
    );
  },
}
```

### 3. Handle Multi-Tenant

```typescript
headersMapper: (ctx, headers) => {
  const user = ctx.authInfo.user as { organizationId?: string } | undefined;
  if (!user?.organizationId) {
    throw new Error('Tenant ID required');
  }
  headers.set('X-Tenant-ID', user.organizationId);
  return headers;
},
```

## Troubleshooting

### Tools not generated

- Check that your OpenAPI spec is valid (`validate: true`). To use one that isn't, see [Load Options](#load-options)
- Verify `filterFn` isn't excluding all operations
- Check console for validation errors

### Authentication not working

- Ensure security is defined in OpenAPI spec
- Verify a credential source is configured (`authProviderMapper`, `securityResolver` or `staticAuth`); `ctx.authInfo.token` is only sent with `passthroughCallerToken: true`
- Add `additionalHeaders` if needed
- Check auth type routing matches your scheme (Bearer → `jwt`, API Key → `apiKey`)

### Type errors

- Ensure `dereference: true` to resolve `$ref` objects
- Check that JSON schemas are valid

### Empty string token error

- `authProviderMapper` returned empty string instead of `undefined`
- Return `undefined` or `null` when no token is available

### Header injection error

- Header values contain control characters (`\r`, `\n`, `\x00`)
- Sanitize dynamic header values before passing to the adapter

### Invalid base URL error

- Server URL from OpenAPI spec failed SSRF validation
- Only `http://` and `https://` protocols are allowed

## Docs

- [OpenAPI adapter](https://frontmcp.dev/reference/adapters/openapi): every option, credentials, transforms and spec polling
- [Wrapping an OpenAPI service](https://frontmcp.dev/learn/wrapping-an-openapi-service): a step-by-step guide
- [Pet Store from OpenAPI](https://frontmcp.dev/examples/pet-store-from-openapi): a whole API wrapped and made fit for a model

## Related packages

- [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk): the framework the adapter plugs into.
- [`@frontmcp/adapters`](https://www.npmjs.com/package/@frontmcp/adapters): the deprecated meta-package that re-exports this one.
- [`@frontmcp/plugin-skilled-openapi`](https://www.npmjs.com/package/@frontmcp/plugin-skilled-openapi): for an API too large to list as tools.
- [`@frontmcp/testing`](https://www.npmjs.com/package/@frontmcp/testing): end-to-end tests for the tools an adapter generates.
- [`mcp-from-openapi`](https://www.npmjs.com/package/mcp-from-openapi): the OpenAPI-to-MCP converter underneath.

## Contributing

Source: [`adapters/adapter-openapi`](https://github.com/agentfront/frontmcp/tree/main/adapters/adapter-openapi). Issues and pull requests are welcome; see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
