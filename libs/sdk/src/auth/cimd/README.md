# CIMD - Client ID Metadata Documents

OAuth Client ID Metadata Documents implementation per [draft-ietf-oauth-client-id-metadata-document-00](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-00).

## Overview

CIMD enables MCP clients to use **HTTPS URLs as client identifiers**. Instead of pre-registering clients with the authorization server, clients can host their metadata at a URL, and that URL becomes their `client_id`.

This enables:

- **Self-service client registration** - Clients can publish their own metadata without coordinating with the authorization server
- **Verifiable client identity** - The authorization server can verify the client by fetching the metadata from the URL
- **Decentralized trust** - Metadata is hosted by the client, not stored centrally

## How It Works

```mermaid
sequenceDiagram
    participant Client as MCP Client
    participant Server as Authorization Server
    participant Host as Client Metadata Host

    Client->>Server: OAuth /authorize<br/>client_id=https://example.com/oauth/client.json
    Server->>Server: Detect CIMD URL
    Server->>Host: GET https://example.com/oauth/client.json
    Host-->>Server: JSON metadata document
    Server->>Server: Validate document<br/>(client_id match, schema, redirect_uri)
    Server-->>Client: Continue OAuth flow
```

**Flow:**

1. Client sends OAuth request with `client_id` set to an HTTPS URL (e.g., `https://example.com/oauth/client-metadata.json`)
2. Authorization server detects this is a CIMD URL and fetches the document
3. Client's server returns a JSON metadata document
4. Authorization server validates the document (schema, client_id match, redirect_uri)
5. OAuth flow continues with the verified client metadata

## Real-World Example: AI Agent Authorization

This example shows the complete flow when an AI Agent wants to use protected MCP tools.

### The Scenario

- **AI Agent**: Claude wants to create a GitHub issue
- **MCP Client**: "Claude MCP Client" publishes metadata at `https://frontegg.com/oauth/metadata.json`
- **User**: John (<john@example.com>) must approve the access
- **Protected Tool**: `create_issue` in the `github-app`

### Complete Authorization Flow

```mermaid
sequenceDiagram
    participant Agent as AI Agent<br/>(Claude)
    participant Client as MCP Client<br/>(CIMD: https://mcpclient.ai/...)
    participant Server as FrontMCP Server
    participant User as End User<br/>(john@example.com)
    participant GitHub as GitHub API

    Agent->>Client: "Create an issue for bug #123"

    Note over Client,Server: Step 1: Client Discovery
    Client->>Server: GET /.well-known/oauth-authorization-server
    Server-->>Client: OAuth metadata (endpoints)

    Note over Client,User: Step 2: User Authorization
    Client->>Server: /authorize?client_id=https://mcpclient.ai/oauth/metadata.json
    Server->>Server: Fetch & validate CIMD
    Server->>User: "Claude MCP Client wants to access GitHub tools"
    User->>Server: Approve (selects github-app)
    Server-->>Client: Authorization code
    Client->>Server: Exchange for token
    Server-->>Client: Access token

    Note over Agent,GitHub: Step 3: Authorized Tool Use
    Agent->>Client: create_issue(title: "Bug #123")
    Client->>Server: Tool call + access token
    Server->>Server: Verify: github-app in authorizedApps? ✓
    Server->>GitHub: Create issue (using stored credentials)
    GitHub-->>Server: Issue created
    Server-->>Client: {issueNumber: 456}
    Client-->>Agent: "Created issue #456"
```

### What Each Layer Contains

