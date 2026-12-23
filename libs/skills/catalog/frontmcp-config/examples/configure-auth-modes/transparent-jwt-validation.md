---
name: transparent-jwt-validation
reference: configure-auth-modes
level: basic
description: 'Validate externally-issued JWTs without managing token lifecycle on the server.'
tags: [config, auth, transparent, auth-modes, modes, jwt]
features:
  - "Using `mode: 'transparent'` to validate tokens from an external identity provider"
  - 'Setting `expectedAudience` to restrict which tokens are accepted'
  - 'The server fetches JWKS from `{provider}/.well-known/jwks.json` automatically'
  - 'Issuer (`iss`) is validated against `provider` by default; opt out or extend with `providerConfig.verifyIssuer` / `additionalIssuers`'
---

# Transparent JWT Validation

Validate externally-issued JWTs without managing token lifecycle on the server.

## Code

```typescript
// src/server.ts
import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'get_profile',
  description: 'Get the authenticated user profile',
  inputSchema: { userId: z.string() },
  outputSchema: { id: z.string(), email: z.string() },
})
class GetProfileTool extends ToolContext {
  async execute(input: { userId: string }) {
    return { id: input.userId, email: `${input.userId}@example.com` };
  }
}

@App({
  name: 'api',
  auth: {
    mode: 'transparent',
    provider: 'https://auth.example.com',
    expectedAudience: 'my-api',
    clientId: 'my-client-id',
  },
  tools: [GetProfileTool],
})
class ApiApp {}

@FrontMcp({
  info: { name: 'transparent-server', version: '1.0.0' },
  apps: [ApiApp],
})
class Server {}
```

## What This Demonstrates

- Using `mode: 'transparent'` to validate tokens from an external identity provider
- Setting `expectedAudience` to restrict which tokens are accepted
- The server fetches JWKS from `{provider}/.well-known/jwks.json` automatically
- Issuer (`iss`) is validated against `provider` by default; opt out or extend with `providerConfig.verifyIssuer` / `additionalIssuers`

## Claim validation

A valid JWKS signature only proves the IdP signed the token — not that it was
minted for this server. Because every service behind the same IdP shares the
signing keys, transparent mode also validates two claims:

- **Issuer (`iss`)** — validated against `provider` by default (matched with or
  without a trailing slash). Add trusted extras with
  `providerConfig.additionalIssuers: ['https://gateway.example']`. To turn the
  check off for a trusted gateway whose re-minted issuer you cannot enumerate,
  set `providerConfig.verifyIssuer: false` — and keep a strict `expectedAudience`
  when you do.
  The users of an extra issuer are callers of their own, even with a `sub` that
  `provider` uses too. With `auth.tenant`, list the tenants it may name:
  `issuerTenants: { 'https://gateway.example': ['acme'] }`.
- **Audience (`aud`)** — the token must carry one, and it must match
  `expectedAudience`. A token without an `aud` is refused (401). For an IdP
  that issues tokens without one, set `requireAudience: false`: such tokens are
  then accepted, whichever service they were issued for, and the server warns at
  startup. Up to 1.13 they were accepted by default.

```typescript
auth: {
  mode: 'transparent',
  provider: 'https://auth.example.com',
  expectedAudience: 'my-api',
  providerConfig: {
    // trust one extra issuer (e.g. a gateway that re-mints tokens)
    additionalIssuers: ['https://gateway.example'],
    // verifyIssuer: false, // ⚠️ disables the iss check entirely — last resort
  },
}
```

## Related

- See `configure-auth-modes` for a comparison of all auth modes
- See `configure-auth` for the full authentication setup guide
