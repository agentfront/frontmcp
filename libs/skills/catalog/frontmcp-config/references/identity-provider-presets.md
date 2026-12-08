---
name: identity-provider-presets
description: Tested auth presets for Auth0, Okta, Microsoft Entra ID, Keycloak, Clerk and WorkOS, in transparent and remote mode.
---

# Identity provider presets

`transparent` mode accepts the provider's own access tokens (it checks them against the provider's keys).
`remote` mode signs users in at the provider and issues FrontMCP's own tokens. Each preset below is checked by the
`demo-e2e-recipes` e2e test (`apps/e2e/demo-e2e-recipes/src/recipes/identity-providers.ts`) against the auth option
schema. Replace the placeholders; keep secrets in environment variables.

| Provider           | `provider` (the token issuer)                                 | `expectedAudience` (transparent) | Notes                                                                                              |
| ------------------ | ------------------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------- |
| Auth0              | `https://<tenant>.<region>.auth0.com/` (trailing slash)       | the API identifier               | Create an API so access tokens are JWTs with that audience.                                        |
| Okta               | `https://<org>.okta.com/oauth2/default`                       | `api://default`                  | Use a custom authorization server; the org server's tokens cannot be verified by others.           |
| Microsoft Entra ID | `https://login.microsoftonline.com/<tenant-id>/v2.0`          | the application (client) ID      | Set `accessTokenAcceptedVersion: 2` in the app manifest so tokens carry the v2 issuer.             |
| Keycloak           | `https://<host>/realms/<realm>`                               | the client ID                    | Add an audience mapper to the client so tokens carry it in `aud`.                                  |
| Clerk              | `https://<app>.clerk.accounts.dev` (or your Frontend API URL) | your server's URL                | Session tokens carry no `aud`: use Clerk's OAuth access tokens, or a JWT template that sets `aud`. |
| WorkOS AuthKit     | `https://<subdomain>.authkit.app`                             | the client ID                    | AuthKit puts the client ID in access tokens' `aud`.                                                |

## Transparent

```typescript
@FrontMcp({
  info: { name: 'mcp', version: '1.0.0' },
  apps: [MainApp],
  auth: {
    mode: 'transparent',
    provider: 'https://your-org.okta.com/oauth2/default',
    expectedAudience: 'api://default',
  },
})
export default class Server {}
```

## Remote

```typescript
auth: {
  mode: 'remote',
  provider: 'https://login.microsoftonline.com/<tenant-id>/v2.0',
  clientId: process.env.ENTRA_CLIENT_ID,
  clientSecret: process.env.ENTRA_CLIENT_SECRET,
  scopes: ['openid', 'profile', 'email', 'offline_access'],
}
```

- Register `<server>/oauth/callback` as a redirect URI at the provider.
- `offline_access` asks for a refresh token, so FrontMCP renews upstream tokens (Keycloak and Clerk issue refresh
  tokens without it).
- Endpoints come from the provider's OpenID metadata; override `providerConfig.authEndpoint`, `tokenEndpoint`,
  `userInfoEndpoint` or `jwksUri` only for a provider that publishes none.

See `configure-auth-modes.md` for every option of both modes.
