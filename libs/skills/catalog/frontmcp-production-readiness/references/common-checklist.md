---
name: common-checklist
description: Security, performance, reliability, and observability checks for all deployment targets
---

# Common Production Readiness Checklist

These checks apply to ALL deployment targets. Run them first, then proceed to your target-specific checklist.

## Security

### Authentication & Authorization

- [ ] JWT_SECRET is set to a strong random value (not the default)
- [ ] `auth` is set in `@FrontMcp` (on every app of a `splitByApp` server): since 2.0 a production server without it refuses to start (`AUTH_MODE_REQUIRED`); `{ mode: 'public' }` keeps it open on purpose
- [ ] API keys/tokens are loaded from environment variables, never hardcoded
- [ ] Session storage uses Redis or platform-native store (not in-memory) for multi-instance
- [ ] `MCP_SESSION_SECRET` is the same on every instance — a session id minted under another secret is answered 404 (the client re-initializes), in every auth mode including `public`
- [ ] `MCP_SESSION_SECRET` is set: an HTTP server in production, or in a distributed deployment, whose `transport.defaultProtocolVersion` is `'legacy'` (the Node default) refuses to start without it (`SESSION_SECRET_REQUIRED`); one whose fallback is `'2026-07-28'` (the default of a Worker with `sessions`) starts, logs a warning, answers older clients' `initialize` with `500 SESSION_SECRET_REQUIRED`, and reports a `degraded` `session-secret` check on `/readyz`. A server that keeps no sessions needs none for them: `transport.protocol: 'stateless-api'`, `createFetchHandler()`, a Worker without `sessions`. A Worker with `runs`, or in production with `notifications`, needs it also without `sessions`, and does not start without it. Stored elicitations, events, CodeCall runs and Remember still use it when their own secret is unset
- [ ] Session TTL is configured appropriately (not infinite)
- [ ] Tool-level authorization is enforced where needed (ApprovalPlugin or custom)
- [ ] OAuth redirect URIs are restricted to known domains
- [ ] Any proxy in front of `/oauth/token` and `/oauth/register` keeps their `Cache-Control: no-store` / `Pragma: no-cache` headers (FrontMCP sends them on every response, errors included) and never caches those paths
- [ ] `FRONTMCP_PUBLIC_URL` is pinned to the canonical origin — issuer / resource / OAuth-discovery URLs and the transparent-mode expected audience derive from it, not from request headers. `X-Forwarded-Host`/`X-Forwarded-Proto` are ignored by default; only set `FRONTMCP_TRUST_PROXY=1` behind a proxy that strips client-supplied forwarded headers, and have it send one scheme (`https`) and a bare host (a value with a URL delimiter, or a list of schemes, is not used). The Web fetch handler (`createFetchHandler`, Workers) takes the address from the request URL, never from a `Host` header that disagrees with it
- [ ] `auth.requireRegisteredClients` left at its default `true` (local/remote) so unknown clients can't present an attacker-chosen `redirect_uri` (auth-code interception). Clients register via DCR / `dcr.clients` / CIMD; a production remote-mode server has neither DCR nor `dcr.clients`, so its MCP clients must use CIMD
- [ ] `auth.allowedScopes` lists the scopes the server may grant (local/remote); anything else a client asks for is dropped
- [ ] Transparent mode sets `auth.expectedAudience` (bind tokens to this resource) and validates issuer (`providerConfig.verifyIssuer`, default on)

### CORS Configuration

