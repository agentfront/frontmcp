/**
 * Remote OAuth Proxy E2E Server
 *
 * Demonstrates `mode: 'remote'`: FrontMCP runs a local OAuth 2.1 server that
 * proxies user authentication to a SINGLE mandatory upstream IdP. The contract:
 *
 * - `/oauth/authorize` redirects STRAIGHT to the upstream IdP (no in-tree login
 *   page, no provider-selection page).
 * - The upstream IdP returns to `/oauth/provider/{id}/callback`; FrontMCP
 *   exchanges the code, stores the upstream tokens (encrypted), derives the
 *   session identity from the upstream user, and mints an HS256 FrontMCP token.
 * - Tools read the upstream token via `this.orchestration.getToken('upstream')`.
 *
 * The upstream issuer + client id are injected via environment variables so the
 * E2E can point them at a per-test `MockOAuthServer`. The provider id is pinned
 * to `'upstream'` via `providerConfig.id` so the tool can read it by a stable id.
 * TOKEN_STORAGE_SQLITE_PATH keeps the tokens in a SQLite file instead of memory.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { NotesApp } from './apps/notes';
import { ProfileApp } from './apps/profile';

const parsedPort = parseInt(process.env['PORT'] ?? '3133', 10);
const port = Number.isNaN(parsedPort) ? 3133 : parsedPort;

// The upstream IdP base URL (a MockOAuthServer issuer in tests). Falls back to a
// placeholder so the module still imports without the env set.
const upstreamIssuer = process.env['UPSTREAM_ISSUER'] ?? 'https://idp.example.com';
const upstreamClientId = process.env['UPSTREAM_CLIENT_ID'] ?? 'remote-proxy-client';
const upstreamClientSecret = process.env['UPSTREAM_CLIENT_SECRET'];

// How the provider's endpoints are found: set explicitly below (default), none set so they come from the provider's
// metadata (`discover`, the 2.0 default), or FrontMCP's appended paths (`appended`, `discoveryEnabled: false`).
const endpointsMode = process.env['UPSTREAM_ENDPOINTS'] ?? 'explicit';
// Provider claims to add to FrontMCP's token, comma-separated (`providerConfig.forwardClaims`); none by default.
const forwardClaims = process.env['UPSTREAM_FORWARD_CLAIMS']?.split(',').filter(Boolean);
// `REMOTE_DCR=1`: a production registration policy for MCP clients (`dcr`), its initial access token from the env.
const remoteDcr = process.env['REMOTE_DCR'] === '1';
const sqlitePath = process.env['TOKEN_STORAGE_SQLITE_PATH'];
// Where the MCP endpoint is; at the root by default.
const entryPath = process.env['ENTRY_PATH'];
// Other issuers the provider names users with, comma-separated (`providerConfig.additionalIssuers`); none by default.
const additionalIssuers = process.env['UPSTREAM_ADDITIONAL_ISSUERS']?.split(',').filter(Boolean);
// The provider's account API the `account` tool calls; `this.fetch()` may reach its host, also a loopback one.
const accountApi = process.env['UPSTREAM_ACCOUNT_API'];

@FrontMcp({
  info: { name: 'Demo Remote OAuth Proxy', version: '0.1.0' },
  apps: [ProfileApp, NotesApp],
  logging: { level: LogLevel.Warn },
  http: { port, ...(entryPath && { entryPath }) },
  ...(accountApi && { fetch: { egress: { allow: [new URL(accountApi).hostname] } } }),
  auth: {
    mode: 'remote',
    // The e2e specs sign in with ad-hoc client ids that aren't registered.
    requireRegisteredClients: false,
    provider: upstreamIssuer,
    clientId: upstreamClientId,
    clientSecret: upstreamClientSecret,
    scopes: ['openid', 'profile', 'email'],
    tokenStorage: sqlitePath ? { sqlite: { path: sqlitePath } } : 'memory',
    // The claim `auth.tenant` reads the caller's tenant from; none by default
    ...(process.env['AUTH_TENANT'] && { tenant: process.env['AUTH_TENANT'] }),
    // INCREMENTAL_AUTH=1 answers a tool of an app the token doesn't cover with an "authorize this app" link
    ...(process.env['INCREMENTAL_AUTH'] === '1' && { incrementalAuth: { enabled: true } }),
    // AUTH_TENANT_OPTIONAL=1 serves a token without that tenant (`tenantRequired: false`)
    ...(process.env['AUTH_TENANT_OPTIONAL'] === '1' && { tenantRequired: false }),
    providerConfig: {
      // Pin a stable upstream provider id so tools can read its token by id.
      id: 'upstream',
      // The MockOAuthServer serves /oauth/authorize + /oauth/token + /userinfo,
      // which differ from FrontMCP's default OIDC-path derivation (/authorize,
      // /token, /userinfo). Override them explicitly — this also exercises the
      // `providerConfig` endpoint-override path for non-standard IdPs.
      ...(endpointsMode === 'explicit' && {
        authEndpoint: `${upstreamIssuer}/oauth/authorize`,
        tokenEndpoint: `${upstreamIssuer}/oauth/token`,
        userInfoEndpoint: `${upstreamIssuer}/userinfo`,
      }),
      ...(endpointsMode === 'appended' && { discoveryEnabled: false }),
      ...(forwardClaims && { forwardClaims }),
      ...(additionalIssuers && { additionalIssuers }),
    },
    ...(remoteDcr && {
      dcr: {
        enabled: true,
        allowedRedirectUris: ['https://client.example.com/callback'],
        initialAccessToken: process.env['REMOTE_DCR_TOKEN'],
        rateLimit: { maxRequests: 3 },
      },
    }),
  },
  transport: {
    protocol: {
      sse: true,
      streamable: true,
      json: true,
      stateless: false,
      legacy: false,
      strictSession: false,
    },
  },
})
export default class RemoteProxyServer {}