**Layer 1 - CLIENT (CIMD at <https://frontegg.com/oauth/metadata.json>):**

```json
{
  "client_id": "https://mcpclient.ai/oauth/metadata.json",
  "client_name": "Claude MCP Client",
  "redirect_uris": ["https://mcpclient.ai/callback"],
  "logo_uri": "https://mcpclient.ai/logo.png"
}
```

**Layer 2 - USER (from OAuth token):**

```json
{
  "sub": "user_john_123",
  "email": "john@example.com",
  "name": "John Doe"
}
```

**Layer 3 - PERMISSIONS (from consent):**

```json
{
  "scope": "mcp:tools",
  "authorized_apps": ["github-app"],
  "authorized_tools": ["create_issue", "list_repos"]
}
```

### Example FrontMCP Server Configuration

```typescript
import { FrontMcpServer } from '@frontmcp/sdk';

const server = new FrontMcpServer({
  auth: {
    mode: 'orchestrated',
    cimd: {
      enabled: true,
      security: {
        blockPrivateIPs: true,
        allowedDomains: ['*.verified-clients.mcp'],
      },
    },
  },
});
```

### Why This Matters

- **No Pre-Registration Required**: The MCP client doesn't need to register with every MCP server it wants to use
- **Verifiable Identity**: The authorization server fetches and validates the client's metadata from its published URL
- **User Transparency**: The consent screen shows the verified client name and information from the metadata document
- **Decentralized Trust**: Each MCP client controls its own metadata, enabling a decentralized ecosystem

## Understanding the Identity Layers

CIMD is often confused with user authentication, but it serves a different purpose. FrontMCP uses a **three-layer identity model**:

### The Three Layers

| Layer           | What It Identifies         | How It's Represented                                        | Purpose                                 |
| --------------- | -------------------------- | ----------------------------------------------------------- | --------------------------------------- |
| **CLIENT**      | The MCP client application | CIMD URL (e.g., `https://mcpclient.ai/oauth/metadata.json`) | Verifies which app is requesting access |
| **USER**        | The person authorizing     | OAuth token claims (`sub`, `name`, `email`)                 | Identifies who is granting permissions  |
| **PERMISSIONS** | What can be accessed       | OAuth scopes + authorized apps/tools                        | Controls what actions are allowed       |

### Visual Representation

```mermaid
flowchart TB
    subgraph "Layer 1: CLIENT (CIMD)"
        CIMD["CIMD Metadata<br/>client_name: 'Claude MCP Client'<br/>redirect_uris: [...]"]
    end

    subgraph "Layer 2: USER (OAuth Token)"
        USER["User Identity<br/>sub: 'user123'<br/>email: 'user@example.com'"]
    end

    subgraph "Layer 3: PERMISSIONS"
        PERMS["Authorized Access<br/>scopes: ['mcp:tools']<br/>authorizedApps: ['github-app']<br/>authorizedTools: ['create_issue']"]
    end

    CIMD --> |"Identifies the app"| TOKEN
    USER --> |"Identifies the person"| TOKEN
    PERMS --> |"Defines what's allowed"| TOKEN
    TOKEN["Access Token<br/>Combines all three layers"]
```

### Key Insight: CIMD ≠ User Identity

- **CIMD identifies the CLIENT APPLICATION** (e.g., "Claude MCP Client")
- **OAuth token identifies the USER** (e.g., <john@example.com>)
- **The token is bound to BOTH**: issued for a specific user via a specific client

## CIMD vs Standard OAuth

CIMD changes **how clients are registered**, not the OAuth flow itself. You still get an access token with user identity.

| Aspect                  | Standard OAuth                            | CIMD                                                   |
| ----------------------- | ----------------------------------------- | ------------------------------------------------------ |
| **Client Registration** | Pre-register with server, get `client_id` | Self-host metadata at a URL                            |
| **Client ID Format**    | Opaque string (`client_abc123`)           | HTTPS URL (`https://mcpclient.ai/oauth/metadata.json`) |
| **Metadata Storage**    | On authorization server's database        | Hosted by the client                                   |
| **Adding New Clients**  | Requires server admin action              | Client just publishes JSON file                        |
| **Token Contains**      | User identity + scopes                    | Same! User identity + scopes                           |
| **Who Approves**        | End user via consent screen               | Same! End user via consent screen                      |

### What Stays the Same

The core OAuth flow is identical:

1. User authenticates
2. User consents to permissions
3. Token is issued with user identity and scopes
4. Token is used to call protected tools

### What Changes

Only the **client identification** step:

- **Standard**: Server looks up `client_id` in its database
- **CIMD**: Server fetches metadata from the `client_id` URL

## Tool-Specific Permissions

When a tool requires specific permissions, the flow works like this:

### How Permissions Are Granted

```mermaid
sequenceDiagram
    participant User as End User
    participant Client as MCP Client
    participant Server as FrontMCP Server
    participant Tool as Protected Tool

    Note over User,Tool: Authorization Phase
    Client->>Server: /authorize (CIMD client_id)
    Server->>User: Consent screen:<br/>"Allow access to GitHub tools?"
    User->>Server: Approve specific apps/tools
    Server->>Client: Token with authorizedApps

    Note over User,Tool: Usage Phase
    Client->>Server: Call create_issue tool + token
    Server->>Server: Check: Is 'github-app' in authorizedApps?
    alt App is authorized
        Server->>Tool: Execute tool
        Tool-->>Server: Result
        Server-->>Client: Success
    else App not authorized
        Server-->>Client: AuthorizationRequiredError<br/>{authUrl: "/authorize?..."}
    end
```

### Token Structure with Tool Permissions

```json
{
  "sub": "user123",
  "client_id": "https://mcpclient.ai/oauth/metadata.json",
  "scope": "mcp:tools",
  "authorized_apps": {
    "github-app": {
      "id": "github-app",
      "toolIds": ["create_issue", "list_repos"]
    }
  },
  "authorized_tool_ids": ["create_issue", "list_repos"]
}
```

### Progressive Authorization

If a tool requires authorization the user hasn't granted yet:

1. Tool call returns `AuthorizationRequiredError` with an `authUrl` (an `isError` result whose text names it, or a
   URL-mode elicitation for a client that declared one)
2. The user opens `authUrl`
3. User grants additional permissions
4. Client retries the tool call with updated token

## Configuration

```typescript
import { CimdService } from '@frontmcp/sdk';

const cimdService = new CimdService(logger, {
  // Enable/disable CIMD support (default: true)
  enabled: true,

  // Cache settings
  cache: {
    defaultTtlMs: 3600_000, // 1 hour default
    maxTtlMs: 86400_000, // 24 hours max
    minTtlMs: 60_000, // 1 minute min
  },

  // Security settings
  security: {
    blockPrivateIPs: true, // SSRF protection (default: true)
    allowedDomains: ['trusted.com'], // Optional allow-list
    blockedDomains: ['blocked.com'], // Optional block-list
    warnOnLocalhostRedirects: true, // Warn on dev clients (default: true)
  },

  // Network settings
  network: {
    timeoutMs: 5000, // 5 second timeout
    maxResponseSizeBytes: 65536, // 64KB max response
  },
});
```

### Configuration Options

| Option                              | Default               | Description                                                          |
| ----------------------------------- | --------------------- | -------------------------------------------------------------------- |
| `enabled`                           | `true`                | Enable CIMD support                                                  |
| `cache.defaultTtlMs`                | `3600000` (1 hour)    | Default cache TTL when no headers present                            |
| `cache.maxTtlMs`                    | `86400000` (24 hours) | Maximum TTL even if server suggests longer                           |
| `cache.minTtlMs`                    | `60000` (1 minute)    | Minimum TTL even if server suggests shorter                          |
| `security.blockPrivateIPs`          | `true`                | Block private/internal IP addresses                                  |
| `security.allowedDomains`           | `undefined`           | If set, only these domains can host CIMD; an empty list permits none |
| `security.blockedDomains`           | `undefined`           | These domains cannot host CIMD                                       |
| `security.warnOnLocalhostRedirects` | `true`                | Log warning for localhost-only redirect URIs                         |
| `network.timeoutMs`                 | `5000` (5s)           | Request timeout                                                      |
| `network.maxResponseSizeBytes`      | `65536` (64KB)        | Maximum response body size                                           |

## Client Metadata Document Format

The metadata document is a JSON file hosted at the client's URL:

```json
{
  "client_id": "https://example.com/oauth/client-metadata.json",
  "client_name": "My MCP Client",
  "redirect_uris": ["https://example.com/callback", "http://localhost:8080/callback"],
  "token_endpoint_auth_method": "none",
  "grant_types": ["authorization_code"],
  "response_types": ["code"],
  "client_uri": "https://example.com",
  "logo_uri": "https://example.com/logo.png",
  "tos_uri": "https://example.com/terms",
  "policy_uri": "https://example.com/privacy",
  "scope": "read write",
  "contacts": ["admin@example.com"]
}
```

### Required Fields

| Field           | Type       | Description                                                 |
| --------------- | ---------- | ----------------------------------------------------------- |
| `client_id`     | `string`   | **MUST** match the URL from which this document was fetched |
| `client_name`   | `string`   | Human-readable name of the client                           |
| `redirect_uris` | `string[]` | Array of allowed redirect URIs (at least one, see below)    |

### Optional Fields

| Field                        | Type       | Default     | Description                                                                        |
| ---------------------------- | ---------- | ----------- | ---------------------------------------------------------------------------------- |
| `token_endpoint_auth_method` | `string`   | `"none"`    | `none` (public client) or `private_key_jwt` (see below); `client_secret_*` refused |
| `grant_types`                | `string[]` | both grants | `authorization_code`, `refresh_token` for refresh tokens, and the jwt-bearer grant |
| `response_types`             | `string[]` | `["code"]`  | OAuth response types                                                               |
| `client_uri`                 | `string`   | -           | URL of the client's home page                                                      |
| `logo_uri`                   | `string`   | -           | URL of the client's logo image                                                     |
| `jwks_uri`                   | `string`   | -           | URL of the client's JWKS (for `private_key_jwt`); not with `jwks`                  |
| `jwks`                       | `object`   | -           | Inline JWKS `{ keys: [...] }` (for `private_key_jwt`); not with `jwks_uri`         |
| `tos_uri`                    | `string`   | -           | URL of the terms of service                                                        |
| `policy_uri`                 | `string`   | -           | URL of the privacy policy                                                          |
| `scope`                      | `string`   | -           | Requested OAuth scopes                                                             |
| `contacts`                   | `string[]` | -           | Array of contact email addresses                                                   |
| `software_statement`         | `string`   | -           | Signed JWT software statement                                                      |
| `software_id`                | `string`   | -           | Unique identifier for the client software                                          |
| `software_version`           | `string`   | -           | Version of the client software                                                     |

A document whose `grant_types` has `urn:ietf:params:oauth:grant-type:jwt-bearer` and not `authorization_code` is for
ID-JAGs (`auth.assertionGrants`) alone: it may leave out `redirect_uris` and have an empty `response_types`, and it is
taken at the token endpoint for that grant only.

### Confidential Clients: `private_key_jwt`

A document that declares `"token_endpoint_auth_method": "private_key_jwt"` makes its client confidential: every
request it sends to `/oauth/token`, code exchange and refresh alike, carries a client assertion (RFC 7523 §2.2):

```text
client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer
client_assertion=<JWT>
```

`client_id` may be left out; the assertion's `sub` names the client (RFC 7521 §4.2). The JWT must be signed with a
key from the document's `jwks` or `jwks_uri` (exactly one of them), and is accepted only when:

- its `alg` is asymmetric: `RS256/384/512`, `PS256/384/512`, `ES256/384/512` or `EdDSA` (never `none` or `HS*`);
- its `kid`, when given, names a key in the set;
- `iss` and `sub` both equal the `client_id`;
- its `typ`, when given, is `JWT` or `client-authentication+jwt`, so no other token of the same key counts as one;
- `aud` is the `issuer` of the authorization server metadata, character for character and as the only value (RFC 10070);
- `exp` is present and at most 10 minutes ahead, and `nbf` and `iat`, when present, aren't in the future (30 seconds
  of clock skew allowed);
