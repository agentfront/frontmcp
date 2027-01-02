# FrontMCP Authentication System

This document describes the FrontMCP authentication architecture, flows, and implementation details.

## Table of Contents

- [Overview](#overview)
- [Authentication Modes](#authentication-modes)
- [Architecture](#architecture)
- [OAuth 2.1 Flows](#oauth-21-flows)
- [Dynamic Client Registration (DCR)](#dynamic-client-registration-dcr)
- [Nested Application Authentication](#nested-application-authentication)
- [Assertion Grants (ID-JAG and WAG)](#assertion-grants-id-jag-and-wag)
- [JWT and JWKS](#jwt-and-jwks)
- [Session Management](#session-management)
- [Configuration](#configuration)

---

## Overview

FrontMCP implements a three-tier authentication system designed for flexibility and security:

```mermaid
graph TB
  subgraph "Authentication Modes"
    Public["Public Mode<br/>Anonymous Access"]
    Transparent["Transparent Mode<br/>Pass-through Tokens"]
    Orchestrated["Orchestrated Mode<br/>Local Auth Server"]
  end

  subgraph "Orchestrated Types"
    Local["Local<br/>Self-contained Auth"]
    Remote["Remote<br/>Proxy to Upstream IdP"]
  end

  Orchestrated --> Local
  Orchestrated --> Remote
```

### Key Features

- **OAuth 2.1 Compliant**: PKCE required (S256), authorization code flow only
- **JWT-based**: Gateway access tokens are signed with HS256 and the instance secret (`JWT_SECRET`), or with `signKey` when set (`local.signKey` in local and remote mode); RS256/ES256 apply to external JWTs verified by `JwksService` (transparent-mode upstream tokens)
- **Flexible Storage**: In-memory (dev) or Redis (production)
- **Session Support**: Both stateful and stateless session modes
- **Discovery**: Standard `.well-known` endpoints for OAuth and JWKS

---

## Security & Limitations

> **WARNING**: This section documents intentional security shortcuts for development convenience. Review carefully before deploying to production.

### Development-Only Features

| Feature                | Description                                                                 | Production Risk                                                 |
| ---------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------- |
| **Default JWT Secret** | If `JWT_SECRET` env var is not set, a random in-process secret is generated | Tokens become invalid on restart; predictable in some scenarios |
| **In-Memory Storage**  | `InMemoryAuthorizationStore` loses all data on restart                      | Session loss; not suitable for multi-instance deployments       |
| **Localhost DCR**      | Dynamic Client Registration only allows localhost redirect URIs             | N/A - disabled in production by default                         |
| **Demo Login Page**    | Built-in login page accepts any email without validation                    | Must be replaced with real identity provider                    |

### When NOT to Use Each Mode

| Mode                    | Do NOT Use When                                          |
| ----------------------- | -------------------------------------------------------- |
| **Public**              | You need user identity, audit trails, or access control  |
| **Transparent**         | You need to orchestrate tokens across multiple providers |
| **Orchestrated Local**  | You're running multiple server instances without Redis   |
| **Orchestrated Remote** | The upstream IdP doesn't support the required scopes     |

### What Verification is Skipped

| Scenario                                | Skipped Verification        | Why                              |
| --------------------------------------- | --------------------------- | -------------------------------- |
| Public mode with `allowAnonymous: true` | Token verification entirely | Anonymous access by design       |
| `type: 'local'` without IdP             | User authentication         | Demo login only validates format |
| Missing `expectedAudience`              | Audience claim validation   | Defaults to issuer URL           |
| In-memory JWKS                          | Key persistence             | Keys regenerate on restart       |

### Production Deployment Checklist

- [ ] Set `JWT_SECRET` environment variable (min 32 bytes, high entropy)
- [ ] Configure Redis for `AuthorizationStore` and `TokenStorage`
- [ ] Replace demo login page with real identity provider
- [ ] Set explicit `expectedAudience` matching your resource server
- [ ] Enable HTTPS (required for OAuth 2.1 compliance)
- [ ] Configure rate limiting on `/oauth/register` and `/oauth/token`
- [ ] Review `publicAccess.tools` whitelist if using public mode
- [ ] Test token refresh flows under load
- [ ] Set up monitoring for token verification failures

---

## Authentication Modes

### 1. Public Mode (`mode: 'public'`)

No authentication required. All users get anonymous sessions.

```typescript
const auth: AuthOptionsInput = {
  mode: 'public',
  sessionTtl: 3600, // 1 hour default
  anonymousScopes: ['anonymous'],
};
```

**Use case**: Public APIs, development, testing

```mermaid
sequenceDiagram
  participant Client
  participant FrontMCP
  Client ->> FrontMCP: Request without token
  FrontMCP ->> FrontMCP: Generate anonymous JWT
  FrontMCP -->> Client: Response + anonymous session
```

### 2. Transparent Mode (`mode: 'transparent'`)

Pass-through OAuth tokens from a remote identity provider. FrontMCP validates tokens against the upstream provider's JWKS.

```typescript
const auth: AuthOptionsInput = {
  mode: 'transparent',
  remote: {
    provider: 'https://auth.example.com',
    jwksUri: 'https://auth.example.com/.well-known/jwks.json',
  },
  allowAnonymous: false,
};
```

**Use case**: Integrating with existing IdP (Auth0, Okta, etc.)

```mermaid
sequenceDiagram
  participant Client
  participant FrontMCP
  participant IdP as Identity Provider
  Client ->> IdP: Authenticate
  IdP -->> Client: Access Token (JWT)
  Client ->> FrontMCP: Request + Bearer token
  FrontMCP ->> IdP: Fetch JWKS (cached)
  FrontMCP ->> FrontMCP: Verify JWT signature
  FrontMCP -->> Client: Response
```

### 3. Orchestrated Mode (`mode: 'orchestrated'`)

FrontMCP acts as a full OAuth 2.1 authorization server.

#### Local Type (`type: 'local'`)

Self-contained auth server with its own user management.

```typescript
const auth: AuthOptionsInput = {
  mode: 'orchestrated',
  type: 'local',
  allowDefaultPublic: false,
  consent: true,
  tokenStorage: { type: 'memory' },
};
```

#### Remote Type (`type: 'remote'`)

Local auth server that proxies to an upstream IdP for user authentication.

```typescript
const auth: AuthOptionsInput = {
  mode: 'orchestrated',
  type: 'remote',
  remote: {
    provider: 'https://auth.example.com',
    clientId: 'my-client-id',
    clientSecret: 'secret',
  },
  allowDefaultPublic: false,
};
```

---

## Architecture

### Component Overview

```mermaid
graph TB
  subgraph "Entry Layer"
    HTTP[HTTP Request]
  end

  subgraph "Auth Registry"
    AR[AuthRegistry]
    LP[LocalPrimaryAuth]
    RP[RemotePrimaryAuth]
  end

  subgraph "OAuth Flows"
    Authorize["/oauth/authorize"]
    Callback["/oauth/callback"]
    Token["/oauth/token"]
    Register["/oauth/register"]
  end

  subgraph "Well-Known"
    AS["/.well-known/oauth-authorization-server"]
    JWKS["/.well-known/jwks.json"]
    PRM["/.well-known/oauth-protected-resource"]
  end

  subgraph "Services"
    JwksService[JwksService]
    AuthStore[AuthorizationStore]
    SessionSvc[SessionService]
  end

  subgraph "Storage"
    Memory[In-Memory Store]
    Redis[Redis Store]
  end

  HTTP --> AR
  AR --> LP
  AR --> RP
  LP --> Authorize
  LP --> Callback
  LP --> Token
  LP --> Register
  LP --> AS
  LP --> JWKS
  LP --> PRM
  LP --> JwksService
  LP --> AuthStore
  AuthStore --> Memory
  AuthStore --> Redis
  RP --> JwksService
```

### File Structure

```
auth/
├── auth.registry.ts          # Main auth registry, creates providers
├── auth.utils.ts             # Auth utility functions
├── path.utils.ts             # URL/path utilities
│
├── instances/
│   ├── instance.local-primary-auth.ts   # LocalPrimaryAuth (public/orchestrated)
│   └── instance.remote-primary-auth.ts  # RemotePrimaryAuth (transparent)
│
├── flows/
│   ├── oauth.authorize.flow.ts    # GET /oauth/authorize
│   ├── oauth.callback.flow.ts     # GET /oauth/callback (login callback)
│   ├── oauth.token.flow.ts        # POST /oauth/token
│   ├── oauth.register.flow.ts     # POST /oauth/register (DCR)
│   ├── session.verify.flow.ts     # Session/token verification
│   ├── well-known.oauth-authorization-server.flow.ts
│   ├── well-known.jwks.flow.ts
│   └── well-known.prm.flow.ts
│
├── oauth/flows/               # OAuth endpoint stubs (not yet implemented)
│   ├── oauth.introspect.flow.ts   # POST /oauth/introspect
│   ├── oauth.revoke.flow.ts       # POST /oauth/revoke
│   ├── oauth.par.flow.ts          # POST /oauth/par (PAR)
│   ├── oauth.device-authorization.flow.ts
│   └── oauth.userinfo.flow.ts
│
├── jwks/
│   ├── index.ts
│   ├── jwks.service.ts       # JWKS management, key generation, verification
│   ├── jwks.types.ts
│   └── jwks.utils.ts
│
├── session/
│   ├── authorization.store.ts     # Auth code & refresh token storage
│   ├── session.service.ts
│   ├── session.transport.ts
│   ├── token.vault.ts
│   ├── token.refresh.ts
│   └── utils/
│       ├── auth-token.utils.ts
│       ├── session-id.utils.ts
│       └── tiny-ttl-cache.ts
│
└── authorization/
    ├── authorization.class.ts
    ├── public.authorization.ts
    ├── transparent.authorization.ts
    └── orchestrated.authorization.ts
```

---

## OAuth 2.1 Flows

### Authorization Code Flow with PKCE

```mermaid
sequenceDiagram
  participant User
  participant Client
  participant FrontMCP as FrontMCP Auth Server
  participant Store as Authorization Store
  Note over Client: Generate PKCE<br/>code_verifier & code_challenge
  Client ->> FrontMCP: GET /oauth/authorize<br/>response_type=code<br/>client_id, redirect_uri<br/>code_challenge (S256)<br/>scope, state
  FrontMCP ->> Store: Store pending authorization
  FrontMCP -->> User: Show login page
  User ->> FrontMCP: POST credentials (email)
  FrontMCP ->> FrontMCP: Validate user
  FrontMCP ->> Store: Create authorization code<br/>(60s TTL, single-use)
  FrontMCP -->> Client: Redirect to redirect_uri<br/>?code=xxx&state=yyy
  Client ->> FrontMCP: POST /oauth/token<br/>grant_type=authorization_code<br/>code, redirect_uri<br/>client_id, code_verifier
  FrontMCP ->> Store: Get & validate code
  FrontMCP ->> FrontMCP: Verify PKCE<br/>SHA256(code_verifier) == code_challenge
  FrontMCP ->> Store: Mark code as used
  FrontMCP ->> FrontMCP: Sign access token (JWT)
  FrontMCP ->> Store: Store refresh token
  FrontMCP -->> Client: { access_token, refresh_token, expires_in }
```

### Refresh Token Flow

```mermaid
sequenceDiagram
  participant Client
  participant FrontMCP
  participant Store as Authorization Store
  Client ->> FrontMCP: POST /oauth/token<br/>grant_type=refresh_token<br/>refresh_token, client_id
  FrontMCP ->> Store: Get refresh token
  FrontMCP ->> FrontMCP: Validate token<br/>(not expired, not revoked, client matches)
  FrontMCP ->> FrontMCP: Sign new access token
  FrontMCP ->> Store: Rotate refresh token<br/>(revoke old, create new in the same grant)
  FrontMCP -->> Client: { access_token, refresh_token, expires_in }
```

### Token Verification

```mermaid
sequenceDiagram
  participant Client
  participant FrontMCP
  participant JwksService
  Client ->> FrontMCP: Request + Bearer token

  alt Public/Orchestrated Mode
    FrontMCP ->> JwksService: Get gateway JWKS
    FrontMCP ->> FrontMCP: Verify JWT locally
  else Transparent Mode
    FrontMCP ->> JwksService: Get provider JWKS (cached)
    Note over JwksService: Fetch from jwksUri or<br/>discover via .well-known
    FrontMCP ->> FrontMCP: Verify JWT against provider
  end

  alt Valid Token
    FrontMCP ->> FrontMCP: Extract claims (sub, scopes, etc.)
    FrontMCP -->> Client: Authorized response
  else Invalid Token
    FrontMCP -->> Client: 401 Unauthorized<br/>WWW-Authenticate header
  end
```

A token FrontMCP signs in local and remote mode names the issuer of a user a provider named in `sub_id` (RFC 9493, `iss_sub` format), beside the unchanged `sub`, and a user local mode named itself in `sub_id` of the `opaque` format. Verification reads it only from such a token: a user of another issuer than remote mode's `provider` gets `principalIssuer`, which keys per-caller state by issuer and subject, names the user in authorities rules (`user.sub` is then `issuer-principal:<encoded issuer>:<sub>`, `user.subject` the subject alone), and limits the tenants the token may name to those `auth.issuerTenants` lists. In transparent mode `principalIssuer` comes from the token's `iss` as before, and `sub_id` is ignored. An access token issued by an earlier release names no issuer, so until it expires its user is still the caller `sub`. What was kept for a user under the bare `sub` is not found once they are named by issuer and subject, and signing in again does not bring it back.

---

## Dynamic Client Registration (DCR)

Dynamic Client Registration (RFC 7591) allows OAuth clients to register programmatically without manual configuration.

### How DCR Works

```mermaid
sequenceDiagram
  participant Client as MCP Client
  participant FrontMCP as FrontMCP Auth Server
  participant Store as Client Registry
  Note over Client: Client needs to connect<br/>to FrontMCP server
  Client ->> FrontMCP: GET /.well-known/oauth-authorization-server
  FrontMCP -->> Client: { registration_endpoint: "/oauth/register", ... }
  Client ->> FrontMCP: POST /oauth/register<br/>{ redirect_uris, client_name,<br/> grant_types, response_types }
  FrontMCP ->> FrontMCP: Validate request
  FrontMCP ->> Store: Store client metadata
  FrontMCP -->> Client: { client_id, client_secret?,<br/> client_id_issued_at, ... }
  Note over Client: Client now has credentials<br/>for OAuth flow
  Client ->> FrontMCP: GET /oauth/authorize<br/>client_id=xxx, ...
```

### Registration Request

```typescript
// POST /oauth/register
{
  // Required: at least one redirect URI
  "redirect_uris"
:
  ["http://localhost:3000/callback"],

    // Optional: client authentication method
    // "none" for public clients (default)
    // "client_secret_basic" or "client_secret_post" for confidential
    "token_endpoint_auth_method"
:
  "none",

    // Optional: grant types (default: ["authorization_code"])
    "grant_types"
:
  ["authorization_code", "refresh_token"],

    // Optional: response types (default: ["code"])
    "response_types"
:
  ["code"],

    // Optional: human-readable name
    "client_name"
:
  "My MCP Application",

    // Optional: requested scopes
    "scope"
:
  "read write"
}
```

### Registration Response

```typescript
// 201 Created
{
  "client_id"
:
  "550e8400-e29b-41d4-a716-446655440000",
    "client_secret"
:
  "dGhpcyBpcyBhIHNlY3JldA",  // Example placeholder only (base64: "this is a secret"), not a real credential
    "client_id_issued_at"
:
  1234567890,
    "client_secret_expires_at"
:
  0,  // 0 = never expires
    "token_endpoint_auth_method"
:
  "none",
    "grant_types"
:
  ["authorization_code", "refresh_token"],
    "response_types"
:
  ["code"],
    "redirect_uris"
:
  ["http://localhost:3000/callback"],
    "client_name"
:
  "My MCP Application",
    "scope"
:
  "read write"
}
```

### Client Validation

After registration, the client_id is validated in `/oauth/authorize`:

```mermaid
graph TD
  A["/oauth/authorize request"] --> B{client_id registered?}
  B -->|Yes| C{redirect_uri matches?}
  B -->|No| D[Error: invalid_client]
  C -->|Yes| E[Continue flow]
  C -->|No| F[Error: invalid_redirect_uri]
```

### Security Considerations

| Aspect                      | Implementation                           |
| --------------------------- | ---------------------------------------- |
| **Dev Mode Only**           | DCR is disabled in production by default |
| **Redirect URI Validation** | Only localhost URIs allowed in dev       |
| **Client Secret**           | Generated for confidential clients only  |
| **Rate Limiting**           | Should be applied to prevent abuse       |

---

## Progressive Authorization & Nested Applications

FrontMCP implements a hierarchical authorization model with three levels:

1. **Global Auth** - Server-level authentication
2. **App Auth** - Per-application authentication (child apps, OpenAPI adapters)
3. **Tool/Resource Auth** - Per-tool authorization requirements

### Authorization Hierarchy

```mermaid
graph TB
  subgraph "Server Level"
    Global["Global Auth<br/>https://my-server"]
  end

  subgraph "App Level"
    App1["Slack App<br/>/slack<br/>standalone: true"]
    App2["CRM App<br/>/crm<br/>Auth0"]
    App3["Analytics<br/>/analytics<br/>Okta"]
    App4["OpenAPI Adapter<br/>/github<br/>GitHub OAuth"]
  end

  subgraph "Tool Level"
    T1["slack.send_message<br/>requires: slack:write"]
    T2["crm.get_contacts<br/>requires: crm:read"]
    T3["github.create_issue<br/>requires: repo:write"]
  end

  Global --> App1
  Global --> App2
  Global --> App3
  Global --> App4
  App1 --> T1
  App2 --> T2
  App4 --> T3
  style App1 fill: #e1f5fe
  style App2 fill: #fff3e0
  style App3 fill: #fff3e0
  style App4 fill: #f3e5f5
```

### Standalone vs Nested Apps

Apps can be configured as **standalone** (direct access) or **nested** (under parent):

```typescript
const server = new FrontMcp({
  // Global auth - orchestrates all nested apps
  auth: {
    mode: 'orchestrated',
    type: 'local',
  },
  children: [
    {
      name: 'slack',
      path: '/slack',
      standalone: true, // Direct access at /slack
      auth: {
        mode: 'transparent',
        remote: { provider: 'https://slack.com/oauth' },
      },
    },
    {
      name: 'crm',
      path: '/crm',
      standalone: false, // Nested under parent (default)
      auth: {
        mode: 'transparent',
        remote: { provider: 'https://mycompany.auth0.com' },
      },
    },
    {
      name: 'billing',
      // No path = nested only, no direct access
      auth: {
        mode: 'orchestrated',
        type: 'local',
      },
    },
  ],
});
```

**Access Patterns**:

| URL                                                | Behavior                               |
| -------------------------------------------------- | -------------------------------------- |
| `https://my-server`                                | Global orchestrator, federated auth    |
| `https://my-server/slack`                          | Direct Slack auth (standalone)         |
| `https://my-server/crm`                            | Redirects to parent for federated auth |
| `https://my-server/oauth/authorize?scope=crm:read` | Federated auth including CRM           |

### Progressive Authorization Flow

Users can authorize apps incrementally. Skip now, authorize later when needed:

```mermaid
sequenceDiagram
  participant User
  participant Agent as AI Agent
  participant FrontMCP
  participant Slack as Slack (unauthorized)
  participant CRM as CRM (authorized)
  Note over User, FrontMCP: Initial: User only authorized CRM
  Agent ->> FrontMCP: Call tool: crm.get_contacts
  FrontMCP ->> FrontMCP: Check vault: CRM ✓
  FrontMCP ->> CRM: Execute with CRM token
  CRM -->> FrontMCP: Contacts data
  FrontMCP -->> Agent: Success
  Agent ->> FrontMCP: Call tool: slack.send_message
  FrontMCP ->> FrontMCP: Check vault: Slack ✗
  FrontMCP -->> Agent: isError result AUTHORIZATION_REQUIRED<br/>"Authorize slack to use slack.send_message: <authUrl>"<br/>(a URL-mode elicitation for a client that declared it)
  Agent -->> User: "I need Slack access.<br/>Please click: [Authorize Slack]"
  User ->> FrontMCP: Click auth link
  FrontMCP ->> Slack: OAuth flow
  Slack -->> FrontMCP: Token
  FrontMCP ->> FrontMCP: Update token vault<br/>Add Slack token
  Note over FrontMCP: Same session token,<br/>expanded access
  Agent ->> FrontMCP: Retry: slack.send_message
  FrontMCP ->> FrontMCP: Check vault: Slack ✓
  FrontMCP ->> Slack: Execute with Slack token
  Slack -->> FrontMCP: Message sent
  FrontMCP -->> Agent: Success
```

#### Signing in to add an app

The `authUrl` carries a signed, single-use ticket for the user who called the tool, bound to the client whose session got it: another client that presents it is refused (`access_denied`). In remote mode it signs the user in at the identity provider, in every browser and whatever `requireSignIn` says, so that the new token has the provider's token for `this.orchestration`. In local mode, opened in the browser that signed this user in on this server (the signed-in-browser cookie of `connect.requireSignedInBrowser`), it adds the app to that user's grant without signing in again. Elsewhere `incrementalAuth.requireSignIn` (true by default since 2.0, BC2-219) asks for a sign-in: local mode shows its sign-in page and runs the configured login. In both modes the app is added only when the user who signed in is the user the link was made for; anyone else gets an error page and no code, and the link stays used. In local mode a link for a user that a provider named is refused, as the sign-in page cannot sign that user in. The configured login is `authenticate()` when it is set. Without it, it is the built-in email form, which takes the typed email as the user and checks nothing, so anyone who types that user's email completes the link (with `requireEmail: false` and no email, every sign-in is the `anonymousSubject`): set `authenticate()` for a sign-in that proves who the user is. With `authenticate()`, a user needs the same subject on every sign-in: return `sub`, or set `login.subject: { strategy: 'per-account', fromField }` (with `ignoreCase: true` when the same account may be typed in capitals or small letters). With the default per-session subject every sign-in is a new user, and the link's own user gets an error page that names this. The sign-in a link asks for sets no signed-in-browser cookie. The new token also reads the upstream tokens of the grant the link was made for (`this.orchestration.getToken()`), beside those of a provider linked on the way: the signed ticket names that grant, and they are copied only for the same client and the same user (subject, issuer and tenant). In `local` mode a link leads to no provider: with `auth.providers`, `this.orchestration.getToken()` fails with `TOKEN_NOT_AVAILABLE` for the new token until the user signs in again from the client and links the provider. In local mode `requireSignIn: false` keeps the 1.x page, where whoever opens the link first, within its 5 minutes, adds the app without signing in; the server warns at startup while it is set. The token of every sign-in names the start of its grant (`frontmcp_grant_start`). A token of this server without it, such as one from before an upgrade to 2.0 or that of an anonymous caller (`allowDefaultPublic`), gets a link that names no user and asks for an ordinary sign-in. The server knows its own tokens by `frontmcp_server`, which they carry since 1.15.5: the token of an older version gets the same link as that of a sign-in. With `requireSignIn: false` in local mode an anonymous caller adds the app without one.

```typescript
auth: {
  mode: 'local',
  incrementalAuth: { enabled: true }, // requireSignIn: true by default
}
```

### Token Vault Evolution

The token vault expands as users authorize more apps:

```mermaid
graph LR
  subgraph "Initial State"
    T1["Session Token<br/>sub: user-123"]
    V1["Vault:<br/>- CRM ✓"]
  end

  subgraph "After Slack Auth"
    T2["Same Session Token<br/>sub: user-123"]
    V2["Vault:<br/>- CRM ✓<br/>- Slack ✓"]
  end

  subgraph "After GitHub Auth"
    T3["Same Session Token<br/>sub: user-123"]
    V3["Vault:<br/>- CRM ✓<br/>- Slack ✓<br/>- GitHub ✓"]
  end

  T1 --> T2
  T2 --> T3
```

### Authorization UI with Skip Option

```
┌─────────────────────────────────────────────────────────┐
│                  Authorize Access                        │
│                                                          │
│  MyApp requests access to the following services:        │
│                                                          │
│  ┌─────────────────────────────────────────────────┐    │
│  │  ✅ CRM (Auth0)                    [Authorized] │    │
│  │     Tools: get_contacts, update_contact         │    │
│  └─────────────────────────────────────────────────┘    │
│                                                          │
│  ┌─────────────────────────────────────────────────┐    │
│  │  ⏭️  Slack                         [Skipped]    │    │
│  │     Tools: send_message, list_channels          │    │
│  │                                                 │    │
│  │     [ Authorize Later ]                         │    │
│  └─────────────────────────────────────────────────┘    │
│                                                          │
│  ┌─────────────────────────────────────────────────┐    │
│  │  🔄 GitHub                         [Pending]    │    │
│  │     Tools: create_issue, list_repos             │    │
│  │                                                 │    │
│  │  [ Authorize ]  [ Skip ]                        │    │
│  └─────────────────────────────────────────────────┘    │
│                                                          │
│            [ Continue with authorized apps ]             │
│                                                          │
│  ⚠️ Skipped apps can be authorized later when needed    │
└─────────────────────────────────────────────────────────┘
```

### OpenAPI Adapter Auth Groups

When using OpenAPI adapters, tools are automatically grouped by their auth provider:

```typescript
// Multiple OpenAPI adapters with different auth
const server = new FrontMcp({
  auth: { mode: 'orchestrated', type: 'local' },
  adapters: [
    {
      type: 'openapi',
      spec: 'https://api.github.com/openapi.json',
      auth: {
        mode: 'transparent',
        remote: {
          provider: 'https://github.com',
          clientId: 'github-client-id',
          scopes: ['repo', 'user'],
        },
      },
    },
    {
      type: 'openapi',
      spec: 'https://api.stripe.com/openapi.json',
      auth: {
        mode: 'transparent',
        remote: {
          provider: 'https://connect.stripe.com',
          clientId: 'stripe-client-id',
        },
      },
    },
  ],
});
```

**Resulting Tool Authorization Groups**:

```mermaid
graph TB
  subgraph "GitHub Auth Group"
    G1[github:repos_list]
    G2[github:issues_create]
    G3[github:pulls_merge]
  end

  subgraph "Stripe Auth Group"
    S1[stripe:customers_list]
    S2[stripe:charges_create]
    S3[stripe:subscriptions_update]
  end

  subgraph "No Auth Required"
    P1[public:health_check]
    P2[public:version]
  end

  Auth1[GitHub OAuth] --> G1
  Auth1 --> G2
  Auth1 --> G3
  Auth2[Stripe OAuth] --> S1
  Auth2 --> S2
  Auth2 --> S3
```

### Incremental Authorization Response

When a tool requires unauthorized access:

```json
{
  "isError": true,
  "content": [
    { "type": "text", "text": "Authorize slack to use slack.send_message: https://my-server/oauth/authorize?ticket=…" }
  ],
  "_meta": {
    "code": "AUTHORIZATION_REQUIRED",
    "app": "slack",
    "tool": "slack.send_message",
    "authUrl": "https://my-server/oauth/authorize?ticket=…",
    "requiredScopes": ["chat:write"],
    "errorId": "err_…",
    "timestamp": "…"
  }
}
```

A client that declared URL-mode elicitation is asked to open `authUrl` instead: JSON-RPC `-32042` on 2025-11-25, an
`input_required` result on 2026-07-28.

### Session Token Structure

The session token tracks authorized apps without embedding child tokens:

```json
{
  "sub": "user-123",
  "iss": "https://my-server",
  "iat": 1234567890,
  "exp": 1234571490,
  "session_id": "sess_abc123",
  "authorized_apps": ["crm", "billing"],
  "pending_apps": ["slack", "github"],
  "scopes": ["crm:read", "crm:write", "billing:read"]
}
```

Child tokens are stored in the **Token Vault** (server-side), not in the JWT.

### Configuration Reference

```typescript
interface AppAuthOptions {
  // App identification
  name: string;
  path?: string; // URL path prefix

  // Standalone mode
  standalone?: boolean; // true = direct access, false = nested (default)
  excludeFromParent?: boolean; // Hide from parent's federated auth

  // Auth configuration
  auth: AuthOptionsInput;

  // Tool grouping (for OpenAPI adapters)
  toolPrefix?: string; // Prefix for tool names
}

interface FrontMcpOptions {
  // Global auth
  auth: AuthOptionsInput;

  // Child applications
  children?: AppAuthOptions[];

  // OpenAPI adapters (auto-create auth groups)
  adapters?: OpenAPIAdapterOptions[];
}
```

### Direct App Access

When `standalone: true`, the app is accessible directly:

```mermaid
sequenceDiagram
  participant Client
  participant Slack as /slack (standalone)
  participant Parent as / (parent)
  Note over Client, Slack: Direct access to standalone app
  Client ->> Slack: GET /slack/.well-known/oauth-authorization-server
  Slack -->> Client: Slack's own AS metadata
  Client ->> Slack: GET /slack/oauth/authorize
  Slack -->> Client: Slack OAuth flow (not federated)
  Note over Client, Parent: Access via parent (federated)
  Client ->> Parent: GET /oauth/authorize?scope=slack:write crm:read
  Parent -->> Client: Federated auth UI (Slack + CRM)
```

---

## Assertion Grants (ID-JAG and WAG)

In local and remote mode, `/oauth/token` redeems JWT authorization grants (RFC 7523,
`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`) from the issuers listed in `auth.assertionGrants.issuers`,
one entry per issuer and profile. The assertion's `typ` picks the profile before any client check or key fetch.
Remote mode redeems them at FrontMCP's own token endpoint; a grant is never forwarded to the upstream IdP. In
transparent, public and static mode `assertionGrants` is a config error.

| Profile                              | `typ`              | Who the token speaks for                                         | Client registration                            |
| ------------------------------------ | ------------------ | ---------------------------------------------------------------- | ---------------------------------------------- |
| `id-jag` (SEP-990)                   | `oauth-id-jag+jwt` | A person an enterprise identity provider vouches for             | Required, and it authenticates                 |
| `wag` (experimental, from 2.0.0)     | `oauth-wag+jwt`    | A workload its platform's Workload Identity Provider vouches for | None: credentials, when sent, are only checked |
| `client_credentials` (not a profile) | -                  | A service registered here (`dcr.clients`)                        | Required, with a secret or key                 |

Both profiles need the issuer pinned (`local.issuer`, `FRONTMCP_PUBLIC_URL`) or `allowedHosts` set, else the server
does not start (a loopback issuer outside production is exempt). An assertion matches at most one entry, and key and
metadata caches are keyed by entry, never by issuer string.

### Identity Assertions (ID-JAG)

MCP Enterprise-Managed Authorization (SEP-990). ChatGPT calls it managed authorization, Claude auto-connect, Okta Cross
App Access. An organization's administrator allows the connection once, and its people use the server without a sign-in.

```mermaid
sequenceDiagram
  participant Client as Assistant
  participant IdP as Identity provider
  participant FrontMCP as FrontMCP /oauth/token
  participant MCP as FrontMCP /mcp
  Client ->> IdP: Ask for an ID-JAG for this person and this server
  IdP -->> Client: ID-JAG (typ oauth-id-jag+jwt)
  Client ->> FrontMCP: jwt-bearer, assertion, client authentication, resource
  FrontMCP ->> IdP: Keys (cached per entry)
  FrontMCP ->> FrontMCP: Verify, authenticate the client, find the tenant, record the use
  FrontMCP -->> Client: access_token (no refresh token)
  Client ->> MCP: Bearer token
  MCP ->> MCP: principal: person, their tenant, the entry is still configured
```

```typescript
import 'reflect-metadata';

import { App, FrontMcp, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'list_accounts', description: 'List the accounts of the customer', inputSchema: {} })
class ListAccounts extends ToolContext {
  async execute() {
    return { accounts: ['Acme'] };
  }
}

@App({ id: 'crm', name: 'CRM', tools: [ListAccounts] })
class CrmApp {}

@FrontMcp({
  info: { name: 'crm', version: '1.0.0' },
  apps: [CrmApp],
  // The host names this server answers
  http: { security: { dnsRebindingProtection: { allowedHosts: ['mcp.example.com'] } } },
  auth: {
    mode: 'local',
    local: { issuer: 'https://mcp.example.com' },
    allowedScopes: ['crm.read'],
    tenant: 'tenant',
    // The sign-in page: everybody comes through their administrator, so it signs nobody in
    authenticate: async () => ({ ok: false, message: 'Your administrator connects this server for you.' }),
    assertionGrants: {
      issuers: [
        // ChatGPT: the issuer URL of the customer's workspace, copied from ChatGPT
        {
          profile: 'id-jag',
          id: 'acme-chatgpt',
          issuer: 'https://auth.openai.com/issuers/ws_example',
          discovery: true,
          subjectPrefix: 'acme-chatgpt:',
          tenant: 'acme',
          organization: 'acme',
        },
        // Claude: the issuer URL of the same customer's organization, copied from Claude
        {
          profile: 'id-jag',
          id: 'acme-claude',
          issuer: 'https://identity.anthropic.com/issuers/org_example',
          discovery: true,
          subjectPrefix: 'acme-claude:',
          tenant: 'acme',
          organization: 'acme',
        },
      ],
    },
  },
})
export default class Server {}
```

A production server in local mode needs `authenticate`, `JWT_SECRET` and `MCP_SESSION_SECRET` to start. Behind a proxy
that ends TLS, set `FRONTMCP_PUBLIC_URL` to `https://mcp.example.com`, so that the metadata names `https` endpoints.

| Setting                        | Default      | Meaning                                                                                                    |
| ------------------------------ | ------------ | ---------------------------------------------------------------------------------------------------------- |
| `jwks`, `jwksUri`, `discovery` | one required | Fixed keys, a key URL, or the keys that the issuer's own metadata names                                    |
| `subjectPrefix`                | `''`         | Put before `sub`. Every entry but one needs its own. It is part of the person's identity: do not change it |
| `subjects`                     | `'provider'` | `'server'` says that the provider has the same people under the same subjects as this server               |
| `tenant`                       | -            | The tenant of every person of this entry                                                                   |
| `audTenants`                   | -            | The tenant for each `aud_tenant` value; an unknown value, or none, is refused                              |
| `tenants`                      | -            | The tenants the provider may name itself, in `tenant` or where a function `auth.tenant` reads them         |
| `samlIssuer`                   | -            | The SAML issuer by whose NameIDs you know its people: each ID-JAG must name one in `sub_id`                |
| `organization`                 | -            | The customer the entry belongs to; entries that name one tenant need the same value                        |
| `apps`                         | none         | The apps its people reach with `incrementalAuth` on, besides public ones: a refused call adds none         |
| `accessTokenTtlSeconds`        | 3600         | Lifetime of the access token, at most 3600                                                                 |
| `maxAssertionLifetimeSeconds`  | 600          | Longest `exp - iat` of an accepted ID-JAG, at most 3600                                                    |
| `allowPublicClients`           | `false`      | Accept a client that does not authenticate                                                                 |

**Checks.** The client authenticates as registered here, or with a signed client assertion and the document at the URL
that is its `client_id`; the ID-JAG names that same client. That document is fetched only after one of the configured
providers' signatures vouched for the client. A client that cannot authenticate needs an ID-JAG bound to a key it proves
with DPoP (`cnf.jkt`), or `allowPublicClients: true` on the entry: then whoever holds an unused ID-JAG can redeem it. `aud`
is exactly this server's issuer, as text or as a list of one, and every `resource`, in the ID-JAG and in the request,
names this server (a trailing slash, the letter case of the host and a default port make no difference).

**Used once.** An ID-JAG (its `iss` and `jti`) is redeemed once, and this cannot be turned off. The use is recorded in the
token storage after every other check, until the ID-JAG has expired. Several instances need a storage with a conditional
write that they share (Redis, SQLite): the server does not start with a storage without one, or with memory in a
`distributed` or `serverless` deployment, unless `assertionGrants.allowPerInstanceReplay: true` accepts that each instance
records its own. A record in memory lasts as long as the process: with Redis or SQLite, an ID-JAG that was used stays used
after a restart.

**Errors.** The client gets the OAuth error, the server log has the reason (`Identity assertion refused at token endpoint:
<reason>`), without the assertion, the subject or the email.

| Error                 | When                                                                                                                                                           |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_request`     | The request names no `client_id`, or authenticates the client in two ways                                                                                      |
| `invalid_target`      | The request's `resource` names another server                                                                                                                  |
| `invalid_scope`       | The request asks for scopes, and none is in the ID-JAG, `allowedScopes` and what `resolvePerson` leaves                                                        |
| `invalid_client`      | The client is unknown, did not authenticate, or its document cannot be used                                                                                    |
| `access_denied`       | [`resolvePerson`](#the-same-person-as-your-own-user) has no account for the person                                                                             |
| `unauthorized_client` | The client did not declare the jwt-bearer grant                                                                                                                |
| `invalid_grant`       | Any other refusal, also a claim of a wrong type or size (`invalid_claim`), a used ID-JAG (`already_used` in the log) and a storage outage (`use_not_recorded`) |

`invalid_client` answers with 401, the others with 400. A client that proves nothing gets `invalid_client` for every
issuer, with an entry or without one, so the answer does not say which organizations have an entry; an entry with
`allowPublicClients: true` shows by its answers that it exists. A client that did not authenticate before the ID-JAG was
checked is not told which of the two, its issuer or its signature, was refused.

A client asks its provider for a new ID-JAG after any `invalid_grant`, also after an outage, where the same one could still
be redeemed: the answer does not say which it was.

**Whose user.** The token names the entry's `issuer` in `sub_id`, so its person is a user of the provider, another caller
than this server's user of the same subject, and one person who comes through two entries is two callers, unless
[`resolvePerson`](#the-same-person-as-your-own-user) says who they are here. `subjects: 'server'` on the entry says that
both have the same subjects. A subject equal to the client's id is refused, since a token with it names the client itself.

**Tenant.** An entry says which tenant its people are in, in one of three ways; two of them on one entry stop the start:

- `tenant`: everybody of this provider is in this tenant. An ID-JAG that names another one, in `aud_tenant` or `tenant`, is
  refused.
- `audTenants`: a provider that serves several tenants names one in `aud_tenant`, the ID you gave that customer. The map
  says which tenant each value stands for. Give each value a tenant of its own: where two have the same one, one subject
  may be a person in each, so the server starts only with `resolvePerson`, which must say who somebody is (it gets the
  value as `audTenant`), and refuses when it answers `undefined`.
- `tenants`: the provider names the tenant itself, and may name these: in `tenant`, or in a claim the token keeps
  (`email`, `name`, `sub`) that a function `auth.tenant` reads. The provider of remote mode names any in such a claim
  unless its entry has a list. The list limits a user that `resolvePerson` names in the same way.

Each of them needs `auth.tenant`, which reads the tenant of a caller; without it the server does not start. A subject is
unique only within a tenant of its provider, so issuer, tenant and subject together say who a caller is. A function
`auth.tenant` therefore has to answer a tenant of its own for each tenant of the provider.

With none of them, the entry's people have no tenant, and an ID-JAG that names one is refused. The token carries the
tenant in the claim a string `auth.tenant` names, and no other claim of the ID-JAG is copied there: where `auth.tenant` is
`'org_id'`, an ID-JAG that says `org_id` and not `tenant` names none. When `auth.tenant` is a function,
`assertionGrants.tenantClaim` names the claim (needed for `tenant` and `audTenants`, `tenant` by default for `tenants`).
The server does not start when that claim has another meaning: tokens use it for another value, or scopes, roles,
permissions or the user are read from it, by default or through `authorities.claimsMapping`. Nor does it start when
`auth.tenant` would not read an entry's `tenant` or `audTenants` back. A function may read `tenants` elsewhere, such as in
the domain of `email`; an ID-JAG that names one in `tenant` that the function does not read is refused. So is an ID-JAG
that leaves its person without a tenant where the server serves nobody without one (`auth.tenantRequired`, on by default
with `auth.tenant`).

A tenant belongs to one organization. Two entries may name the same tenant only when both have the same `organization`: the
customer's name in your own words, compared as text and never sent anywhere. So ChatGPT and Claude of one customer share a
tenant, and a tenant copied into another customer's entry by mistake stops the start.

**Email.** The token carries the `email` of the ID-JAG, and `email_verified: false` beside it unless the provider said
`email_verified: true`, as after any sign-in with a provider. The addresses in Claude's example have no `email_verified`, so
they are marked, unless the entry says `verifiesEmail: true`, by which you state that this provider checks addresses.
FrontMCP never finds a person by email, and no rule and no `claimsMapping` takes a marked one.

**What the provider says of a person.** The identity provider writes every claim of an ID-JAG, so a claim holds for its
own people only, and says no more than the word of whoever administers that provider. Each claim has a type and a size; one
of another kind refuses the ID-JAG (`invalid_claim` in the log, with the claim's name) and is never left out.

| Claim                             | Type and limit                                                         | Where it goes                                        |
| --------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------- |
| `sub`                             | Text of 1 to 255 characters                                            | The token's `sub`, after `subjectPrefix`             |
| `email`, `email_verified`, `name` | Text of at most 320 and 256 characters                                 | The token, and `resolvePerson`                       |
| `scope`                           | Text of at most 4096 characters                                        | The token, within `allowedScopes`                    |
| `acr`                             | Text of 1 to 256 characters                                            | The token                                            |
| `amr`                             | At most 16 texts of 1 to 128 characters                                | The token                                            |
| `auth_time`                       | Seconds since 1970, not in the future                                  | The token, and `this.auth.principal`                 |
| `act`                             | At most 4 nested actors: `sub`, and `iss` of at most 512 characters    | The token, without other members                     |
| `aud_sub`                         | Text of 1 to 255 characters                                            | `resolvePerson` only, as `audSub`                    |
| `aud_tenant`, `tenant`            | The tenants of the entry                                               | The token's tenant; `aud_tenant` as `audTenant` too  |
| `sub_id`                          | With `samlIssuer`: a `saml-nameid`, members of at most 1024 characters | `resolvePerson` only, as `samlSubject`; else ignored |
| `authorization_details`           | None, or an empty list                                                 | Refused: a token without them would allow more       |

- **How they signed in.** A rule may ask for `claims.acr`, `claims.amr` or `claims.auth_time`. What `mfa` or a level means is
  for each provider to say, so ask for the provider beside it: `claims.id_jag.iss` is the issuer of the ID-JAG in every such
  token, also when `resolvePerson` named the person.
- **Who acts for them.** `act` names the current actor, and in it those before (RFC 8693). An actor without `iss` gets the
  provider's, and one of this server's own issuer is refused. A rule sees the current actor only; a tool finds all of them
  in `this.auth.claims`. The provider may write any other `iss`, so ask for `claims.id_jag.iss` here too. An actor never
  changes who the token names.
- **Not a role.** The server does not start when `authorities.claimsMapping` reads `roles`, `permissions`, `userId` or
  `tenantId`, or `auth.tenant` the tenant, from `act`, `acr`, `amr` or `auth_time`.
- **Where they stay.** A session, a stored webhook subscription and a run in the background keep these claims, so a rule that
  is checked there again gets the same answer. The record of a job keeps only who owns it.

```typescript
@Tool({
  name: 'approve_payment',
  authorities: {
    attributes: {
      conditions: [
        { path: 'claims.id_jag.iss', op: 'eq', value: 'https://acme.okta.example' },
        { path: 'claims.amr', op: 'contains', value: 'mfa' },
      ],
    },
  },
})
```

The answer of the token endpoint names in `resource` this server, which the token is for.

**Apps.** With `incrementalAuth` on, the entry's `apps` are all that its tokens reach, those of a `wag` entry too. A call
into another app is refused without a page to authorize it: the text says that the organization's administrator decides
which apps the account can use. No ticket, authorization code or refresh token is made from such a token. An app with
`auth: { mode: 'public' }` is open to these tokens too, as to those of a sign-in that left it out, unless
`incrementalAuth.skippedAppBehavior` is `'require-auth'`.

**When an entry ends.** A token names the entry it was issued under (in `id_jag`, with a digest keyed by `JWT_SECRET`
that says nothing about the entry), and each request compares it with the entries configured now, without any lookup.
Remove the entry and its tokens end at once. A change of who the entry names or what its tokens may do (its keys,
prefix, tenants, organization, apps, `subjects`, `allowPublicClients`) ends them too, and the client gets a new one with
its next ID-JAG; `id` and the two lifetimes are free to change. During a rolling deployment that changes an entry,
instances of the two versions refuse each other's tokens until all run the same entries; a changed `JWT_SECRET` ends the
tokens as well. An entry put back exactly as it was serves its unexpired tokens again, and so does a release candidate
of 2.0 you go back to, which checks no entry: change `JWT_SECRET` first to end them. Webhook subscriptions of a person
end when their provider has no entry any more; jobs and tasks that already run go on.

#### ChatGPT, Claude and Okta

Copy each value from the provider's page or console rather than from here: these pages change.

| Identity provider                                                                            | `issuer`                                                                                               | Client                                                                                  |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| [ChatGPT](https://developers.openai.com/plugins/build/managed-authorization) (OpenAI signs)  | `https://auth.openai.com/issuers/{workspace_id}`, the Issuer URL of the customer's workspace           | `https://chatgpt.com/oauth/client.json`                                                 |
| [Claude](https://claude.com/docs/connectors/building/enterprise-managed-auth) (Claude signs) | `https://identity.anthropic.com/issuers/<issuer-id>`, the Issuer URL that the auto-connect setup shows | `https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client`                 |
| Okta Cross App Access (the customer's Okta signs, for either assistant)                      | The issuer of the customer's Okta organization                                                         | The client ID the assistant presents, which the customer's administrator enters in Okta |

- `discovery: true` reads the issuer's metadata, then its keys, from public addresses only and without following a redirect.
  Where `fetch` goes through a proxy or another dispatcher of its own, it is refused: set `jwksUri` or `jwks` there.
- Both assistants are clients known by the URL of a document (CIMD, on by default), with keys of their own there: nothing
  has to be registered here. With `cimd.security.allowedDomains`, list the hosts of the documents.
- The tenant ID an administrator enters in ChatGPT or Claude arrives as `aud_tenant`. With an entry per customer, leave the
  field empty or enter the entry's `tenant`; for one issuer that serves several of your tenants, map them in `audTenants`.
- Several workspaces of ChatGPT share one key set. The issuer tells them apart: give each workspace an entry of its own.
- ChatGPT offers managed authorization in beta, for selected published plugins in Business and Enterprise workspaces.
  Claude offers auto-connect on Team and Enterprise plans, for custom connectors to your own server too.
- Set `allowedScopes` to the scopes your tools need, which the server also publishes as `scopes_supported`. Unset, it is
  `openid profile email offline_access`, and a client that asks for others alone gets `invalid_scope`: Claude names scopes in
  its request, the example in ChatGPT's documentation names none.
- `scope` may be missing in an ID-JAG. Its token then has no scopes, whatever the request asks for.

#### Customers from Your Database

`issuers` is read at the start. For customers that come and go, answer the entry of an issuer from your own store. It is
asked for an issuer that is not in `issuers`:

```typescript
assertionGrants: {
  issuers: [],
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
},
```

- **What it is asked with.** `iss` as the client wrote it, before any signature could be checked: an `https` URL in its
  normalized form, without credentials, query or fragment, of at most 512 characters, from an ID-JAG that names this
  server and the client and has not expired. Compare it with what you stored, and never build a URL or an entry out of
  it. No key is fetched for an issuer it does not answer.
- **What it answers.** The entry, checked like a configured one, or `undefined` or `null`. The entry needs a
  `subjectPrefix`, and an `organization` when it names a tenant or a `samlIssuer`; `subjects: 'server'` is for configured entries (the type
  `IdJagResolvedEntry` says all three). An entry that cannot be used is refused, and the log says why, once until the
  reason changes. It does not say that the customer is gone: until the next good answer their tokens get 401, their
  webhook subscriptions stay, without the events published meanwhile, and the prefix and tenants of the entry before it
  stay theirs. A configured entry with the same `id` or tenant, or an overlapping prefix, always wins; among answered
  entries the one in use does, as far as this instance knows them, so keep ids, prefixes and tenants unique in your
  store too.
- **Whose tenants.** The tenants of an answered entry are for the tokens issued under it. A person who signs in at the
  same provider through `auth.providers` is in those that `auth.issuerTenants` lists.
- **How long it holds.** An entry is kept for 60 seconds in each instance, an unknown issuer for 10. So a customer you
  remove or change ends within a minute, with the tokens issued to its people and what is pushed to them on an open
  stream, and a new one works within 10 seconds. A request with such a token asks again when the minute is over;
  requests that wait for the same issuer ask once.
- **Open streams.** The entry is checked before something is sent, so nothing more reaches the people of a customer you
  removed. The stream itself may stay open for a while: a server-sent-events route until its next heartbeat, a
  `subscriptions/listen` or `events/stream` request at most until its token expires, and the stream of a session until
  the client closes it or the session ends.
- **On every instance.** Instances that share a subscription store all need the callback: one that runs without it takes
  such a customer for removed, and ends the webhook subscriptions of their people.
- **When it fails.** An error, or no answer within 5 seconds, refuses the ID-JAG (`issuer_not_resolved` in the log)
  and answers 401 to a token whose entry is due ("could not be checked", not "was changed or removed"). Nothing is
  kept of a failure, so the next request asks again. An open `events/stream` of such a person stays: it sends no
  events meanwhile, asks again at each heartbeat, and reports the gap once you answer. Their other open streams end or
  miss what is sent meanwhile. A webhook subscription is not ended, but an event published meanwhile is not delivered
  to it, which the log says. A delivery that was queued before waits, and is sent once you answer again.
- **Load.** At most 20 issuers nobody vouched for are asked for at once; one your callback did not answer in time counts
  until it does, for a minute at most. `rateLimit.perIp` is on by default (600 jwt-bearer requests per minute and
  address). An assistant's servers share addresses: raise it for many people, or set it to `false` behind a limit of
  your own.

#### The Same Person as Your Own User

The people of an entry are users of their provider: what they keep here is apart from what your own users keep, also when
it is the same person. `resolvePerson` says which of your users someone is:

```typescript
assertionGrants: {
  issuers: [/* … */],
  resolvePerson: async ({ issuer, tenant, subject, email, emailVerified, organization }) => {
    // 1. The link you stored: the only thing that says who somebody is
    const link = await db.links.findOne({ issuer, tenant, subject });
    if (link) return { sub: link.userId, tenant: link.tenantId };

    // 2. The first time: an email their provider verified, in a domain that this very customer proved to own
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

| Answer                                                           | What happens                                                                              |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `{ sub, issuer?, tenant?, scopes?, email?, name?, keepSignIn? }` | The token names your user, as the token of their own sign-in does                         |
| `false`                                                          | `access_denied` ("Access to this server was denied"): you have no account for this person |
| `undefined`                                                      | As without the callback: a user of the provider, or yours with `subjects: 'server'`       |
| An error, 5 seconds without an answer, or anything else          | `invalid_grant`, with `person_not_resolved` in the log                                    |

**Look a person up by `issuer`, `tenant` and `subject`.** A provider with several tenants may give the same subject to a
person in each. Where several values of the entry's `audTenants` stand for one tenant, use `audTenant` too.

**The same caller everywhere.** `sub` is the subject your own sign-in gives that user: what `authenticate()` returns, or
the provider's subject in remote mode. `tenant` is the tenant they have when they sign in. Then sessions, credentials and
secrets, approvals, questions, jobs, tasks, event subscriptions, idempotent and cached results and Remember find the same
person. The upstream tokens of `auth.providers` belong to a sign-in, so a request with an ID-JAG's token has none.

**A user of `auth.providers` needs `issuer`,** with one provider or several: it is the `sub_id.iss` of their own token,
which is the provider's `issuer` (its token endpoint when it has none) or one of its `additionalIssuers`. In local mode
`{ sub }` alone names a user of your own login, another caller than the provider's user with the same `sub`. In remote mode
it names the provider's user. With `providerConfig.verifyIssuer: false`, the provider's ID tokens may have any `iss`: answer
the one this user's ID tokens have, as it is written there; it must be an `https` URL.

**Only downwards.** The token has those of its scopes that `scopes` lists, never another one. A tenant that the entry or
the ID-JAG names can only be confirmed. One that only you name is written to the same claim, which must have no other
meaning, and `auth.tenant` must read it back. When the entry lists its tenants, it must be one of them; when the entry has
none, answer `tenant` yourself, since `auth.tenant` then reads none from another claim of your answer, such as the domain
of `email`. A user of a provider in `auth.providers` is only in the tenants that `auth.issuerTenants` lists for it, as after
their own sign-in. When that provider issued the ID-JAG itself, the token may also name a tenant of its entry; for an entry
`resolveIssuer` answered, their own sign-in still needs `auth.issuerTenants`. Anything else is refused, with
`wrong_tenant` and the reason in the log.

The email and name of the ID-JAG are left out of the token; what you answer is in it, and an unverified email stays marked.
How the provider signed them in (`acr`, `amr`, `auth_time`) is left out too, so a rule that asks your user for `mfa`
refuses; answer `keepSignIn: true` where you take this provider's word for that user. Who acts for them (`act`) stays.
**Answer the email of your own user record, never the one you were asked with:** a rule may tell your users apart by it
(`authorities.claimsMapping.userId: 'email'`, which takes none that is marked), and `auth.tenant` may read their tenant
from it. Custom claims and roles are
not in the token: read them where your rules look them up.

**An email is not an identity.** Whoever administers a provider writes any address into its ID-JAGs, and an address can
get a new owner. So the recipe asks for both `emailVerified` and a domain that belongs to the customer of that entry, and
looks the user up inside that customer; from then on only the stored link counts. For a provider that does not say
`email_verified` (Claude's example does not), store the links another way, such as from a list of the customer's
administrator, and answer `false` until then.

**`audSub` is a hint.** A provider may know your identifier of a person and send it as `aud_sub`. It may write anybody's:
look it up only among the people of this `issuer` or `organization`, and never answer it as `sub` by itself.

**People you know by SAML.** When this customer signs in to your product with SAML, set the entry's `samlIssuer` to the
entity ID of that SAML issuer. Each ID-JAG must then carry a `sub_id` of the format `saml-nameid` with exactly that issuer,
and you get it as `samlSubject: { issuer, nameId, nameIdFormat?, nameQualifier?, spNameQualifier?, spProvidedId? }`. A
`nameId` alone names nobody: compare every qualifier that your SAML sign-in stored, and look only among the people of that
SAML connection. The server does not start with `samlIssuer` and no `resolvePerson`, nor with one `samlIssuer` in the
entries of two organizations.

```typescript
resolvePerson: async ({ organization, samlSubject }) => {
  if (!samlSubject) return undefined;
  const { issuer, nameId, nameIdFormat = null, spNameQualifier = null } = samlSubject;
  const connection = await db.samlConnections.findOne({ customerId: organization, entityId: issuer });
  if (!connection) return false;
  // null, never undefined: many database clients ignore an undefined condition
  const user = await db.samlUsers.findOne({ connectionId: connection.id, nameId, nameIdFormat, spNameQualifier });
  return user ? { sub: user.id, tenant: organization } : false;
},
```

**When it runs.** After every other check, before the use is recorded: it may be asked more than once for one ID-JAG, which
is redeemed once whatever it answers, and a person it turned away can use the same ID-JAG once you added them. An answer
stays in the token it was given for. After `false`, or another answer, the tokens issued before are served until they expire,
an hour after they were issued at most: set `accessTokenTtlSeconds` on the entry for less.

### Workload Authorization Grants

[draft-carleton-workload-authz-grant-02](https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/), as the
MCP Workload Identity Federation extension profiles it. The entry types, options and the startup line carry
`@experimental`; startup logs once "WAG support is experimental (draft-carleton-workload-authz-grant-02)".

```mermaid
sequenceDiagram
  participant Agent
  participant WIP as Workload Identity Provider
  participant FrontMCP as FrontMCP /oauth/token
  participant MCP as FrontMCP /mcp
  Agent ->> WIP: Ask for a grant (audience: this server)
  WIP -->> Agent: WAG (typ oauth-wag+jwt, at most 300 s)
  Agent ->> FrontMCP: jwt-bearer, assertion, resource, scope
  FrontMCP ->> WIP: Keys (pinned, address-checked, cached per entry)
  FrontMCP ->> FrontMCP: Verify, match one wag entry, intersect scopes, claim jti
  FrontMCP -->> Agent: access_token (300 s, no refresh token)
  Agent ->> MCP: Bearer token
  MCP ->> MCP: principal: machine, workload { issuer, subject, entry }
```

```typescript
const auth: AuthOptionsInput = {
  mode: 'local',
  local: { issuer: 'https://mcp.example.com' },
  tenant: 'org_id',
  authenticate: async () => ({ ok: false, message: 'This server is for agents.' }),
  assertionGrants: {
    issuers: [
      {
        profile: 'wag',
        id: 'agents-acme', // required, immutable, never reused
        issuer: 'https://wip.platform.example/workspaces/acme',
        discovery: true, // or jwks / jwksUri
        tenant: 'acme', // or audTenants: { '<aud_tenant>': '<tenant>' }
        scopes: ['tickets.read'], // default none
        maxAgents: 50,
      },
    ],
  },
};
```

| Topic     | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entries   | `id` (`[a-z0-9-]{1,64}`) is bound to `issuer`, `match` and `tenant` in the token storage at startup. `match: { claim, value }` tells apart entries on one issuer, from a claim the platform sets (such as `tenant`). `policy` narrows scopes per grant or denies it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Keys      | One of `jwks`, `jwksUri` or `discovery: true`. Fetches connect only to the addresses the private-address check approved, with no redirect, and the host lookup counts toward the deadline; on a Cloudflare Worker, which has no DNS lookup hook, that check covers literal IP addresses only. When `fetch` has a dispatcher of its own (a proxy, `NODE_USE_ENV_PROXY`, or an `Agent` with its own connector or CA), `jwksUri` and discovery fetches are refused (`503`): use a static `jwks`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Request   | `resource` is required and must name this server (`invalid_target` otherwise). A bare `client_id` is ignored; client credentials that are present are validated (`401 invalid_client`) and never bind the token. A grant with `cnf.jkt` needs a DPoP proof by that key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Scopes    | Request `scope` ∩ grant `scope` ∩ entry `scopes` ∩ `allowedScopes` ∩ `policy` result, each when present. Never `offline_access`. A mismatch issues the subset (possibly `""`), never `invalid_scope`; tools then answer `insufficient_scope`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Token     | Exactly `iss`, `sub` (`wag:<entry id>:<grant sub>`), `aud` (this resource on the pinned issuer's origin), `iat`, `exp`, `jti`, `scope`, the tenant claim, `cnf`, `gty` (the WAG profile URN), the issuing-server claim, `wag: { iss, sub, entry }` and `authorized_apps`. No other grant claim.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Tenant    | The entry's `tenant`, or the one `audTenants` maps `aud_tenant` to, in the claim `auth.tenant` or `tenantClaim` names. A claim with another meaning stops the start, as for an ID-JAG, also with the registry. The grant names none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Principal | `detectPrincipal` reads the WAG `gty` only on a token this server issued: `{ kind: 'machine', grantType, workload: { issuer, subject, entry } }`, with no `clientId`. The same `gty` in another issuer's token stays a person.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Replay    | The `jti` is claimed last, under `wag-jti:<entry id>:<sha256(jti)>`, until `exp` plus the clock tolerance. A lost response burns the grant; the platform retries with a new one. Startup refuses a replay store without a conditional write, or memory in a distributed or serverless deployment, unless `allowPerInstanceReplay`, with which `maxAgents` counts agents in the shared token storage without a lock (agents admitted at once on several instances can pass it; per instance when the storage is memory) and entry ids are recorded without a lock and read back at startup.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Limits    | `assertionGrants.rateLimit.perIp` counts workload grants, and ID-JAGs with `resolveIssuer` (600 per minute by default on a server with a `wag` entry or `resolveIssuer`; hosted platforms share egress IPs), the entry's `rateLimit` and `maxAgents`, and the `grantEntry` throttle partition. `maxAgents` needs a storage with conditional writes; an agent still being admitted by another request answers `503` with `Retry-After: 5`, and slots left by failed requests are recounted at the limit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Errors    | A fixed description per refusal naming who must act (the platform or this server's administrator); `errorUri` and `genericErrors` change the body. Key fetch, policy and storage failures answer `503` with `Retry-After`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Registry  | `assertionGrants.registry` keeps `wag` entries in storage (Redis, Upstash, SQLite, D1, Durable Objects; memory on a single instance), sealed with a key derived from `JWT_SECRET`. Writes through `this.wagRegistry` need a `person` who confirms them by form elicitation, and emit an audit record; tenant admins' entries start `pending`. A stored entry takes `rules: [{ claim, in, scopes }]` instead of `policy`: the first rule whose grant claim holds one of `in` gives its `scopes`, no match gives none. Disabling takes effect within `maxStalenessSeconds`, also for the entry's event subscriptions, streams and queued webhook deliveries (checked before each upstream read and each delivery, ended with `entry_disabled`; a refused stream's queued events are dropped; a queued delivery whose entry can't be read waits past its retry window), its job and workflow runs before every attempt and step (detached runs included; while the registry can't be read, a run waits to start, and an attempt or step waits within its timeout without using an attempt), the runs of jobs and workflows it registered at runtime, and its task continuations (`WorkloadEntryDisabledError`). See [Registry storage](#registry-storage). |
| Client    | A remote MCP app presents WAGs with `remoteAuth: { mode: 'wag', assertion }`; `requestWag()` and `redeemWag()` make the provider and token endpoint requests. The remote URL must be https (http on loopback outside production), and a plain string grant is for the `'gateway'` identity.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

#### Registry storage

The registry keeps one sealed record per issuer and never deletes it. Each instance remembers the newest revision of
each record it read or wrote and refuses an older one: that issuer's grants answer `503` there, with an error log,
until the instance restarts. Restart the instances after restoring or flushing the token storage. A freshly started
instance accepts the first validly sealed record it reads, so write access to the token storage needs the same
protection as `JWT_SECRET`.

`registry.previousSecrets: string[]` reads records sealed with earlier secrets and seals them again with
`JWT_SECRET`; startup warns once while it is set. To rotate `JWT_SECRET` with no `503` on instances still on the old
secret:

1. Deploy with the new secret in `previousSecrets`.
2. Deploy with the new secret as `JWT_SECRET` and the old one in `previousSecrets`.
3. Once no instance runs the old secret, start or restart one instance. Its startup seals every issuer and id record
   again and logs whether any is still not sealed with `JWT_SECRET`; remove `previousSecrets` only after it logs that
   every registry record is sealed with `JWT_SECRET`.

While the registry can't be read, work an entry owns waits for the check instead of failing:

- **Queued webhook deliveries** to the entry's event subscriptions are kept and rechecked every 30 seconds, not
  dropped. The wait uses none of a delivery's attempts or `retryWindowMs`, and the delivery stays in the events store
  until a check answers. Once the entry is checked, a delivery that waited is also checked against the event's
  `authorities` and `authorize()` when `reauthorizeEveryMs` has passed, as a publish is. A subscription to an event
  with `check()` keeps its watermark meanwhile, and stops reading upstream once 50 of its batches are pending.
- **A job attempt** waits within the job's `timeout`, which limits each attempt, not the run: at the timeout the
  attempt ends with `JobTimeoutError`, and a job with retries left retries it, with a new wait. After a wait, an attempt
  or step checks the job's `execute` permissions again, then the WAG entries, within the same limits.
- **A workflow step** waits within its step timeout, and also within the workflow's `timeout`. When the workflow's
  passes first, the run fails, as at any workflow timeout. This holds for a step with `continueOnError` too, so the
  steps that would run after it fails never start: give such a step a `timeout` shorter than the workflow's. A waiting
  step keeps its `maxConcurrency` slot, as a running step does.

### Transparent mode

The upstream authorization server redeems the grant; FrontMCP verifies the upstream's token as any other. When the
upstream's metadata lists `urn:ietf:params:oauth:grant-profile:wag`, the server logs one info line, on the first
metadata fetch `JwksService` makes for the upstream's keys (its `onProviderMetadata` option); startup makes no extra
request. The upstream's workload tokens are `person` principals unless `auth.principal` marks them machines from a
claim the upstream sets itself (never `platform`, `gty` or `agent_id`, which it copies from the grant), and per-caller
state stays apart only when the upstream issues a provider-qualified `sub`. See `configure-auth` (Workload tokens in
transparent mode) for the resolver.

---

## JWT and JWKS

### JwksService

The `JwksService` manages cryptographic keys for token signing and verification.

**Features:**

- Serves the public keys the server's own tokens verify with (`setPublicJwks`, from `LocalTokenKeys`); none while tokens are HS256
- Provider JWKS caching with TTL (default: 6 hours)
- Discovery via `.well-known/oauth-authorization-server`, then `.well-known/openid-configuration`
- `onProviderMetadata`: a callback that observes each metadata document fetched for a provider (the transparent-mode WAG notice)

**Key Methods:**

```typescript
class JwksService {
  // The public keys served at /.well-known/jwks.json ({ keys: [] } while tokens are HS256)
  getPublicJwks(): Promise<JSONWebKeySet>;
  setPublicJwks(jwks: JSONWebKeySet): void;

  // Verify a token from external providers (transparent mode)
  verifyTransparentToken(token: string, candidates: ProviderVerifyRef[]): Promise<VerifyResult>;

  // Cache provider JWKS
  setProviderJwks(providerId: string, jwks: JSONWebKeySet): void;
}
```

> **Gateway tokens** (public/local/orchestrated modes) are signed by the auth
> instance with its `LocalTokenKeys`: the configured `signKey`, else HS256 with
> its own secret. Verification lives on the instance
> (`LocalPrimaryAuth.verifyGatewayToken`, exposed on the `FrontMcpAuth` base),
> not on `JwksService`. It enforces signature + expiration and pins the
> algorithms the keys sign with;
> issuer equality is intentionally not enforced (proxy/tunnel tolerance).

### Token Structure

FrontMCP-issued **gateway tokens** (public/local/orchestrated modes) are JWTs
HS256-signed with the instance secret by default, so the header carries
`alg: "HS256"` and no `kid`. With an RSA, EC or Ed25519 private JWK as
`signKey` (`local.signKey` in local and remote mode), the header names that
key's `alg` and `kid`, and its public half is published at
`/.well-known/jwks.json`.

```json
{
  "header": {
    "alg": "HS256",
    "typ": "JWT"
  },
  "payload": {
    "sub": "user-uuid",
    "iss": "http://localhost:3001/api",
    "aud": "https://resource.example.com",
    "exp": 1234567890,
    "iat": 1234567800,
    "jti": "unique-token-id",
    "scope": "read write",
    "email": "user@example.com",
    "name": "John Doe"
  }
}
```

---

## Session Management

### Authorization Store

Manages OAuth artifacts during the authorization flow.

```mermaid
graph LR
  subgraph "Authorization Store"
    PC[Pending Authorizations<br/>10 min TTL]
    AC[Authorization Codes<br/>60s TTL, single-use]
    RT[Refresh Tokens<br/>30 day TTL, rotated,<br/>90 days after the sign-in at most]
  end

  subgraph "Backends"
    Mem[InMemoryAuthorizationStore<br/>Development]
    Redis[RedisAuthorizationStore<br/>Production]
  end

  PC --> Mem
  AC --> Mem
  RT --> Mem
  PC --> Redis
  AC --> Redis
  RT --> Redis
```

**Security Features:**

- Authorization codes are single-use (marked as used immediately)
- Refresh tokens are rotated on each use
- A grant ends 90 days after its sign-in (`GRANT_MAX_AGE_MS`): no refresh token of it lasts longer
- Automatic cleanup of expired records
- PKCE verification (S256 only per OAuth 2.1)

---

## Configuration

### Auth Options Schema

```typescript
// Public mode - no auth
type PublicAuthOptions = {
  mode: 'public';
  issuer?: string;
  sessionTtl?: number; // default: 3600
  anonymousScopes?: string[]; // default: ['anonymous']
  publicAccess?: PublicAccessConfig;
  jwks?: JSONWebKeySet;
  signKey?: JWK | Uint8Array;
};

// Transparent mode - pass-through tokens
type TransparentAuthOptions = {
  mode: 'transparent';
  remote: RemoteProviderConfig; // required
  expectedAudience?: string | string[];
  requiredScopes?: string[]; // default: []
  allowAnonymous?: boolean; // default: false
  anonymousScopes?: string[]; // default: ['anonymous']
  publicAccess?: PublicAccessConfig;
};

// Local - self-contained auth
type LocalAuthOptions = {
  mode: 'local';
  local?: LocalSigningConfig;
  tokenStorage?: TokenStorageConfig; // default: { type: 'memory' }
  allowDefaultPublic?: boolean; // default: false
  anonymousScopes?: string[]; // default: ['anonymous']
  publicAccess?: PublicAccessConfig;
  consent?: boolean; // default: false
  refresh?: TokenRefreshConfig;
  expectedAudience?: string | string[];
};

// Remote - proxy to upstream IdP
type RemoteAuthOptions = {
  mode: 'remote';
  remote: RemoteProviderConfig; // required
  local?: LocalSigningConfig;
  tokenStorage?: TokenStorageConfig;
  allowDefaultPublic?: boolean;
  anonymousScopes?: string[];
  publicAccess?: PublicAccessConfig;
  consent?: boolean;
  refresh?: TokenRefreshConfig;
  expectedAudience?: string | string[];
};
```

### Remote Provider Config

```typescript
type RemoteProviderConfig = {
  provider: string; // OAuth provider base URL
  name?: string; // Display name
  id?: string; // Unique identifier
  jwks?: JSONWebKeySet; // Inline JWKS for offline verification
  jwksUri?: string; // Custom JWKS URI
  clientId?: string; // For orchestrated mode
  clientSecret?: string; // For confidential clients
  scopes?: string[]; // Scopes to request
  dcrEnabled?: boolean; // Remote mode without clientId: register with the provider (RFC 7591)
  authEndpoint?: string; // Override
  tokenEndpoint?: string; // Override
  registrationEndpoint?: string; // For dcrEnabled; default: from the provider's metadata
  userInfoEndpoint?: string; // Override
};
```

---

## Well-Known Endpoints

| Endpoint                                  | Description                                        |
| ----------------------------------------- | -------------------------------------------------- |
| `/.well-known/oauth-authorization-server` | OAuth 2.0 Authorization Server Metadata (RFC 8414) |
| `/.well-known/jwks.json`                  | JSON Web Key Set (RFC 7517)                        |
| `/.well-known/oauth-protected-resource`   | Protected Resource Metadata                        |

### Example Authorization Server Metadata

```json
{
  "issuer": "http://localhost:3001/api",
  "authorization_endpoint": "http://localhost:3001/api/oauth/authorize",
  "token_endpoint": "http://localhost:3001/api/oauth/token",
  "userinfo_endpoint": "http://localhost:3001/api/oauth/userinfo",
  "jwks_uri": "http://localhost:3001/api/.well-known/jwks.json",
  "registration_endpoint": "http://localhost:3001/api/oauth/register",
  "response_types_supported": ["code"],
  "grant_types_supported": ["authorization_code", "refresh_token"],
  "code_challenge_methods_supported": ["S256"],
  "scopes_supported": ["openid", "profile", "email"]
}
```
