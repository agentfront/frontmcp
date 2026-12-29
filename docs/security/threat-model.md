# Threat model

This is the threat model of the FrontMCP framework: the `@frontmcp/*` packages and the `frontmcp` CLI. It names what an attacker would want, where trust changes hands, and, for each boundary, the STRIDE threats with the mitigation that answers them and the tests that hold it. It complements the layer table in [SECURITY-TESTS.md](../../SECURITY-TESTS.md), which states each security property; this page says which attacker each property stops.

It describes the framework, not a deployment. A server built with FrontMCP inherits these mitigations, and its operator owns the choices listed under [Residual risks](#residual-risks).

Keep it in step with the code. A change that adds a boundary, an entry path or an opt-out updates this page in the same pull request.

## How to read the tests

- **Public specs** are the `*.security.spec.ts` files under `libs/` and the e2e suites under `apps/e2e/`. They are named by path.
- **Security suite** means the private `security-tests` submodule ([SECURITY-TESTS.md](../../SECURITY-TESTS.md)), named here by its layer, for example "security suite, layer 4". Its specs hold the attempts, so they are not quoted in public. Which invariants are still open is recorded there, not here.

## Assets

| Asset                                                                    | Where it lives                                                                                                                   |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| Caller identity: access, refresh and ID tokens, authorization codes      | `libs/auth`, `libs/sdk/src/auth`                                                                                                 |
| Server secrets: `JWT_SECRET`, `MCP_SESSION_SECRET`, `VAULT_SECRET`, keys | the operator's environment; derived keys in `libs/auth/src/session`, `libs/auth/src/vault`                                       |
| Upstream credentials: provider tokens, API keys in the credential vault  | `libs/auth/src/vault`, `libs/auth/src/session/session-credential-vault.ts`                                                       |
| Sessions and their streams                                               | `libs/sdk/src/transport`                                                                                                         |
| The tools, resources, prompts, jobs and workflows a server exposes       | `libs/sdk/src/tool`, `resource`, `prompt`, `job`, `event`                                                                        |
| Data each caller stores: cache entries, memories, approvals, run records | `plugins/plugin-cache`, `plugin-remember`, `plugin-approval`, `plugin-codecall`, `libs/utils/src/storage`, `libs/storage-sqlite` |
| The operator's network: internal addresses, cloud metadata               | reached through `this.fetch` (`libs/sdk/src/context/egress`)                                                                     |
| The developer's machine: files, local sockets, `.env` values             | `libs/cli`, `libs/sdk/src/shared`                                                                                                |
| The published packages and their provenance                              | `.github/workflows/publish-release.yml`, npm                                                                                     |
| Availability of the server                                               | every boundary                                                                                                                   |

## Attackers

- A remote client with no credentials, or with a token issued for another resource.
- An authenticated caller trying to act beyond its authorities, or as another caller or tenant.
- A model that writes scripts or tool arguments under prompt injection.
- A malicious or compromised upstream: a remote MCP server, an OpenAPI service, an OAuth provider, a CIMD document.
- A web page or frame in the same browser.
- Another user on the same machine, or an untrusted project folder opened with the CLI.
- A supply-chain attacker: a dependency, a GitHub Action, or a pull request to this repository.

## Trust boundaries

| #   | Boundary                                | SECURITY-TESTS.md layers |
| --- | --------------------------------------- | ------------------------ |
| B1  | MCP client and server transport         | 2, 4, 5                  |
| B2  | OAuth, sign-in and the credential vault | 1, 2, 10                 |
| B3  | Tool execution and hooks                | 3, 8, 9                  |
| B4  | CodeCall's Enclave sandbox              | 6                        |
| B5  | `this.fetch` egress                     | 10                       |
| B6  | Plugins and remote MCP servers          | 3, 10                    |
| B7  | Storage backends                        | 9, 10                    |
| B8  | The dev CLI and bridge                  | 7                        |
| B9  | Browser builds                          | 3, 9, 10                 |
| B10 | Supply chain and release                | none: CI and release     |

## B1. MCP client and server transport

Streamable HTTP, legacy SSE, stdio, in-process (`create()`, `connect()`, direct clients) and unix sockets. What crosses: requests, session ids, notifications and streams.

- **S: forged or fixed session id.** Session ids are AES-256-GCM sealed and must be in their canonical spelling (`isCanonicalSessionId`, `libs/auth/src/session/utils/session-crypto.utils.ts`). Each id is bound to the token that created it (`getTokenSignatureFingerprint`, `libs/sdk/src/auth/session/utils/session-id.utils.ts`). An id that `session:verify` did not verify gets 404 on every transport. Tests: security suite, layer 4; `apps/e2e/demo-e2e-errors/e2e/mcp-endpoint-refusals.e2e.spec.ts`.
- **S: using another caller's session.** Live transports are keyed by the token's hash, and `getStoredSession` refuses another token (`libs/sdk/src/transport/transport.registry.ts`). On Cloudflare Durable Objects the first verified caller owns the session (`claimPersistentSession`, `libs/sdk/src/transport/persistent-session-owner.ts`). Tests: security suite, layer 4; `apps/e2e/demo-e2e-cloudflare/e2e/cloudflare-sessions.e2e.spec.ts`, `apps/e2e/demo-e2e-redis/e2e/session-cleanup.e2e.spec.ts`.
- **S: identity that differs by transport.** stdio reads its caller from `auth.stdio.identity` (`FRONTMCP_STDIO_TOKEN`, verified like an HTTP token; `libs/sdk/src/auth/stdio-identity.ts`). Tests: security suite, layer 2; `libs/sdk/src/auth/__tests__/sessionless-20260728.security.spec.ts`, `apps/e2e/demo-e2e-direct/e2e/direct-auth-token.e2e.spec.ts`.
- **S: DNS rebinding against a local server.** `security.dnsRebindingProtection` is on by default; `validateHostHeaders` checks Host, X-Forwarded-Host and Origin against hosts derived from the bind address and issuer (`libs/sdk/src/server/security/host-validation.ts`, `resolve-allowed-hosts.ts`). `@HttpRoute` mutations must be same-origin (`isSameOriginRequest`). Tests: security suite, layer 5; `apps/e2e/demo-e2e-standalone/e2e/dns-rebinding-default.e2e.spec.ts`, `apps/e2e/demo-e2e-security/e2e/loopback-origin.e2e.spec.ts`.
- **T: tampered session payload or request body.** The id is authenticated encryption. A POST that is not `application/json` gets 415 (`libs/sdk/src/scope/flows/http.request.flow.ts`). Tests: `mcp-endpoint-refusals.e2e.spec.ts`.
- **R: unattributed requests.** Every request is logged with a request id; credential headers are redacted and session ids truncated (`libs/sdk/src/scope/flows/request-log.redaction.ts`).
- **I: internals in errors.** Internal errors are masked in production and logged under an `errorId` (`libs/sdk/src/transport/mcp-refusal.ts`). Tests: `mcp-endpoint-refusals.e2e.spec.ts`, `apps/e2e/demo-e2e-env-awareness/e2e/env-awareness-error-fields.e2e.spec.ts`.
- **I: events replayed into another session.** The event store is scoped per session (`libs/sdk/src/transport/event-stores/session-scoped.event-store.ts`). Tests: security suite, layer 4; `apps/e2e/demo-e2e-transport-recreation/e2e/event-replay-cross-session.e2e.spec.ts`.
- **I: cross-origin reads.** No CORS headers unless `http.cors` or `FRONTMCP_CORS_ORIGINS` is set (`libs/sdk/src/server/middleware/cors-env.ts`); startup warns on `origin: true` (`CORS_ORIGIN_TRUE`, `libs/sdk/src/server/security/security-audit.ts`). Tests: `apps/e2e/demo-e2e-host-express/e2e/cors-preflight.e2e.spec.ts`.
- **D: large bodies, floods.** `http.bodyLimit` (4 MB by default) answers 413 before parsing. In production `applyProductionThrottle` limits each caller to 600 requests a minute and 20 concurrent calls, and a failed limit store fails closed with 503 (`libs/sdk/src/front-mcp/production-throttle.ts`, `@frontmcp/guard`). Tests: security suite, layer 5; `libs/sdk/src/auth/__tests__/oauth-routes-throttle.security.spec.ts`, `apps/e2e/demo-e2e-secure-defaults/e2e/default-throttle.e2e.spec.ts`, `apps/e2e/demo-e2e-guard/e2e/guard-rate-limit.e2e.spec.ts`.
- **D: ending another caller's session.** `DELETE` needs the caller whose verified session it is (`authorizeSessionTermination`, `libs/sdk/src/common/utils/decide-request-intent.utils.ts`). Tests: security suite, layer 4; `apps/e2e/demo-e2e-distributed/e2e/delete-in-flight.e2e.spec.ts`.
- **E: protocol downgrade or header mismatch.** Unknown protocol versions are answered with the latest; for 2026-07-28 the `MCP-Protocol-Version` header must match the request (`libs/sdk/src/transport/mcp-20260728/request-validation.ts`). Tests: `apps/e2e/demo-e2e-protocol-20260728/e2e/request-headers.e2e.spec.ts`.
- **E: another local user on a unix socket.** The socket directory must not be replaceable by another user, and the socket is created owner-only, 0600 (`assertSafeSocketDirectory`, `listenOwnerOnly`, `libs/sdk/src/server/security/unix-socket-guard.ts`). Tests: security suite, layer 7; `apps/e2e/demo-e2e-unix-socket/e2e/unix-socket.e2e.spec.ts`.

## B2. OAuth, sign-in and the credential vault

The built-in authorization server (orchestrated and local modes), transparent and remote token verification, CIMD and dynamic client registration, and the encrypted stores for upstream credentials.

- **S: stolen code or open redirect.** Registered clients must match `redirect_uris` exactly; unregistered clients are refused (`requireRegisteredClients`, default true, `libs/auth/src/options/orchestrated.schema.ts`). Invalid requests render an error page and never redirect (`libs/sdk/src/auth/flows/oauth.authorize.flow.ts`). Default and anonymous providers, and DCR without an allowlist, accept loopback redirects only (`isLoopbackRedirectUri`). Tests: security suite, layer 1; `libs/sdk/src/auth/__tests__/authorize-without-sign-in.security.spec.ts`, `oauth-details.security.spec.ts`, `apps/e2e/demo-e2e-local-auth/e2e/local-auth-dcr.e2e.spec.ts`.
- **S: code redeemed by another client.** PKCE S256 only; a code is single-use and bound to its client and redirect URI, and a replayed code revokes the refresh-token family (`libs/sdk/src/auth/instances/instance.local-primary-auth.ts`). Client secrets are compared in constant time (`libs/auth/src/authorization/dcr-client.registry.ts`). Tests: security suite, layer 1; `apps/e2e/demo-e2e-local-auth/e2e/local-auth.e2e.spec.ts`.
- **S: sign-in or consent CSRF.** A browser binding cookie ties the authorize request to the browser that finishes it, and the auth UI and federated consent carry CSRF values compared in constant time (`libs/auth/src/session/signin-binding.ts`, `oauth.callback.flow.ts`, `oauth.provider-callback.flow.ts`). Tests: `signin-browser-binding.security.spec.ts`, `federated-consent-csrf.security.spec.ts`, `auth-ui-browser-signin.security.spec.ts`, `oauth-login-pages.security.spec.ts`, `remote-provider-callback.security.spec.ts` (all in `libs/sdk/src/auth/__tests__/`).
- **S: guessing a static API key.** Keys are compared as SHA-256 digests in constant time (`handleStaticToken`, `libs/sdk/src/auth/flows/session.verify.flow.ts`). Tests: `authorize-without-sign-in.security.spec.ts`.
- **S: a hostile CIMD document.** Fetching it blocks private addresses, refuses redirects and caps size and time by default (`libs/auth/src/cimd/cimd.types.ts`). Tests: `apps/e2e/demo-e2e-cimd/e2e/cimd.e2e.spec.ts`.
- **T: forged token or algorithm confusion.** Transparent mode accepts asymmetric algorithms only and checks the issuer (`TRANSPARENT_JWT_ALGS`, `libs/auth/src/jwks/jwks.service.ts`); gateway tokens need an HS256 secret of at least 32 bytes. Tests: security suite, layer 2; `token-verification.security.spec.ts`, `issuer-consistency.security.spec.ts`, `local-provider-issuer.security.spec.ts`, `remote-openid-discovery.security.spec.ts`.
- **T: a vault record moved to another key.** A record opens only under the key it was sealed for (`openRecord`, `libs/auth/src/vault/auth-providers.vault.ts`). Tests: security suite, layer 10.
- **R: credential use without a trail.** `authProvidersVault.audit` logs each credential use (`libs/sdk/src/auth/vault/credential-audit.ts`). Tests: `apps/e2e/demo-e2e-local-auth/e2e/local-auth-credential-audit.e2e.spec.ts`.
- **I: token passthrough.** A token is accepted only for this server's audience (`transparentTokenAudiences`, `libs/sdk/src/auth/transparent-audience.ts`; `audienceMatchesResource` in gateway mode). In public mode a JWT issued for another resource is invalid, not foreign (`isOwnServerToken`). Tests: security suite, layers 2 and 3; `expected-audience.security.spec.ts`, `fetch-handler-token-binding.security.spec.ts`, `public-foreign-token.security.spec.ts`, `public-access.security.spec.ts`, `apps/e2e/demo-e2e-public/e2e/public-opt-ins.e2e.spec.ts`.
- **I: credentials at rest or sent to the wrong host.** Vault records, session credentials and upstream tokens are AES-256-GCM encrypted under HKDF-SHA256 keys, with key rotation (`CredentialKeyRing`, `libs/auth/src/vault/credential-key-ring.ts`; `VaultEncryption`, `libs/auth/src/session/vault-encryption.ts`). A provider's credential goes only to its declared `origins`; for a provider that declares none, `this.fetch()` sends it nowhere, and a Skilled OpenAPI action sends it to the service of the bundle (`connectedCredentialOf`, `plugins/plugin-skilled-openapi/src/executor/connected-credential.ts`). Tests: security suite, layer 10; `apps/e2e/demo-e2e-providers/e2e/auth-providers-vault.e2e.spec.ts`, `credential-redaction.e2e.spec.ts`, `apps/e2e/demo-e2e-secure-defaults/e2e/provider-origins.e2e.spec.ts`.
- **D: registration floods.** `dcr.rateLimit`, `maxDynamicClients` and `initialAccessToken` (`libs/auth/src/options/shared.schemas.ts`). Tests: `oauth-routes-throttle.security.spec.ts`.
- **E: wider scopes, bearer use of a bound token, refresh reuse.** Requested scopes are narrowed to `allowedScopes`; DPoP-bound tokens are refused as plain bearer tokens; refresh tokens rotate, a reused one revokes its family, and none outlasts its grant, 90 days after the sign-in (`rotateRefreshToken`, `libs/auth/src/session/storage-authorization.store.ts`; `continueGrant`, `libs/auth/src/session/authorization.store.ts`). Tests: security suite, layer 1; `apps/e2e/demo-e2e-agent-auth/e2e/dpop.e2e.spec.ts`, `apps/e2e/demo-e2e-local-auth/e2e/local-auth-incremental-bypass.e2e.spec.ts`.

## B3. Tool execution and hooks

Tools, resources, prompts, jobs, workflows, events, elicitation, approvals and UI widgets. What crosses: arguments and results, authorization decisions, hook changes.

- **I/E: an entry reached on a path its list hides.** `tools/call` repeats every check `tools/list` applies: surface, visibility, `enabled`, public access, app authorization and authorities (`checkEnabled`, `checkPublicAccess`, `checkToolAuthorization`, `checkEntryAuthorities` in `libs/sdk/src/tool/flows/call-tool.flow.ts`). Resources and prompts check authorities and `enabled` on read, subscribe and get, and fail closed when no authorities engine is set. Tests: security suite, layer 3; `public-access.security.spec.ts`, `apps/e2e/demo-e2e-authorities/e2e/`, `apps/e2e/demo-e2e-public/e2e/flow-access.e2e.spec.ts`.
- **T: a hook changes arguments after authorization.** Changed input is parsed again and authorities are checked again before the call (`call-tool.flow.ts`). Tests: security suite, layer 3; `apps/e2e/demo-e2e-hooks/e2e/hook-order.e2e.spec.ts`.
- **T: malformed input or output.** Input is parsed with the tool's schema; output is checked against `outputSchema`, and `validateStructuredContent` defaults to `'enforce'` (`libs/sdk/src/tool/tool-output-policy.ts`). Elicitation answers are checked against the requested schema (`checkedElicitAnswer`). Tests: `apps/e2e/demo-e2e-ui/e2e/output-sanitization.e2e.spec.ts`, `apps/e2e/demo-e2e-elicitation/e2e/elicitation.e2e.spec.ts`.
- **S: forged approval or answer for someone else.** Approval webhooks are HMAC-signed with a five-minute window, and challenges are single-use (`plugins/plugin-approval/src/external/webhook-signature.ts`, `services/challenge.service.ts`). An elicitation answer is accepted only from its owner. Tests: security suite, layer 3; `apps/e2e/demo-e2e-approval/e2e/approval-webhook.e2e.spec.ts`.
- **E: a tool marked for approval runs ungated.** A plugin that declares `enforcesMetadata: ['approval']` stops the server from starting when a tool with that metadata has no gate (`libs/sdk/src/plugin/enforced-metadata.check.ts`); grants are keyed by session, user and context. Tests: `apps/e2e/demo-e2e-approval/e2e/approval-gate.e2e.spec.ts`.
- **S/E: background work for the wrong caller.** Job runs keep their owner and give anonymous callers a one-time run token (`libs/sdk/src/job/job-run-access.ts`); `JobPermissionGuard` checks permissions; a job given as a script is refused, and callers register workflows only with `jobs.allowDynamicRegistration`; stored event subscribers are re-authorized before delivery (`libs/sdk/src/event/`). Tests: security suite, layer 8; `apps/e2e/demo-e2e-jobs/e2e/jobs-permissions.e2e.spec.ts`, `jobs-run-token.e2e.spec.ts`.
- **I/E: tool data run as script in a widget.** Data enters a widget through `safeJsonForScript` (`libs/uipack/src/shell/data-injector.ts`); plain strings and markdown are escaped; raw HTML needs `trustedHtml`. Tests: security suite, layer 9; `apps/e2e/demo-e2e-ui/e2e/output-sanitization.e2e.spec.ts`, `markdown-tools.e2e.spec.ts`.
- **R: approval decisions without a trail.** The approval plugin's audit log (`enableAudit`).
- **D: job and caller exhaustion.** `jobs.admission` limits concurrency, memory and wait time (`libs/sdk/src/job/job-admission.ts`); `publicAccess.rateLimit` and the guard's quotas limit callers. Tests: `apps/e2e/demo-e2e-guard/e2e/`.

## B4. CodeCall's Enclave sandbox

Scripts written by a model run against the server's tools (`plugins/plugin-codecall`).

- **E: calling a tool that search hides.** One policy decides search and execution (`checkToolPolicy`, `plugins/plugin-codecall/src/security/codecall-tool-policy.ts`); `system.`, `internal.` and `__` names are always blocked, and CodeCall cannot call itself (`assertNotSelfReference`). Every call from a script runs the normal `tools:call-tool` flow with the caller's identity, so B3's checks apply per call. Tests: security suite, layer 6; `apps/e2e/demo-e2e-codecall/e2e/codecall-access-control.e2e.spec.ts`.
- **T: a script that escapes its language.** Enclave runs at a fixed security level with AST validation and code transformation, and `findScriptPolicyIssues` refuses disabled builtins and globals, `console` unless allowed, and loops other than `for-of` when loops are off (`plugins/plugin-codecall/src/security/script-policy.ts`). Host functions pass a gate. Tests: security suite, layer 6; `codecall-console-refused.e2e.spec.ts`, `codecall-meta-tool-names.e2e.spec.ts`.
- **E: destructive calls without a person.** Review rules (`destructive`, `readThenSend`, `fanOut`) pause a run for approval; an approval covers the script, its arguments and the policy version, expires (`approvalMaxAgeSeconds`) and allows one call by default (`plugins/plugin-codecall/src/review/`). Tests: `codecall-review.e2e.spec.ts`, `codecall-pause-resume.e2e.spec.ts`.
- **D: runaway scripts.** Presets (`locked_down`, `secure` by default, `balanced`, `experimental`) set timeouts, tool-call and sanitize limits; loops are capped; per-caller `budgets` span runs (`plugins/plugin-codecall/src/providers/code-call.config.ts`). Tests: `codecall-tool-failures.e2e.spec.ts`, `apps/e2e/demo-e2e-cloudflare/e2e/`.
- **I: reading another session's results.** Kept values and run records are stored under HMAC-sealed keys (`sealedHandleOf`, `plugins/plugin-codecall/src/runs/stored-keys.ts`); stack traces and paths are sanitized. Tests: `codecall-keep-recall.e2e.spec.ts`, `codecall-run-record.e2e.spec.ts`.
- **R: what a script did.** Run records (`codecall-run-record.e2e.spec.ts`).

## B5. `this.fetch` egress

Outbound requests made from tools and providers through the context's `fetch`.

- **I/E: SSRF to internal addresses or cloud metadata.** By default the egress policy refuses loopback, private, CGNAT, link-local and metadata addresses and names, classifying addresses by value, so IPv4 inside IPv6 is caught (`EgressPolicy`, `libs/sdk/src/context/egress/egress-policy.ts`; `fetch.egress.allow`, `deny`, `allowPrivate`, `strict`). Tests: security suite, layer 10; `apps/e2e/demo-e2e-secure-defaults/e2e/fetch-egress.e2e.spec.ts`.
- **T: DNS rebinding and redirects.** On Node the connection goes to the addresses that were checked (`nodePinningAgent`); otherwise every redirect hop is checked and credentials are dropped when the origin changes (`fetchCheckingEachHop`, `libs/sdk/src/context/egress/egress-fetch.ts`). Tests: `apps/e2e/demo-e2e-secure-defaults/e2e/fetch-egress-strict.e2e.spec.ts`.
- **I: the caller's token sent upstream.** It goes only to `forwardCallerTokenTo` origins (empty by default), never together with provider credentials; requests that carry credentials do not follow redirects (`libs/sdk/src/context/frontmcp-context.ts`). Tests: security suite, layer 10.
- **Related outbound paths.** Skilled OpenAPI has its own host allowlist, address blocks and pinned fetch (`plugins/plugin-skilled-openapi/src/executor/ssrf-guard.ts`; tests: `apps/e2e/demo-e2e-skilled-openapi/e2e/execution.e2e.spec.ts`). Event webhooks need https, a public host and a verified callback (`libs/sdk/src/event/subscription/event-callback-verifier.ts`; tests: `apps/e2e/demo-e2e-events/e2e/events-delivery.e2e.spec.ts`).

## B6. Plugins and remote MCP servers

Plugins run in the server's process. Remote MCP servers are proxied as apps (`libs/sdk/src/remote-mcp`).

- **S: one tool shadowing another.** Two plugins that contribute one tool name stop startup (`assertPluginToolSources`, `libs/sdk/src/tool/plugin-tool-names.check.ts`); conflicting child tools are prefixed; remote tools can be namespaced. Tests: `apps/e2e/demo-e2e-remote/e2e/remote-entries.e2e.spec.ts`.
- **I: credentials leaking to the wrong remote.** Headers are kept per connection and requests with credentials do not follow redirects (`createRemoteRequestFetch`, `libs/sdk/src/remote-mcp/remote-request-headers.ts`); discovered OAuth endpoints are used only on the remote's origin; claims are forwarded only when listed in `forwardClaims`. Tests: security suite, layer 10; `libs/sdk/src/auth/__tests__/remote-forward-claims.security.spec.ts`, `apps/e2e/demo-e2e-remote-proxy/e2e/`.
- **E: a remote tool bypassing local checks.** Remote tools pass the same flow as local ones (B3): authorities, `enabled`, approvals and hooks apply before the call is proxied.
- **T/R/D:** a remote server's answers are data. Timeouts and the caller's quotas apply as for any tool.

## B7. Storage backends

Memory, Redis, Upstash, SQLite and filesystem stores (`libs/utils/src/storage`, `libs/storage-sqlite`), used by sessions, the vault, cache, Remember, approvals, CodeCall and jobs.

- **I: one caller's entry served to another.** Cache keys include the caller's identity by default (`keyByIdentity`, `plugins/plugin-cache/src/cache.keys.ts`). Remember encrypts per owner with HKDF keys (`plugins/plugin-remember/src/remember.crypto.ts`). Tests: security suite, layers 9 and 10; `apps/e2e/demo-e2e-cache/e2e/cache-identity-key.e2e.spec.ts`, `apps/e2e/demo-e2e-remember/e2e/remember-privacy.e2e.spec.ts`.
- **T/I: files on disk.** SQLite and filesystem stores create owner-only directories (0700) and files (0600); filesystem keys are encoded so they cannot leave their folder (`libs/storage-sqlite/src/open-database.ts`, `keyToPath` in `libs/utils/src/storage/adapters/filesystem.ts`). SQLite values can be encrypted (`libs/storage-sqlite/src/encryption.ts`). Tests: `apps/e2e/demo-e2e-local-runtime/e2e/sqlite-storage-provider.e2e.spec.ts`.
- **D: unbounded growth.** Remember has `quota` and `retention`; sessions and stores use TTLs. Tests: `apps/e2e/demo-e2e-remember/e2e/remember-erasure.e2e.spec.ts`.
- **S/R:** stores trust the process that holds their credentials; the server is the only client the framework expects.

## B8. The dev CLI and bridge

`frontmcp dev`, the stdio bridge, the Inspector, tunnels, the shared server, daemons and CLI builds (`libs/cli`, `libs/sdk/src/shared`).

- **S: a process squatting the shared server's port.** The client checks the server's identity before it sends the token, and the token is compared in constant time (`libs/sdk/src/shared/ensure-shared-server.ts`, `shared-server.identity.ts`). Tests: security suite, layer 7; `libs/sdk/src/shared/__tests__/shared-handshake.spec.ts`, `apps/e2e/demo-e2e-shared-server/e2e/`.
- **S: a forged OAuth callback in a CLI build.** PKCE S256 and a random `state` on a loopback listener (`libs/cli/src/commands/build/exec/cli-runtime/oauth-helper.ts`). Tests: `libs/cli/src/commands/build/exec/__tests__/oauth-helper.spec.ts`, `apps/e2e/demo-e2e-cli-exec/e2e/cli-login-native.e2e.spec.ts`.
- **T: files swapped through shared folders.** Socket and record directories must not be replaceable by another user; records are written 0600 with exclusive create, and links and foreign owners are refused (`libs/sdk/src/shared/shared-files.ts`, `libs/sdk/src/server/security/replaceable-directory.ts`, `libs/cli/src/commands/pm/paths.ts`). Temporary folders use `mkdtemp`. Tests: security suite, layer 7; `libs/sdk/src/shared/__tests__/shared-files.spec.ts`, `libs/cli/src/commands/pm/__tests__/paths.spec.ts`.
- **T/E: running another user's config.** A `frontmcp.config.*` found in a parent folder must be owned by you or root (`assertOwnConfigFile`, `libs/cli/src/config/frontmcp-config.loader.ts`); a build never cleans an `outDir` that leaves the project (`checkOutDirSafeToClean`). Tests: `libs/cli/src/config/__tests__/frontmcp-config.resolve.spec.ts`, `libs/cli/src/shared/__tests__/clean-out-dir.spec.ts`.
- **I: local secrets.** Servers bind to 127.0.0.1 unless `security.bindAddress` says otherwise (`libs/sdk/src/server/adapters/host-adapter.shared.ts`). CLI-build credentials are AES-256-GCM encrypted in 0600 files (`cli-runtime/credential-store.ts`). Tunnel errors never print the token. In production a session secret is required (`SessionSecretRequiredError`). Tests: `libs/cli/src/commands/build/exec/__tests__/credential-store.spec.ts`, `libs/cli/src/commands/dev/tunnel/__tests__/tunnel.spec.ts`.
- **E: tunnel traffic reaching a server not started for it.** `--tunnel` adds only the tunnel's host to the allowed hosts (`libs/cli/src/commands/dev/tunnel/tunnel.ts`). Tests: `apps/e2e/demo-e2e-dev-tunnel/e2e/dev-tunnel.e2e.spec.ts`.
- **D: port and socket conflicts.** Port probing is bounded and a live socket is never taken over. Tests: `apps/e2e/demo-e2e-cli-exec/e2e/cli-dev-port-conflict.e2e.spec.ts`.

## B9. Browser builds

The `browser` builds of the SDK and its plugins, WebMCP (`plugins/plugin-webmcp`), UI bridges (`libs/ui`, `libs/uipack`) and browser crypto (`libs/utils/src/crypto`).

- **S: a page script posing as a user.** A WebMCP caller is anonymous (`anon:webmcp`) unless the page supplies an `authContext`; the page is the trust root. Tests: `plugins/plugin-webmcp/src/__tests__/webmcp.plugin.spec.ts`.
- **T: messages from an untrusted frame.** The ext-apps adapter accepts messages only from its parent window and trusted origins (`_isOriginTrusted`, `libs/ui/src/bridge/adapters/ext-apps.adapter.ts`). Tests: `libs/ui/src/bridge/adapters/__tests__/ext-apps.adapter.spec.ts`.
- **I: keys at rest in the browser.** Key records are AES-GCM encrypted under a non-extractable WebCrypto key in IndexedDB (`libs/utils/src/crypto/key-persistence/`). Tests: `apps/e2e/demo-e2e-browser-bundle/e2e/browser/key-persistence-at-rest.pw.spec.ts`.
- **E: page scripts calling tools.** WebMCP calls run the normal tool flow on the `webmcp` surface, so authorities, hooks and quotas apply; `include`, `prefix` and `exposedTo` narrow what is offered (`plugins/plugin-webmcp/src/webmcp.options.ts`). Tests: `apps/e2e/demo-e2e-webmcp/e2e/browser/webmcp.pw.spec.ts`.
- **T: Node-only code in a page.** Browser builds resolve `browser` conditions and Node-only modules are replaced. Tests: `apps/e2e/demo-e2e-browser-bundle/e2e/browser/bundle.pw.spec.ts`, `scripts/browser-build-conditions.test.mjs`.

## B10. Supply chain and release

Dependencies, CI and the path from a merged change to a package on npm.

- **T: a malicious dependency.** `yarn install --immutable`; no Git-URL dependencies (`approvedGitRepositories: []` in `.yarnrc.yml`); patched transitive versions pinned in `resolutions`; the "Dependency Audit" job fails on new moderate, high or critical runtime advisories; Dependabot opens weekly updates (`.github/dependabot.yml`). CodeQL analyses the code and the workflows (`.github/workflows/codeql.yml`).
- **T: a change merged without review.** Rules on `main` and `release/**` require a pull request with an approving review and CodeQL code scanning (see [ssdf.md](ssdf.md), PS.1).
- **E: a workflow that does more than it should.** Workflows default to `contents: read`; none uses `pull_request_target` or `workflow_run`; the security tests' token reaches only pushes and pull requests from this repository, and their log carries only counts (`scripts/security-tests.mjs --summary`).
- **S/T: a tampered package.** npm publishing uses OIDC trusted publishing from the `release` environment, so each version has npm provenance. Each published tarball has a GitHub build provenance attestation and an SBOM attestation, and the attested tarball is the one published (`.github/workflows/publish-release.yml`). Release commits are created through the GitHub API so GitHub signs them, and the release tag names the signed commit (`scripts/signed-commit.mjs`). Actions in the release workflow are pinned by commit SHA. Tests: `scripts/signed-commit.test.mjs`.
- **R: what was released from where.** Each release has a tag, a GitHub release with one CycloneDX SBOM per package, and attestations that name the workflow run. SECURITY.md, "Verifying a Release", shows how to check them.

## Residual risks

What the framework leaves to the operator, or accepts by design. Each item names the setting that changes it.

**Transports and auth**

- The consent screen is off unless `consent.enabled` is set.
- Transparent mode, and remote MCP apps with `remoteAuth: { mode: 'forward' }`, pass the caller's token downstream by design. Use them only with services that are part of the same trust domain.
- Signing of stored transport sessions is opt-in (`security.enableSigning`).
- Error details are masked outside development: `NODE_ENV` is `development` or `test`, or `FRONTMCP_DEV=1`. Since 2.0 an unset `NODE_ENV` is production.
- On a routable bind address, Host enforcement needs an issuer or `FRONTMCP_ALLOWED_HOSTS`; without one the server warns. `dnsRebindingProtection.enabled: false` turns it off.
- `cors: { origin: true }` reflects any origin.
- There is no default throttle outside production, and `throttle.enabled: false` turns it off there.
- In-process callers (`create()`, `connect()`, direct clients) name their own user; the framework does not verify them.
- Dynamic client registration is unauthenticated unless `initialAccessToken` is set. It is on by default in development only.
- Without `JWT_SECRET` or `VAULT_SECRET`, a random per-process secret is used, so tokens and vault entries do not survive a restart or reach other instances. Production with a shared store requires them.

**Execution, egress and storage**

- Jobs and workflows without `permissions` are open to every caller who can reach them.
- Widget sanitization (`ui.contentSecurity`) is opt-in, and the default widget CSP allows inline scripts and public CDNs.
- A remote server's tools are validated by that server, not locally. An OpenAPI tool checks its arguments against its operation's schema; a keyword it can't check is left to the API, and a warning at startup names it.
- CodeCall's sandbox is not a process boundary: scripts run in the server's process. `review` and `budgets` are off unless set.
- Without `egress.strict`, edge, browser and proxied fetches resolve the name again at connect time. Code that calls the global `fetch` instead of `this.fetch` bypasses the egress policy.
- A remote MCP server's tool descriptions and annotations are passed to the model as they are. Treat a remote server as trusted for what it says about its tools, and namespace it.
- Plugins run with the server's full privileges.
- Redis and Upstash `keyPrefix` default to empty; deployments sharing a store must set one. SQLite encryption is opt-in and never covers keys. `type: 'auto'` falls back to memory with a warning. The cache is not encrypted at rest.

**Local machine and browser**

- `frontmcp dev` adds no authentication of its own; any local user can reach its loopback port. `--tunnel` publishes it on a public URL. Both are for development.
- Any script on a page's origin can use that origin's browser keys.
- WebMCP offers every tool without an `availableWhen.surface` restriction; narrow it with `include`, `prefix` or availability.

**Supply chain**

- Install scripts run during `yarn install` (`enableScripts: true`).
- Workflows other than the release workflow pin actions by major tag.
- GitHub does not document signing tag objects created through the API, so a release tag's own signature may be missing; its target commit is signed, and the attestations cover the packages.
- Rules on `main` and `release/**` can be bypassed by organization admins, and the settings listed in [ssdf.md](ssdf.md) under "Needs a repository setting" are not yet on.