- `jti` is present and hasn't been used before. Each `jti` is kept, in the server's token storage, until the
  assertion expires.

Anything else answers `400 invalid_client` (`Client authentication failed`); the server log names the check that
failed. `jwks_uri` is fetched with the same protections as the document (HTTPS, SSRF guard on every hop, redirect
policy, `network.timeoutMs`, `network.maxResponseSizeBytes`), and the key set is cached in memory for the TTL its
cache headers give, within `cache.minTtlMs` and `cache.maxTtlMs`. An assertion naming a `kid` the cached set lacks
fetches the set again, at most once every 30 seconds, so a rotated key works right away.

The authorization server metadata lists `private_key_jwt` in `token_endpoint_auth_methods_supported`, and the
algorithms in `token_endpoint_auth_signing_alg_values_supported`. Pin `FRONTMCP_PUBLIC_URL` (or `local.issuer`) in
production, so the issuer an assertion must name doesn't follow the request's `Host`.

Some clients name the token endpoint instead of the issuer. `clientAssertions.tokenEndpointAudienceClients` lists the
ones that may, with the `token_endpoint` of the metadata as the only value of `aud`. By default these are ChatGPT
(`https://chatgpt.com/oauth/`), whose documentation says that it signs for the token endpoint, and Claude
(`https://claude.ai/oauth/mcp-oauth-client-metadata/`), whose documentation doesn't name an audience. An entry is a
client id, or a URL ending in `/` for every client known by a URL below it. The list replaces the default one, and `[]`
holds every client to the issuer. The log names each client that uses the exception once.