- [ ] CORS is NOT permissive (don't allow all origins in production)
- [ ] Specific allowed origins are listed: `cors: { origin: ['https://your-app.com'] }`
- [ ] Credentials mode is only enabled if cookies/sessions are needed
- [ ] Preflight cache (`maxAge`) is set to reduce OPTIONS requests

### DNS Rebinding Protection

- [ ] `security.dnsRebindingProtection.allowedHosts` (or `FRONTMCP_ALLOWED_HOSTS`) names the public
      hostname(s) — on a routable bind the derived default is **not** enforced, and FrontMCP logs a
      warning saying so
- [ ] Startup logs show no `DNS-rebinding protection is not enforcing a Host allow-list` warning, and
      the production audit reports `[Security] DNS_REBINDING_PROTECTED` (not `DNS_REBINDING_NOT_ENFORCED`)
- [ ] Include the port when the public URL uses a non-default one (`api.example.com:8443`)
- [ ] On a routable bind, `allowedOrigins` is set when a browser client connects, so a foreign `Origin` is refused.
      A loopback bind derives its own origins (plus the `cors.origin` list) and refuses any other `Origin`

### Input Validation

- [ ] All tool inputs use Zod schemas (never trust raw input)
- [ ] All tool outputs use `outputSchema` to prevent data leaks; `output.undeclaredKeys` is not `'keep'` for a tool whose answers can carry secrets (the default strips undeclared keys)
- [ ] Path parameters and query params are validated
- [ ] File paths are sanitized to prevent directory traversal
- [ ] SQL queries use parameterized statements (never string interpolation)
- [ ] `fetch.egress` lists exactly the internal services `this.fetch` must reach (`allow` hosts and CIDRs, or `allowPrivate`); everything else private, link-local or cloud metadata stays refused with `EGRESS_DENIED` (since 2.0). Behind a proxy dispatcher or on Workers the checks are weaker: set `fetch.egress.strict: true` to refuse what cannot be pinned (see `create-tool` execution context)

### Secrets Management

- [ ] No secrets in source code or git history
- [ ] `.env` files are in `.gitignore`
- [ ] Production secrets are managed via secret manager (AWS SSM, Vault, etc.)
- [ ] API keys have minimum required permissions
- [ ] Secrets are rotated on a schedule
- [ ] Multi-instance: `VAULT_SECRET` (or a `JWT_SECRET` of 32 bytes or more) is set to the same value on every instance — it signs MCP 2026-07-28 `requestState`, and without it a multi-round tool (`elicit()` / `sample()`) whose next round lands on another instance starts over. Startup logs show neither `requestState is signed with a per-process key` nor `JWT_SECRET is under 32 bytes`
- [ ] `authProvidersVault` on a shared store (Redis, SQLite, Vercel KV, Upstash, `{ adapter }`): `VAULT_SECRET` (or `authProvidersVault.keys`) is set on every instance. The stored credentials are encrypted with it, never with `JWT_SECRET`, and production refuses to start without it (`VAULT_SECRET_REQUIRED`). Upgrading from 1.x without `VAULT_SECRET`: set it to the value of `JWT_SECRET` so stored credentials still read
- [ ] `authProvidersVault: { audit: true }` where you need a record of who connected, rotated, revoked or used which credential: one `credential.audit` line at info level per change and use, identifiers hashed under the vault secret (`credentialAuditId()` finds a user's lines), never a credential value

### Rate Limiting

- [ ] Rate limiting is configured for public-facing endpoints
- [ ] Per-client/per-IP limits are set
- [ ] The default server-wide limit (since 2.0: 600 requests a minute and 20 calls at once per caller) fits your callers; set `throttle.global` / `throttle.globalConcurrency`, or `throttle: { enabled: false }`, if not, and `FRONTMCP_TRUST_PROXY=1` behind a load balancer
- [ ] Multi-instance: `throttle.storage` uses the storage shape `{ type: 'redis', redis: { config: { host, port } } }` (not the top-level `redis` shape, which silently falls back to auto-detection)
- [ ] Decided what happens when the throttle Redis is down, at startup or mid-run: the default fails closed (`GuardStorageUnavailableError`); `throttle.storage.fallback: 'memory'` uses per-instance counters instead
- [ ] Large payload limits are set to prevent memory exhaustion

### Dependencies

- [ ] `npm audit` shows no high/critical vulnerabilities
- [ ] Dependencies are pinned or use tilde ranges (not `*` or `latest`)
- [ ] No unused dependencies in package.json

## Performance

### Caching

- [ ] CachePlugin is configured for read-heavy tools
- [ ] Cache TTL is tuned per tool (not one-size-fits-all)
- [ ] Stale cache invalidation strategy is defined

### Response Optimization

- [ ] Large responses are paginated or streamed
- [ ] Tools return only necessary data (no over-fetching)
- [ ] Binary data uses proper encoding (base64 only when necessary)

### Memory Management

- [ ] No memory leaks from event listeners or unclosed connections
- [ ] Large data processing uses streams instead of buffering
- [ ] Provider lifecycle `dispose()` is implemented for cleanup
- [ ] Session storage has TTL to prevent unbounded growth

## Reliability

### State Kept in Memory

- [ ] The startup warning `This production server keeps this state in memory` is gone: each store it lists (sessions, sign-ins and refresh tokens, rate-limit counts, background tasks, elicitation, SSE events, job runs, `authProviders` credentials, CachePlugin, RememberPlugin) is set to a shared store with the option it names, or memory is a deliberate choice for a single instance
- [ ] `storage: { memory: 'acknowledged' }` only on a server meant to keep memory; `storage: { memory: 'error' }` makes startup fail with the same list (`IN_MEMORY_STATE`) where every store must be shared

### Error Handling

- [ ] All tools use `this.fail()` with specific MCP error classes
- [ ] Unknown errors are caught and wrapped (never expose stack traces)
- [ ] Error responses include MCP error codes for client handling
- [ ] Async errors are properly caught (no unhandled promise rejections)

### Retry & Circuit Breaking

- [ ] External API calls have retry logic with exponential backoff
- [ ] Circuit breaker pattern for unreliable downstream services
- [ ] Timeouts are set for all external calls
- [ ] Job retries have maximum attempt limits

## Observability

### Logging

- [ ] Logs use structured format (JSON in production)
- [ ] Log levels are appropriate (info for normal, error for failures)
- [ ] Sensitive data is redacted from logs (tokens, passwords, PII)
- [ ] Request/response logging includes correlation IDs

### Health & Readiness

- [ ] `/healthz` endpoint is reachable from load balancer or orchestrator
- [ ] `/readyz` endpoint is configured for Kubernetes readiness or similar
- [ ] Custom probes added for external dependencies (databases, APIs, queues)
- [ ] `includeDetails: false` in production to avoid leaking infrastructure topology
- [ ] Probe timeout (`readyz.timeoutMs`) is lower than orchestrator probe timeout
- [ ] `toolsHash` from `/readyz` is monitored for config drift across instances

### Monitoring

- [ ] Request count and latency metrics are exposed
- [ ] Error rate metrics are tracked
- [ ] Tool execution duration is measured
- [ ] Error tracking service is integrated (Sentry, Datadog, etc.)
- [ ] OTel `MeterProvider` registered (not just the tracer)
- [ ] `frontmcp_skills_bundle_pulls_total` is scraped
- [ ] `frontmcp_skills_signature_failures_total` is alerted on
- [ ] `frontmcp_skills_replay_rejects_total` is alerted on
- [ ] `skillsConfig.audit.metrics` is set with `createSkillAuditMetrics({ createCounter })`, and `frontmcp_skills_audit_dropped_total` and `frontmcp_skills_audit_write_failures_total` are alerted on

## Jobs & Workflows (if enabled)

- [ ] Jobs keep their runs in a shared store for production: `jobs.store.redis` across machines, `jobs.store.sqlite` on one machine, `jobs.store: { type: 'cloudflare-d1' }` or `{ type: 'cloudflare-durable-object' }` on Cloudflare Workers, or the top-level `redis` / `sqlite` they fall back to
- [ ] A server with webhook workflows (`trigger: 'webhook'`), webhook channels with `auth: { type: 'hmac' }` or a signed events publish endpoint that runs as several instances has a store they share, so a signed request takes effect once: `redis` (Upstash too) across machines, `sqlite` on one, on Cloudflare Workers `idempotency: { store: { type: 'cloudflare-d1' } }`, or, with `local` or `remote` auth, an `auth.tokenStorage` on Redis, Durable Objects or D1. The same store makes a DPoP proof count once with `auth.dpop`
- [ ] Long jobs set `timeout` (or `jobs.defaultTimeoutMs`) and a `cleanup` for what they start; `jobs.admission` bounds heavy jobs (`concurrency`, `memoryMb`), with `scope: 'machine'` when detached runs or several servers share the machine
- [ ] CPU-heavy jobs use `runner: 'worker'`; work that must finish across a restart uses `runner: 'detached'` on a shared store, from a server started from its entry (not on serverless or edge)
- [ ] Detached runners are allowed to outlive the server (a container's restart stops them with it); `reapOrphans(JOB_WORKER_MARKER)` stops the ones left behind by a server that is gone for good
- [ ] Job retry config has reasonable `maxAttempts` and `maxBackoffMs`
- [ ] Workflow timeout is set to prevent runaway workflows
- [ ] Job execution times are monitored (long-running jobs need alerting)
- [ ] Workflow step `continueOnError` is only used for non-critical steps

## Skills HTTP Endpoints (if enabled)

- [ ] Skills HTTP auth is configured (`skillsConfig.auth: 'api-key'` or `'bearer'`)
- [ ] Skills caching is enabled for production (`skillsConfig.cache: { enabled: true }`)
- [ ] No proxy or CDN rule caches `/llm.txt`, `/llm_full.txt` or `/skills`, which answer `Cache-Control: no-store`
- [ ] `/llm.txt` and `/skills` endpoints are tested for correct responses
- [ ] Skill audit log enabled (`skillsConfig.audit.enabled: true`) for production
- [ ] Audit signer is RS256 with a key rotation policy (`Rs256AuditSigner` + bundle-signing key)
- [ ] Audit store is persistent (`StorageAdapterAuditStore` with Redis / Upstash / SQLite)
- [ ] Audit chain verifier (`verifyChain`) runs in CI on the latest tail
- [ ] Single-writer constraint respected (v1.2.0): writes routed to a single elected leader pod
- [ ] `instructions` is set or `skillsConfig.injectInstructions` tuned for clients
- [ ] With `injectInstructions: 'append'`, `'prepend'` or `'replace'`, the skill catalog summary stays within the 16 KB ceiling (the default `'compact'` sends one line)
- [ ] The server logs no `instructionsBudget` warning at startup, and `frontmcp build --strict-lint` passes (instructions and tool descriptions within budget, every listed entry described)
- [ ] Lazy apps: the `frontmcp.manifest.json` that `frontmcp build` wrote ships next to the server's entry (production refuses to start a lazy app without it), and no `does not match frontmcp.manifest.json` warning follows a lazy app's first call

## ExtApps / Widgets (if enabled)

- [ ] Host capabilities are reviewed — only enable what widgets need
- [ ] `serverToolProxy` is disabled if widgets should not call MCP tools with the earlier `ui/callServerTool` (it does not cover the standard `tools/call` a widget sends through its host, which runs as any MCP client call)
- [ ] Widget session validation is active (default with HTTP transport)
- [ ] CSP headers are configured for hosted widget origins

## SQLite (if used)

- [ ] WAL mode is enabled for concurrent read/write performance
- [ ] Database file path is writable and persistent (not ephemeral storage)
- [ ] Backup strategy is defined (periodic file copy or WAL checkpoint)
- [ ] Database size is monitored to prevent disk exhaustion

## Documentation

- [ ] README.md is up-to-date for the deployment target (see `frontmcp-setup` → `references/readme-guide.md`)
- [ ] API documentation covers all tools and resources
- [ ] Environment variables are documented in `.env.example`

## Common Anti-Patterns

| Anti-Pattern              | Fix                                         |
| ------------------------- | ------------------------------------------- |
| Default JWT_SECRET        | Set a strong random secret                  |
| In-memory session store   | Use Redis or platform-native storage        |
| `cors: { origin: '*' }`   | Restrict to known origins                   |
| No output schema on tools | Always define `outputSchema`                |
| Synchronous file I/O      | Use async operations from `@frontmcp/utils` |
| Hardcoded secrets         | Use environment variables                   |
| Unbounded caching         | Set TTL on all caches                       |

## Examples

| Example                                                                              | Level        | Description                                                                                                                                                    |
| ------------------------------------------------------------------------------------ | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`caching-and-performance`](../examples/common-checklist/caching-and-performance.md) | Advanced     | Shows how to configure caching with the real `CachePlugin.init(...)` API and how to size connection pools so the server does not exhaust downstream resources. |
| [`observability-setup`](../examples/common-checklist/observability-setup.md)         | Intermediate | Shows how to configure structured logging, error handling with MCP error codes, and monitoring integration for production.                                     |
| [`security-hardening`](../examples/common-checklist/security-hardening.md)           | Basic        | Shows how to configure authentication, CORS, input validation, rate limiting, audit logging, and observability counters for a production FrontMCP server.      |

> See all examples in [`examples/common-checklist/`](../examples/common-checklist/)
