# OpenAPI Adapter for FrontMCP

Automatically generate MCP tools from any OpenAPI 3.0/3.1 specification. This adapter converts OpenAPI endpoints into
FrontMCP tools with full type safety, authentication support, and automatic request building.

## Features

✅ **Universal Compatibility** - Works with any OpenAPI spec found on the internet

✅ **12+ Authentication Types** - Bearer, Basic, Digest, API Keys, mTLS, HMAC, AWS Signature V4, OAuth2, and more

✅ **Full Type Safety** - Automatic Zod schema generation from JSON Schema

✅ **Smart Request Building** - Automatic parameter mapping (path, query, header, body)

✅ **Security Resolution** - Framework-agnostic authentication from context

✅ **Custom Mappers** - Transform headers and body based on session data

✅ **Output Transforms** - Modify output schemas, add schema to descriptions, transform response data

✅ **Production Ready** - Comprehensive error handling, validation, and security protections

## Quick Start

### From URL

```typescript
import { OpenapiAdapter } from '@frontmcp/adapters';

const adapter = new OpenapiAdapter({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',
});
```

### From Local Spec

```typescript
import { OpenapiAdapter } from '@frontmcp/adapters';

import spec from './openapi.json';

const adapter = new OpenapiAdapter({
  name: 'my-api',
  spec: spec, // Accepts object, OpenAPIV3.Document, or OpenAPIV3_1.Document
  baseUrl: 'https://api.example.com',
});
```