```typescript
import { TOKEN_ENDPOINT_AUDIENCE_CLIENTS } from '@frontmcp/sdk';

auth: {
  mode: 'local',
  clientAssertions: {
    tokenEndpointAudienceClients: [...TOKEN_ENDPOINT_AUDIENCE_CLIENTS, 'https://client.example.com/oauth/client.json'],
  },
}
```

## Security Features

### SSRF Protection

When `security.blockPrivateIPs` is enabled (default), the following addresses are blocked:

**IPv4 Blocked Ranges:**

| Range             | Description                               |
| ----------------- | ----------------------------------------- |
| `127.0.0.0/8`     | Loopback addresses                        |
| `10.0.0.0/8`      | Private Class A                           |
| `172.16.0.0/12`   | Private Class B (172.16.x.x - 172.31.x.x) |
| `192.168.0.0/16`  | Private Class C                           |
| `169.254.0.0/16`  | Link-local addresses                      |
| `0.0.0.0/8`       | Current network                           |
| `224.0.0.0/4`     | Multicast (224.x.x.x - 239.x.x.x)         |
| `255.255.255.255` | Broadcast                                 |

**IPv6 Blocked Ranges:**

| Range            | Description                              |
| ---------------- | ---------------------------------------- |
| `::1`            | Loopback                                 |
| `::`             | Unspecified                              |
| `fe80::/10`      | Link-local                               |
| `fc00::/7`       | Unique local (ULA)                       |
| `::ffff:x.x.x.x` | IPv4-mapped (checked against IPv4 rules) |

**Hostname Blocking:**

- `localhost`
- `localhost.localdomain`
- `*.localhost`

### Domain Allow/Block Lists

```typescript
// Only allow specific trusted domains
security: {
  allowedDomains: ['trusted.example.com', '*.mycompany.com'],
}

// Block specific domains
security: {
  blockedDomains: ['malicious.com', '*.untrusted.org'],
}
```

Domain matching supports:

- **Exact match**: `example.com` matches only `example.com`
- **Subdomain match**: `example.com` also matches `sub.example.com`
- **Wildcard**: `*.example.com` matches `sub.example.com` and `example.com`

### Response Size Limits

Documents larger than `maxResponseSizeBytes` (default 64KB) are rejected to prevent resource exhaustion attacks.

### Request Timeouts

Requests that take longer than `timeoutMs` (default 5 seconds) are aborted.

## HTTP Caching

The CIMD service respects HTTP caching headers to minimize network requests:

### Cache-Control Support

```
Cache-Control: max-age=3600        → Cache for 1 hour
Cache-Control: s-maxage=7200       → Cache for 2 hours (shared cache)
Cache-Control: no-cache            → Use minimum TTL
Cache-Control: no-store            → Use minimum TTL
```

The `Age` header is subtracted from `max-age` if present.

### Conditional Requests

When a cached entry has an `ETag` or `Last-Modified` header, the service sends conditional requests:

```
If-None-Match: "abc123"            → Server returns 304 if unchanged
If-Modified-Since: Wed, 01 Jan...  → Server returns 304 if unchanged
```

A `304 Not Modified` response refreshes the cache TTL without re-downloading the document.

### TTL Bounds

The computed TTL is always clamped to the configured bounds:

```typescript
finalTtl = Math.max(minTtlMs, Math.min(maxTtlMs, serverSuggestedTtl));
```

## API Reference

### CimdService