## Configuration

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
    // the spec-URL fetch. See "Spec Loading & $ref SSRF" under Security Protections.
    // refResolution: { allowedProtocols: ['http', 'https'], allowedHosts: ['schemas.example.com'] },
  },
});
```

`validate: false` makes tools from a document that fails the check (`Invalid OpenAPI document: …`); the narrower way is an
overlay that corrects the one place, as the rest of the document is still checked, such as
`overlays: { overlay: '1.0.0', actions: [{ target: "$.paths['/keys/{id}'].get.parameters[0]", update: { required: true } }] }`
for a path parameter without `required: true`.

### Generate Options

Control which tools are generated:

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  url: 'https://api.example.com/openapi.json',
  baseUrl: 'https://api.example.com',

  generateOptions: {
    // Filter operations (an operation must pass every filter set)
    includeOperations: ['getUser', 'createUser'], // Only these operations
    excludeOperations: ['deleteUser'], // Exclude these operations
    includeTags: ['users'], // Only operations carrying one of these tags (excludeTags: the opposite)
    excludeMethods: ['delete'], // Drop these lower-case HTTP methods (includeMethods: keep only these)
    includePaths: ['/users/**'], // Only paths matching a glob (excludePaths: the opposite)
    readOnlyOnly: false, // Only operations annotated readOnlyHint: true (GET/HEAD/... by default)
    includeDeprecated: false, // Include deprecated ops (default: false)

    // Custom filter
    filterFn: (operation) => {
      return operation.tags?.includes('public');
    },

    // Response handling
    preferredStatusCodes: [200, 201, 202, 204], // Preferred response codes
    includeAllResponses: true, // Include all response schemas (default: true)

    // A schema over this many nodes is cut shallower (default: 25,000; 100,000 up to 1.12.2, when its tool was dropped)
    maxSchemaNodes: 25000,

    // All tools together over this many nodes stop the server at startup (default: 10,000,000, more for a large document).
    // Set a lower one for a document you did not write: at the default, a small one can take 500 MB for a few seconds
    maxTotalSchemaNodes: 20000000,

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

Map user session data to headers. The type of `ctx.authInfo.user` names the standard claims only, so cast it for claims of
your own:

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

`apiKey` fills an operation with one API key scheme. Where an operation has several, give each key under the header, query parameter or cookie it is sent in: `apiKeys: { 'X-App-Key': appKey, 'X-Org-Key': orgKey }`.

For `http: digest` and other schemes whose `Authorization` header is made for each request, give a function that returns the whole header: `customResolver: () => digestHeader()`.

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
5. **`passthroughCallerToken: true`** - Uses `ctx.authInfo.token` when nothing above supplied a credential (off by default: no credentials are sent). Never reached when `staticAuth` is set. It fills only HTTP bearer schemes: it also covers such a scheme when it has no `authProviderMapper` entry (otherwise refused at startup, unless `additionalHeaders` carries its credential or `headersMapper` may set it for a header or cookie scheme), never an API key, basic, OAuth2 or OpenID Connect scheme. An operation is sent only with a credential for one of its own schemes, from any of these, the tool input, `additionalHeaders` or `headersMapper`. A tool-input credential is used for a scheme only when none of the others supplies one: the model chooses it

With `authProviderMapper`, an operation with alternatives gets the credential of one alternative. For an API that needs an
app key with every request, set it in `additionalHeaders`. They are added after the credentials: one with the name of a
credential's header replaces the credential. A `headersMapper` runs after both.

A call is refused where the caller's credential for its operation is missing, also when `additionalHeaders` or
`staticAuth` fill another scheme of it: `Authentication required for tool '…'` names the missing scheme. The caller's
credential is what `securityResolver`, `authProviderMapper`, `passthroughCallerToken` or the tool input gives. Where only
a `headersMapper` gives it, map its scheme in `authProviderMapper` too (`userToken: () => undefined`): the call is then
refused unless the `headersMapper` sets the credential. Where the API does not need it for an operation, take the scheme
out with an overlay (`loadOptions.overlays`):
`{ target: "$.paths['/reports'].get.security[0].userToken", remove: true }`.

Set `requireAllCredentials: true` (since 1.15.14) for an API whose operations need several credentials at once, such as
a user token and an app key: a call then goes out only with every credential of one alternative of the operation's
`security`, from any of the sources above, `additionalHeaders` and `headersMapper` included. Without the option a request
with a part of them is sent too, and the server warns at startup where the document has such operations. An alternative
with a client certificate counts only with `staticAuth.clientCertificate` or a `securityResolver`.

The credential of a cookie scheme is sent percent-encoded (`a=b` as `a%3Db`), and a warning says so when that changes it.
For an API that compares the cookie as it arrives, set `rawCookieCredentials: true` (since 1.15.14); `false` keeps the
encoding without the warning.

Cookies in `staticAuth.cookies` that no security scheme of the document names go out with every request, also beside the
credential of a caller, except one whose name a returned `Cookie` header already has. Keep the session cookie of an
account out of them unless a cookie scheme names it.

**Note:** When using `securitySchemesInInput`, only the specified schemes appear in the tool's input schema. All other schemes must have mappings in `authProviderMapper` or will use the default resolution.

`generateOptions.includeSecurityInInput` also takes a list of scheme names (`includeSecurityInInput: ['BearerAuth']`), which works the same way: the named schemes are in the input and their values are sent, and the others still need a credential source.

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

- **A body that is one input**: an object body that takes properties it doesn't name (`additionalProperties`, `oneOf`) is
  one `body` input. Its top-level property of that name is filled where the document names it, and is never the
  caller's. The tool still lists it where it stands inside `oneOf`, `anyOf` or `allOf`: what the caller sends there is
  checked like any other argument, and then replaced. Where only some of the variants name it, the value is sent only
  when the call has the name (a line at startup names these places).
  The same goes for an object parameter whose properties are sent as parameters of their own names, as an object in the
  query is by default (`style: form`, `explode: true`).
  A call that leaves out such a body or object sends one with the server's value, unless it's required, or the
  document requires another property in it or takes fewer properties than the server fills (`maxProperties`). The
  document's default for it is kept, without the names the server fills; when it has the name of a parameter beside the
  object, no object is sent, and when the call gives one of its names in another object, the default isn't. A GET or
  HEAD request has no body.
- **An optional body whose fields are inputs**: when no parameter has the name of the field, the body is sent with the
  server's value also when the call gives none of its fields. A field that shares its name with a parameter is filled
  only when the call gives another field of the body, or the server has a value for each.
- **A value the request can't carry in a place** is left out there. A list or an object is left out of an optional
  header or cookie parameter that shares the name, and of an object whose properties are sent as query parameters. A
  text with a line break is left out of such a header. What the call sends under the name is dropped there all the same.
  The log has a warning the first time this happens, with the input and the reason, and without the value. A parameter
  the document requires is not listed either. When the name has several places and the server has no value this one can
  carry, the document's default is sent; without a default, every call fails. Give that tool a `perTool` or `generator`
  transform for the one input the value is for (`bodyId`), and the required one stays an argument of the call.
- **Nested objects and lists**: a property of an object inside the body is another field, and the items of a body that is
  a list are not filled (a line at startup names them). Set these with `bodyMapper`.
- **Objects that take any name**: when the document doesn't name the property in one, what a call sends under the name
  is dropped, or replaced where the operation has the name in another place (a line at startup names these objects).
- **Names**: the names of headers are compared without case, as HTTP does. Names in the query, the path, a cookie and
  the body are exact: when an API reads the names in a JSON body without case, the document should name the field; other
  spellings of the name are still sent there, before the server's value. In an object whose properties are sent as query
  parameters, `ID` and `id[]` count as `id`.
- **Credentials**: a value injected for the input of a security scheme (`securitySchemesInInput`) goes to that credential
  alone. An optional parameter or body field of the same name is not listed, and not sent. One the document requires
  stays an argument of the call: `pathWorkspace` when the scheme `workspace`, the path `/w/{workspace}` and the body
  share the name. So does a field of an optional body whose fields are inputs (the tool doesn't know which of them the
  document requires). Lines at startup name both kinds. A `perTool` or `generator` transform for its own input
  (`pathWorkspace`) fills such a place, and `bodyMapper` a property of a body that is one input. In the adapter's other
  tools a `global` value for such an input fills the input of that very name and nothing else: other parameters and body
  fields of the name stay arguments of the call (a line at startup names them). A `perTool` or `generator` transform for
  the name fills them. Where a credential is sent as a query parameter, a property of that name in an object whose
  properties are sent as query parameters is left out: the credential already has the name there.
- **One place only**: for a value in one of the places, no entry for the name itself may apply to the tool. Give that
  tool a `perTool` or `generator` entry for the one input (`queryId`), and the others one for `id`, instead of a
  `global` entry. A body that is one input has no such choice: every entry for the name fills its property.
- **An object for a whole input**: an object injected for an object parameter of the query is sent as it is, also with
  properties the document doesn't name. The names it is sent under are the server's: a call that sets another query
  parameter of such a name, or a property of another object, is refused. What the document requires there, or has as the
  default, is left out instead. Give such a parameter an entry too (`inject: () => undefined` sends nothing), so that
  the tool doesn't list it. A property with the name of a credential that the server sends in the query is left out of
  the object. The log has a warning the first time something is left out of an input.
- **`null` and `undefined`**: when `inject` returns `undefined`, or `null` for a property of an object, nothing is sent
  there, and what the call sends under the name is dropped all the same.

A `perTool` key is the name of a tool, in every option that has `perTool`. When several operations of the document share a
tool name, the first by path and method has it and the names of the others end in a hash, so what is set for the name
applies to that one only. A line at startup names them: give them an `operationId` of their own, in the document or in an
overlay (`loadOptions.overlays`), and use the name the tool gets from it as the key.

A value injected for any other key is not sent. The adapter warns at startup, once per tool and key, for a `perTool` or
`generator` transform whose key its tool doesn't have, and for a `global` transform whose key no tool has. The headers
the HTTP client sets (`Authorization`, `Accept`, `Content-Type`, `Host`, `X-Forwarded-*`) are not inputs (up to 1.12.2 a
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
  dataTransforms: {
    outputSchemaDescriptionMode: 'summary', // or 'jsonSchema', 'compact', 'none'
  },
});
```

| Mode           | Description                                         | Example Output                                   |
| -------------- | --------------------------------------------------- | ------------------------------------------------ |
| `'none'`       | Don't add output schema to description (default)    | Original description only                        |
| `'jsonSchema'` | Append full JSON Schema as a code block             | `## Output Schema\n\`\`\`json\n{...}\n\`\`\``    |
| `'summary'`    | Append human-readable summary with property details | `## Returns\n- **id**: string (required)\n- ...` |
| `'compact'`    | Append compact one-line summary                     | `Returns: object { id, name, email }`            |

#### Custom Schema Formatter

Provide your own formatter for `'summary'` or `'compact'` modes:

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  dataTransforms: {
    outputSchemaDescriptionMode: 'summary',
    formatOutputSchema: (schema, mode) => {
      if (mode === 'summary') {
        return `This endpoint returns a ${schema.type} with ${Object.keys(schema.properties || {}).length} properties.`;
      }
      return `${schema.type}`;
    },
  },
});
```

### Pre-Tool Transforms

Transform the `McpOpenAPITool` definition before it's converted to a FrontMCP tool. Use this to modify the output
schema, description, or remove the output schema entirely.

#### Remove Output Schema and Add to Description

```typescript
const adapter = new OpenapiAdapter({
  name: 'my-api',
  baseUrl: 'https://api.example.com',
  spec: mySpec,
  dataTransforms: {
    preToolTransforms: {
      global: {
        // Remove schema from tool definition
        transformSchema: () => undefined,
        // Add schema info to description instead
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
4. **dataTransforms** - Output schema and response modifications
   - `outputSchemaDescriptionMode` (built-in) runs first
   - `preToolTransforms` run second (can override built-in)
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
import { OpenapiAdapter } from '@frontmcp/adapters';
import { App } from '@frontmcp/sdk';

@App({
  id: 'my-api',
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

A mistake in a schema of the document (`type: int`, `enum: []`, a pattern that JavaScript can't read) is left out of the
tool, the rest of the schema is checked, and a schema `$ref` that leads to nothing takes any value. A warning at startup
names their places in the document, to correct them there. Warnings of the same form name operations that make no tool (a
required security scheme or a place of a parameter that can't be used; the reason of each is written to the console) and
security requirements that can't be read:

```text
[OpenAPI Adapter: billing] The spec has mistakes in its schemas, so a tool can take a value that only the API refuses (/paths/~1refunds/post/parameters/0/schema/type)
```

A `$ref` that stays unresolved (one to another document without `loadOptions.refResolution`, or any with
`dereference: false`) takes any value, and the other arguments are checked. In a schema that `schemaTransforms.input`
returns, also in a changed copy of the one it is given, `#` is that schema, and it is checked too. A keyword that the
adapter can't check is left out in the same way: `not`, `if` with `then` and `else`, `unevaluatedProperties`,
`unevaluatedItems`, `dependentSchemas` and `dependentRequired`. A warning at startup names up to ten places of the tool's input schema that are not:

```text
[createRefund] Arguments are not checked against /properties/customer/$ref of the input schema, only by the API
```

### 3. Request Building

The adapter automatically builds requests using the parameter mapper:

- **Path parameters** → URL path (`/users/{id}` → `/users/123`). A value that is empty, `.` or `..`, starts with `;`, `.;` or `..;`,
  or contains `/` or `\`, fails the call with `INVALID_PATH_PARAMETER`, and nothing is sent. For an API whose ids
  contain a slash (`group/project`), `allowPathSlashes: true` sends it as `%2F`.
- **Query parameters** → Query string (`?page=1&limit=10`), by each parameter's `style` and `explode`. By default
  (`form`, `explode: true`) an array repeats its key (`?ids=1&ids=2`) and an object sends each property as its own
  parameter. With `explode: false` the items are joined: by commas for `form`, spaces for `spaceDelimited`, pipes for
  `pipeDelimited`. `deepObject` sends `?filter[status]=open`. Up to 1.11.0 every array was sent comma-joined and an
  object was refused. A call that gives a property the name of a query credential of the operation is refused, and so is
  one that sets a name of an object that an `inputTransforms` entry injects ([Input transforms](#input-transforms)). A
  value the document requires under such a name, or has as the default, is left out instead, with a warning in the log.
- **Header parameters** → HTTP headers. A header the HTTP client, a credential or a proxy sets (`Accept`,
  `Content-Type`, `Authorization`, `Host`, `X-Forwarded-*`, ...) is not an input; send it with `additionalHeaders`,
  `headersMapper` or a security scheme.
- **Body parameters** → Request body (JSON). Each property of an object body is an input, except `readOnly` ones. A
  body that takes properties it doesn't name (`additionalProperties` or `unevaluatedProperties` other than `false`),
  whose properties are all `readOnly`, or whose media type names no schema, is one `body` input, sent as the request body.
  An optional body that takes only `{}` is no input.
- **Parameters defined with `content`** (a media type instead of a `schema`) → the media type's schema; with a JSON
  media type the value is sent as its JSON text.
- **Security** → Authentication headers (resolved from context)

Up to 1.12.2 those headers and `readOnly` properties were inputs, an open object body was split into the properties it
names, so the others could not be sent, and a `content` parameter was a string the model wrote as JSON. Up to 1.15.9 a
body without a schema was no input, and an optional body that takes only `{}` was the input `body`.

### 4. Authentication Resolution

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

## Security Protections

The adapter includes defense-in-depth security protections:

| Protection            | Description                                                                           |
| --------------------- | ------------------------------------------------------------------------------------- |
| SSRF Prevention       | Validates server URLs, blocks dangerous protocols (`file://`, `javascript:`, `data:`) |
| Header Injection      | Rejects control characters (`\r`, `\n`, `\x00`, `\f`, `\v`) in header values          |
| Prototype Pollution   | Blocks reserved JS keys (`__proto__`, `constructor`, `prototype`) in input transforms |
| Request Size Limits   | Content-Length validation with integer overflow protection (`isFinite()` check)       |
| Query Param Collision | Detects conflicts between security and user input parameters                          |

See [`openapi.executor.ts`](./openapi.executor.ts) for implementation details.

### Spec Loading & `$ref` SSRF (GHSA-65h7-9wrw-629c)

Fetching the spec `url` and external `$ref` targets is an SSRF vector. This
requires `mcp-from-openapi` >= 2.5.0, which DNS-resolves hosts and validates the
**resolved IP** (not just the hostname string), guards the spec-URL fetch, and
re-validates every redirect hop. FrontMCP's secure defaults:

- **External `$ref` resolution is OFF by default** — only internal `#/...` refs
  resolve; set `loadOptions.refResolution` to opt in. A spec with external refs
  left unresolved logs one warning naming them. A `url` naming a local file
  (`./openapi.yaml`, an absolute path or a `file:` URL) is read from disk; a
  `$ref` to a file next to it needs `allowedProtocols: ['file']`.
- **Spec-URL redirects are NOT followed by default** — set
  `loadOptions.followRedirects: true` to opt in.
- **Internal/private targets are blocked** for the spec URL and `$ref`s alike
  (loopback, RFC 1918, CGNAT, link-local / cloud-metadata, multicast, IPv6
  ULA/link-local); hostnames are DNS-resolved and re-checked.
- **On Cloudflare Workers**, documents are read with `fetch`. With `nodejs_compat`, hostnames
  are resolved and their addresses checked before each request, as on Node.js, but the
  connection is not pinned to the checked address. Restrict `allowedHosts` where that matters.
  `polling` does not run there: the document is read when the server starts in an isolate, so
  isolates that start later see a change, and a new deploy reads it again.

`loadOptions.refResolution` (`allowedHosts` / `blockedHosts` / `allowInternalIPs`)
governs **both** the spec URL and `$ref`s. `blockedHosts` matches an address
however it is written (IPv4-mapped, NAT64 or 6to4 IPv6, decimal, a Unicode
name), and `allowedHosts` admits exactly the hosts it lists: an IPv6 address
that embeds a listed IPv4 address is not admitted. For local/internal specs (e.g.
`http://localhost:3000/openapi.json`) set `refResolution.allowInternalIPs: true`
(trusted environments only). See the
[OpenAPI adapter docs](https://frontmcp.dev/reference/adapters/openapi)
for the full reference.

## Supported Authentication Types

| Type             | OpenAPI          | Resolved From                                            |
| ---------------- | ---------------- | -------------------------------------------------------- |
| Bearer Token     | `http: bearer`   | `authProviderMapper` / `securityResolver` / `staticAuth` |
| Basic Auth       | `http: basic`    | Custom resolver                                          |
| Digest Auth      | `http: digest`   | `customResolver`                                         |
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

`passthroughCallerToken: true` scores HIGH alongside an `authProviderMapper` too (the token is sent when no mapper function returns a credential); only a `securityResolver`, or a `staticAuth` without an `authProviderMapper`, leaves it unused.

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
await tool.execute(
  {
    /* ... */
  },
  ctx,
);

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

## Links

- [mcp-from-openapi](https://github.com/agentfront/mcp-from-openapi) - Core OpenAPI to MCP converter (external package)
- [FrontMCP SDK](https://www.npmjs.com/package/@frontmcp/sdk) - FrontMCP core SDK

## License

MIT