```typescript
class CimdService {
  // Check if a client_id is a CIMD URL
  isCimdClientId(clientId: string): boolean;

  // Resolve a client_id to its metadata document
  async resolveClientMetadata(clientId: string): Promise<CimdResolutionResult>;

  // Validate that a redirect_uri is registered
  validateRedirectUri(redirectUri: string, metadata: ClientMetadataDocument): void;

  // Refuse a document whose token endpoint auth method, grant types or response types this server can't honor
  assertSupportedClient(metadata: ClientMetadataDocument): void;

  // Authenticate a private_key_jwt client by its client assertion (RFC 7523)
  async verifyClientAssertion(metadata: ClientMetadataDocument, check: ClientAssertionCheck): Promise<void>;

  // Clear cache (specific client or all)
  clearCache(clientId?: string): void;

  // Get cache statistics
  getCacheStats(): { size: number };

  // Whether CIMD is enabled
  get enabled(): boolean;
}
```

### Exported Types

```typescript
// Document schema and type
// Configuration schemas and types

// Resolution result

// Cache types
import {
  CimdCache,
  cimdCacheConfigSchema,
  cimdConfigSchema,
  cimdNetworkConfigSchema,
  cimdSecurityConfigSchema,
  clientMetadataDocumentSchema,
  type CacheableHeaders,
  type CimdCacheConfig,
  type CimdCacheEntry,
  type CimdConfig,
  type CimdConfigInput,
  type CimdNetworkConfig,
  type CimdResolutionResult,
  type CimdSecurityConfig,
  type ClientMetadataDocument,
  type ClientMetadataDocumentInput,
} from '@frontmcp/sdk';
```

### Utility Functions

```typescript
import {
  checkSsrfProtection, // Check hostname against SSRF rules
  hasOnlyLocalhostRedirectUris, // Check for dev-only redirects
  isCimdClientId, // Check if string is a CIMD URL
  validateClientIdUrl, // Validate URL (throws on error)
} from '@frontmcp/sdk';
```

## Error Handling

### Error Classes

| Error                       | HTTP Status | Description                                           |
| --------------------------- | ----------- | ----------------------------------------------------- |
| `InvalidClientIdUrlError`   | 400         | Invalid CIMD URL format (HTTP, missing path, etc.)    |
| `CimdFetchError`            | 502         | Failed to fetch document (network error, HTTP error)  |
| `CimdValidationError`       | 400         | Document failed schema validation                     |
| `CimdClientIdMismatchError` | 400         | `client_id` in document doesn't match URL             |
| `CimdSecurityError`         | 403         | URL blocked by security policy                        |
| `RedirectUriMismatchError`  | 400         | `redirect_uri` not registered for client              |
| `CimdResponseTooLargeError` | 502         | Response exceeds size limit                           |
| `CimdDisabledError`         | 400         | CIMD disabled but CIMD client_id used                 |
| `CimdClientAssertionError`  | 401         | `private_key_jwt` client assertion missing or refused |

### Example Error Handling

```typescript
import { CimdError, CimdFetchError, CimdSecurityError, InvalidClientIdUrlError } from '@frontmcp/sdk';

try {
  const result = await cimdService.resolveClientMetadata(clientId);
} catch (error) {
  if (error instanceof InvalidClientIdUrlError) {
    // Invalid URL format
    console.error('Invalid client_id URL:', error.reason);
  } else if (error instanceof CimdSecurityError) {
    // Blocked by security policy
    console.error('Security error:', error.securityReason);
  } else if (error instanceof CimdFetchError) {
    // Network/HTTP error
    console.error('Fetch failed:', error.httpStatus);
  } else if (error instanceof CimdError) {
    // Other CIMD error
    console.error('CIMD error:', error.message);
  }
}
```

## Usage Example

```typescript
import { CimdService } from '@frontmcp/sdk';

// In your OAuth authorize flow
async function handleAuthorizeRequest(clientId: string, redirectUri: string) {
  const cimd = new CimdService(logger);

  // Check if this is a CIMD client
  if (!cimd.isCimdClientId(clientId)) {
    // Traditional client_id - look up in database
    return lookupClient(clientId);
  }

  // Resolve CIMD metadata
  const result = await cimd.resolveClientMetadata(clientId);

  if (!result.isCimdClient || !result.metadata) {
    throw new Error('Failed to resolve CIMD client');
  }

  // Validate redirect_uri
  cimd.validateRedirectUri(redirectUri, result.metadata);

  // Return client info for the authorize flow
  return {
    clientId: result.metadata.client_id,
    clientName: result.metadata.client_name,
    redirectUri: redirectUri,
    logoUri: result.metadata.logo_uri,
  };
}
```
