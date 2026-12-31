---
name: deploy-to-cloudflare-skills-only
description: Deploy an auto-updating FrontMCP server to Cloudflare Workers with @frontmcp/edge createEdgeMcp — managed skilled-OpenAPI bundle pulled from a SaaS endpoint, cached in KV, refreshed on a Cron Trigger or pushed to the Worker
---

# Deploy to Cloudflare Workers (Managed / Skills-Only Model)

> **Status.** `@frontmcp/edge` `createEdgeMcp` **boots under
> `wrangler dev` and deploys and serves on real Cloudflare**, managed mode
> included, with no bundler stubs: since 1.9.1 wrangler resolves the SDK's
> `browser` build, and `createEdgeMcp` sets `serve: false` itself. The managed
> e2e bundles its Worker with `wrangler deploy --dry-run` and runs it in workerd
> (Miniflare): the pull, the Cron refresh, pushes and `run_workflow` calls.
> Managed mode (this page) needs a SaaS bundle
> endpoint; `@frontmcp/plugin-skilled-openapi` is an optional peer of
> `@frontmcp/edge`: install it and pass `managed.loadPlugin`. A config that fails validation answers
> `500 CONFIG_INVALID` and the worker log names the invalid fields. For the
> simplest production path, the decorator build in
> [`deploy-to-cloudflare.md`](./deploy-to-cloudflare.md) needs none of this.
> The Durable Object, D1 and KV stores are implemented (see "Stores on KV, D1 and
> Durable Objects" in the `@frontmcp/edge` README). The GitHub Action /
> `POST /_frontmcp/resync` / Frontegg edge auth described below remain ROADMAP —
> not yet implemented. Pushing a
> bundle to `POST /__skilled_openapi/push` (`managed.enableWebhook`) is implemented.

The managed model hosts FrontMCP where the MCP surface is a small set of
meta-tools (`search_skill`, `load_skill`, `execute_action`, `run_workflow`) and
every capability is reached through a skill compiled from an OpenAPI spec.
`execute_action` runs one action of a loaded skill, `{ actionId, input }`, with
no script and no sandbox. `run_workflow` chains several: it runs a short
AgentScript program in the Worker isolate, where each `callTool(actionId,
input)` invokes a loaded skill's operation. The bundle is pulled from a SaaS
endpoint, cached in KV, and refreshed on a Cron Trigger; with
`managed.enableWebhook`, the SaaS can also push a new bundle to the Worker.

A failed call throws an error that names the API's status and error body
(compacted JSON or text, redacted, cut at 2 KB), such as `action
"refundInvoice" failed with status 422: {"error":"refund_too_large"}`;
`outbound.errorBodies: 'status-only'` names the status alone. `callTool(actionId,
input, { throwOnError: false })` returns `{ ok, status, data }` instead, `data`
being the error body on a failure and `status` 0 (with an `error`) when no
answer came. A workflow that fails is an `isError: true` result with the same
`structuredContent`. Up to 1.11.0 the error named the status alone, and the
result had no `isError`. A failed `execute_action` is an `isError: true` result
whose text is that same error and whose `structuredContent` is the `{ ok:
false, status, data?, error? }` outcome; on success its `structuredContent` is
the action's data.

The credential a request was sent with, and the value of each `name=value` part
of it, is `[REDACTED]` wherever its error repeats it. A script may make up to 25
calls, run for up to 8 seconds and return up to 8 MiB of JSON. An input is
checked against every limit of the operation's `inputSchema`; a warning names
each keyword that can't be checked when the bundle is applied (`[bundle-sync]
operation "<id>" is not checked against inputSchema /properties/<name>/not; the
rest of its schemas is checked`). A default of the schema is filled in and
checked like a value of the call, so write it in the type of its schema:
`default: 20`, not `default: '20'`.

A path parameter whose value contains `/` or `\` fails the call (`request build
failed: Path parameter 'id' of operation 'getProject' cannot contain '/' or
'\'`) and nothing is sent. For an API whose ids contain a slash
(`group/project`), `outbound.allowPathSlashes: true` sends it as `%2F`.

`managed.confirm` is the plugin's `confirm` option, checked by the plugin's
schema (an invalid value answers `500 CONFIG_INVALID`, and the log names the
field): `confirm: { methods: ['DELETE'], tags: ['destructive'], operations:
['refundInvoice'], whenUnsupported: 'refuse' }` names the actions that ask the
user before their request. The question is an MCP elicitation, so set
`elicitation: { enabled: true }` beside `managed`. A client on MCP 2026-07-28
that declares elicitation gets the question in the result of its call, and the
request goes out once the user confirms. Without that setting an action
`confirm` names is refused, `the user's confirmation is needed for voidInvoice,
and this server can't ask for it: elicitation is disabled; nothing was sent`
(`isError: true`), and `run_workflow` fails with the same error before its
script starts. A client that can't be asked is refused too. With
`whenUnsupported: 'allow'` the action then runs without asking. `load_skill`
marks such an action with `asksForConfirmation: true`, and the audit log's
`confirmation` field records what the confirmation came to. Up to 1.11.0
managed mode had no `confirm`, so every action ran without asking.

The meta-tools only show what the caller may use: a skill whose
`requiredAuthorities` the caller doesn't satisfy is left out of `search_skill`
(and its catalog) and is `SKILL_NOT_FOUND` for `load_skill`, and `load_skill`
leaves out actions the caller can never run. When the server configures
`authorities`, bundle rules are evaluated with the server's engine (its
`claimsMapping`, resolvers and custom evaluators). An operation that several
skills list runs when the caller satisfies the operation's rule and the rule of
any one of those skills, whatever the order of the skills in the bundle. A rule
that depends on the action's input is judged only at the call, so `load_skill`
can list an action that the call then refuses.

A bundle skill's `SKILL.md` is listed in `skills/list` at its name
(`skill://invoices/SKILL.md`), which follows the Agent Skills rules: lowercase
letters, digits and single hyphens. A bundle with a skill whose name breaks them
is not applied. `frontmcp/skills/search` reports each bundle skill's `bundleVersion`, as
`search_skill` does. A skill whose id is another
skill's name is refused, so an id names one skill: a bundle with one is not
applied and the previous bundle stays active. The previous bundle's skills do
not count, so a new skill can take the name of a skill the bundle drops or
renames (`registerSkillContent`'s `supersedes` option, which the bundle sync
fills in).

A bundle skill's `SKILL.md` ends with an `## Actions` section listing the
actions the caller may run, as `load_skill` does: each action's id, summary,
description, and input and output JSON Schemas, after a line on running one
with `execute_action` or chaining several with `run_workflow`. Up to 1.11.0 it had the instructions only, so a client
that read the resource had to call `load_skill` to learn the actions.

For the conceptual picture, see [Skills-Only Deployment](https://frontmcp.dev/reference/sdk/skill#connecting-for-skills-only).
For the production-ready decorator build, see [`deploy-to-cloudflare.md`](./deploy-to-cloudflare.md).

## When to Use This Skill

### Must Use

- Deploying a FrontMCP server using the v1.3 skills-only model on Cloudflare
- Changing skills and OpenAPI specs without a `wrangler deploy` for each change: a Cron Trigger pulls the new bundle, or the SaaS pushes it
- Letting an agent chain API calls in one AgentScript program (`run_workflow`, with `await callTool(actionId, input)`)

### Recommended

- Standing up the first hosted FrontMCP runtime
- Migrating from the flat-tools model to skills-only

### Skip When

- You want a long-running Node process — use `deploy-to-node`
- You need CodeCall's `node-vm` runtime — host on Node; in a Worker, CodeCall runs scripts in Enclave's interpreter (`vm.runtime: 'interpreter'`)
- You ship files such as `scripts/` with a skill — a bundle's skill has instructions and operations only

## Worker Entry File

```ts
// worker.ts — the real API is createEdgeMcp (not createWorker)
import { env } from 'cloudflare:workers';

import { createEdgeMcp, kvBundleCacheFromEnv } from '@frontmcp/edge';

export default createEdgeMcp({
  info: { name: 'my-worker', version: '1.0.0' },
  apps: [],
  http: { entryPath: '/mcp' },
  // Who may call the server: a deployed Worker without `auth` answers 500 AUTH_MODE_REQUIRED
  auth: { mode: 'transparent', provider: 'https://auth.example.com', expectedAudience: 'https://mcp.example.com/mcp' },
  tasks: { enabled: false },
  managed: {
    // @frontmcp/plugin-skilled-openapi is an optional peer of @frontmcp/edge: install it, and load it here
    loadPlugin: () => import('@frontmcp/plugin-skilled-openapi'),
    endpoint: 'https://cloud.example.com/v1/bundles/acme',
    // The pull JWT the SaaS issued for this server (iss = expectedIssuer, aud includes
    // expectedAudience, with exp), kept in a Worker secret:
    //   npx wrangler secret put FRONTMCP_PULL_TOKEN
    authToken: env.FRONTMCP_PULL_TOKEN,
    expectedAudience: 'acme-mcp',
    jwksUrl: 'https://cloud.example.com/.well-known/jwks.json',
    expectedIssuer: 'https://cloud.example.com',
    // The public key the SaaS signs bundles with, under the key id its bundles name. The
    // jwksUrl keys verify only the pull token: without trustedKeys every bundle is refused
    // with `unknown signing keyId` (requireSignature defaults to true).
    trustedKeys: [{ keyId: 'acme-2026-11', alg: 'EdDSA', publicKeyPem: env.BUNDLE_SIGNING_KEY }],
    // KV cache of the last bundle applied, resolved from the per-request `env`.
    cache: kvBundleCacheFromEnv('BUNDLE_CACHE'),
  },
});
```

`createEdgeMcp` returns `{ fetch, scheduled }` and the Durable Object classes
you export: `fetch` serves MCP; `scheduled`
is the **Cron Trigger** entrypoint that pulls a fresh bundle and hot-swaps it.
The Cron run ends once that bundle is applied and kept in the KV cache, also
when it is the first event an isolate gets (it starts the bundle sync, whose
first pull is the run's pull). The cache only ever holds a bundle the Worker
applied: one that fails its signature or schema check is not applied and not
kept, so a cold start that can't pull serves the last bundle applied.
Bundles only move forward: a pulled or pushed bundle older than the one the
isolate serves is not applied and not kept (logged as `[bundle-sync] bundle
<id>@<version> not applied: older than the served bundle ...`), so a validly
signed old bundle can't roll the Worker back. Two semver versions compare by
semver; the same version (re-signed), or versions that aren't both semver,
compare by `generatedAt`. To roll back, publish the earlier content under a
newer version, or set `managed.allowRollback: true`. An isolate that starts
has no bundle served yet, so the KV cache stands in for it: the isolate serves
the cached bundle when its pull fails, when the pulled bundle is refused, or
when it is older than the cached one (`... not applied: older than the cached
bundle <id>@<version> ...`; with `allowRollback` it serves the pulled one), so
a stale CDN or a rolled-back origin can't take a new isolate back. Serving the
cached bundle never writes it back to KV. Up to 1.11.0 a new isolate served
whatever it pulled, served nothing when that bundle was refused, and rewrote
the KV entry on an offline start.
A Cron run whose sync leaves an older bundle serving **fails**: `scheduled`
throws, so Cloudflare logs the run as an exception and counts it as a failed
invocation. That is a pulled bundle that is not applied (`[frontmcp/edge] Cron
refresh: bundle <id>@<version> was not applied: <reason>`, or `... was not
applied, so the cached bundle serves: <reason>` when the run started the
isolate), or a pull that fails (`... the bundle pull failed: <reason>`), also
when the run started the isolate and it serves the KV cache (`... failed, so
the cached bundle serves: <reason>`). Up to 1.11.0 such a run reported success. With
`health: { readyz: { enabled: true } }` (off on a Worker by default), `/readyz`
stays ready while the last good bundle serves, and its `skilled-openapi` check
is `degraded` with `details: { state: 'stale', bundleId, bundleVersion,
lastSync: { status: 'refused' | 'failed', reason, at, ... } }`. Each isolate
answers for its own bundle.
A `run_workflow` already running when the new bundle is applied finishes on the operations of the bundle it started on.
Managed mode runs on `@frontmcp/plugin-skilled-openapi`, an optional peer of `@frontmcp/edge` that you install and `managed.loadPlugin` loads. When the boot pull fails and the KV cache is empty, the error says no bundle is available in the injected bundle cache (no file path), and `search_skill`, `load_skill` and `run_workflow` answer `No skill bundle is loaded: <that reason>` (code `SKILL_BUNDLE_NOT_LOADED`, `_meta.retryable: true`) until a Cron refresh loads a bundle. The SDK's skill surfaces answer the same, as a JSON-RPC error with `data: { code: 'SKILL_BUNDLE_NOT_LOADED', retryable: true }`: `skills/list` and `frontmcp/skills/search`, and `frontmcp/skills/load` or a `SKILL.md` read of a skill not found. `initialize` says the skills have not loaded yet. A stateless request, which skips `initialize`, starts the pull and gets the same answer. Up to 1.11.0 they answered as if the server had no skills.
Its `outbound.egressProxy` option needs Node.js (undici's `ProxyAgent`); on a
Worker a configured proxy makes every operation call fail with
`egress proxy unavailable`, so leave it unset there.

The pull sends `authToken` as a bearer token and never follows a redirect, so
`endpoint` must serve the bundle directly; a 3xx (or a status-0
`opaqueredirect`) fails the pull.

Before every pull, `authToken` itself is verified: it must be a JWT signed by a
key served at `jwksUrl` (fetched without the token, redirects refused), with
`iss` equal to `expectedIssuer`, an `aud` that includes `expectedAudience` (and
a `resource` claim that does too, when it has one), and not expired. A token
that fails is refused with `[saas-source] pull token rejected: …`: nothing is
pulled, and the KV cache is **not** used in its place. An unreachable JWKS, or
one with no usable signing key (no RSA, EC or OKP public key for signatures),
counts as an ordinary pull failure, so the cache fallback still applies.

The log and `/readyz` name the check that failed, as `tokenFailure`: `expired`,
`not_yet_valid`, `wrong_issuer`, `wrong_audience`, `unknown_key` (a `kid` the
JWKS doesn't publish), `bad_signature`, `unsupported_algorithm`,
`missing_claim`, `malformed`, `body_mismatch` (a push token issued for another
body), or `jwks_unavailable` (not checked: the JWKS couldn't be read). A pull logs `[saas-source] saas:<endpoint>: pull token check
failed (expired)` at warn level, never the token; the check has it in
`details.lastSync.tokenFailure`, and a failed Cron run's error says
`the bundle pull failed (token check: expired): …`. The tools'
`SKILL_BUNDLE_NOT_LOADED` reason doesn't name it.

On a Worker, the outbound check of each operation call resolves the API's host
with workerd's `node:dns`, which asks DNS over HTTPS (`cloudflare-dns.com`): the
host must resolve publicly, and a name that resolves to a private address is
refused as on Node.

## Pushed Bundles

With `enableWebhook: true` in `managed`, the Worker also takes bundles at
`POST /__skilled_openapi/push`, through the hookable
`skilled-openapi:bundle-push` flow (IP filter and rate limit first, as every
HTTP flow). The request:

- `Authorization: Bearer <JWT>`: checked as `authToken` is (a key at
  `jwksUrl`, `iss`, `aud`, `resource`, `exp`), and it must also carry a `jti`
  of 8 or more characters that no push used and an `iat` within five minutes,
  so the pull token, issued long before, can't push;
- a `body_sha256` claim in that token: the base64url SHA-256, without
  padding, of the exact bytes of the request body (not the bundle's
  `integrity.digest`), so a captured token can't carry another bundle;
- the body: the bundle as JSON, checked as a pulled bundle is (schema, then
  signature against `trustedKeys` unless `requireSignature: false`).

The Worker hashes the bytes it received, not a re-serialization of the JSON:
any other body, even the same bundle with other whitespace, answers `401`, and
the log says `[saas-source] push refused (body_mismatch): …`. The refused
token's `jti` stays unused, so the push it was issued for still applies. A
token without `body_sha256` is accepted, with one warning per isolate, so a
SaaS that doesn't set it yet keeps working; `managed.requirePushBodyDigest:
true` refuses it (logged as `missing_claim`). On Node, the `saas` source takes
the same `requirePushBodyDigest` option. A sender computes the claim with
`pushBodyDigest(body)` from `@frontmcp/skill-bundles`, over the string it
sends:

```ts
import { PUSH_BODY_DIGEST_CLAIM, pushBodyDigest } from '@frontmcp/skill-bundles';

const body = JSON.stringify(signedBundle);
const claims = { jti: randomUUID(), [PUSH_BODY_DIGEST_CLAIM]: pushBodyDigest(body) };
// sign `claims` as a push token (iss, aud, iat, a short exp), then POST `body` with it
```

| Answer | When                                                                                       |
| ------ | ------------------------------------------------------------------------------------------ |
| `200`  | `{ applied: true, bundleId, bundleVersion }`: applied, and kept in the KV cache            |
| `400`  | `invalid_bundle`: the body is not a bundle                                                 |
| `401`  | `invalid_token`, with `WWW-Authenticate: Bearer error="invalid_token"`                     |
| `409`  | `push_replayed`: a push already used this token's `jti`                                    |
| `409`  | `bundle_outdated`: older than the bundle being served, which stays                         |
| `422`  | `bundle_not_applied`: the signature or the bundle's checks failed; the served bundle stays |
| `503`  | `temporarily_unavailable`: the JWKS could not be read, or the `jti` could not be recorded  |

A refused push token answers the same `401` whatever check refused it; only
the log names it: `[saas-source] push refused (wrong_issuer): …`, or
`bundle push not checked (jwks_unavailable): …` for the `503`. A pushed bundle
is applied after the first pull and after bundles already queued, so a push and
a Cron refresh never apply at once.

The replay guard keeps the `jti`s in a Durable Object that every isolate and
replica of the Worker reaches, so a push replayed to another isolate is refused
with `409 push_replayed` too. KV can't guard replays: it is eventually
consistent, so two isolates could both read a `jti` as unused. Export the class
and bind it (default binding `FRONTMCP_PUSH_REPLAY`; `managed.pushReplay:
{ binding }` changes it):

```ts
const mcp = createEdgeMcp({ /* ..., */ managed: { /* ..., */ enableWebhook: true } });
export default mcp;
export const FrontMcpPushReplay = mcp.PushReplayDurableObject;
```

Each `jti` is kept, in one object per `expectedAudience`, until its token's
`iat` is five minutes old. Without the binding, every push answers `503
temporarily_unavailable` and the log names the missing binding; pulls and Cron
runs are not affected. Up to 1.11.0 the `jti`s were kept in each isolate's
memory. On Deno or Bun, `managed.pushReplay` can be a function of `env` that
returns a store `{ claim(key, ttlMs) }` (`true` when it recorded `key`, `false`
when it is already recorded, throws when it can't tell).

On Node, the plugin keeps the `jti`s in the process's memory by default; with
several replicas, set the `saas` source's `pushReplayStorage` to a shared store
(`{ type: 'redis', redis: { url } }`, or `upstash`, `sqlite`).

This path is bundled by **wrangler** (not `frontmcp build`), so you maintain
`wrangler.toml` yourself — it needs a `[[kv_namespaces]] binding = "BUNDLE_CACHE"`
and a `[triggers] crons = [...]` (the `managed.pollIntervalMs` option is
ignored on edge — Workers have no background timers; the Cron drives refresh),
and with `enableWebhook` the push replay Durable Object and its migration:

```toml
name = "my-worker"
main = "worker.ts"
compatibility_date = "2024-11-11"
compatibility_flags = ["nodejs_compat"]

[[kv_namespaces]]
binding = "BUNDLE_CACHE"
id = "<your-kv-namespace-id>"

# with managed.enableWebhook
[[durable_objects.bindings]]
name = "FRONTMCP_PUSH_REPLAY"
class_name = "FrontMcpPushReplay"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["FrontMcpPushReplay"]

[triggers]
crons = ["*/5 * * * *"]
```

## Storage Layout

| Binding                                                       | Kind                                           | Purpose                                                                                                           |
| ------------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `BUNDLE_CACHE`, or the name you give `kvBundleCacheFromEnv()` | KV                                             | The last bundle applied, which a new isolate serves when its pull fails                                           |
| `FRONTMCP_PUSH_REPLAY`                                        | Durable Object (`mcp.PushReplayDurableObject`) | The `jti`s of pushed bundles, with `managed.enableWebhook`                                                        |
| `FRONTMCP_SESSIONS`                                           | Durable Object (`mcp.SessionDurableObject`)    | One object per MCP session, with `sessions: {}`                                                                   |
| `FRONTMCP_SKILL_INDEX`                                        | KV                                             | The skills' search index, with `skillIndex: {}`                                                                   |
| `FRONTMCP_STORE`, `FRONTMCP_DB`, `FRONTMCP_KV`                | Durable Object, D1, KV                         | FrontMCP's own stores: see [Cloudflare stores](./deploy-to-cloudflare.md#cloudflare-stores-kv-d1-durable-objects) |

## Hot-Reload Cycle (roadmap, not yet implemented)

> The packaged GitHub Action and `POST /_frontmcp/resync` are ROADMAP. Today a Cron
> Trigger pulls the bundle and, with `managed.enableWebhook`, the SaaS pushes it to
> `POST /__skilled_openapi/push` (see [Pushed Bundles](#pushed-bundles)).

```text
GitHub push → frontmcp/deploy-action@v1
   1. Parse + cross-validate frontmcp.deploy.yaml
   2. Apply environments.<env> overlay
   3. Walk skills/; run the markdown op-reference harvester
   4. Run the OpenAPI → MCP classifier
   5. Inline & content-address artifacts
   6. Sign envelope (Ed25519 by default)
   7. POST → worker/_frontmcp/resync
            ↓
Worker:
   - Verify signature against signing.trustRoots[].publicKeySecret
   - Replay-guard via REPLAY_NONCE KV
   - Diff: structural change (DO classes, bindings) → require redeploy
   - Otherwise: atomic swap of skill + classification registries
   - Emit one notifications/{skills,tools,resources,prompts}/list_changed per list that changed
   - Persist envelope into BUNDLE_CACHE KV
```

Day-to-day skill / OpenAPI edits are pure hot-reload. `wrangler deploy` is only needed for structural changes.

## Isolation Strategy

`run_workflow` runs agent-authored AgentScript inside the Worker isolate. It needs `@enclave-vm/ast` and `@enclave-vm/core`, optional peers of the plugin. Two layers:

1. **A check before the run** with `@enclave-vm/ast` (pure JS, Worker-safe). It refuses `eval`, `Function`, `process`, `require`, dynamic `import`, raw `fetch` and every other global but `callTool`, `Math` and `JSON`.
2. **An interpreter** from `@enclave-vm/core/worker`, which executes the program step by step, without `node:vm` and without code made from text, both of which a Worker lacks. It ends a script after 2,000,000 steps, 25 calls or 8 seconds, and `callTool` is the script's only way out.

With `CodeCallPlugin`, `codecall.execute` runs in a Worker with `vm.runtime: 'interpreter'`. The default, `'node-vm'`, needs `node:vm` and doesn't run there (see `official-plugins`).

## Auth at the Edge 🚧 Roadmap — not yet implemented

> The Frontegg **edge** JWT verification below is a ROADMAP shape, not a shipped
> feature. Don't wire it expecting edge-native verification today; use the
> standard auth providers via the decorator build until this lands.

```yaml
auth:
  provider: frontegg
  frontegg:
    tenantResolver: subdomain
    audience: acme-mcp
    issuerSecret: FRONTEGG_ISSUER_URL
```

Frontegg JWT verification runs at the Worker edge — no upstream hop. Other providers (`oauth`, `apiKey`, `none`) share the same shape.

## Secrets

Names-only in the manifest:

```yaml
secrets:
  - { name: TRUSTED_PUBKEY_PROD, required: true, description: 'Signing trust root (PEM)' }
  - { name: FRONTEGG_ISSUER_URL, required: true }
  - { name: ACME_API_TOKEN, required: true }
```

Bind values out-of-band:

```bash
wrangler secret put TRUSTED_PUBKEY_PROD
wrangler secret put FRONTEGG_ISSUER_URL
wrangler secret put ACME_API_TOKEN
```

The cross-validator REJECTS any manifest that references a secret name not declared in `secrets[]`.

## Sample `.github/workflows/deploy.yml` 🚧 Roadmap — not yet implemented

> The packaged GitHub Action and the signed-resync webhook are ROADMAP. The
> workflow below is an illustrative target, not a copy-paste-ready pipeline —
> deploy manually with `wrangler deploy` until the Action ships.

```yaml
name: Deploy
on:
  push: { branches: [main] }
jobs:
  deploy:
    runs-on: ubuntu-latest
    permissions: { contents: read }
    steps:
      - uses: actions/checkout@v6
      - uses: frontmcp/deploy-action@v1
        with:
          environment: production
          signingKey: ${{ secrets.FRONTMCP_SIGNING_KEY }}
          secrets: |
            TRUSTED_PUBKEY_PROD
            FRONTEGG_ISSUER_URL
            ACME_API_TOKEN
        env:
          TRUSTED_PUBKEY_PROD: ${{ secrets.TRUSTED_PUBKEY_PROD }}
          FRONTEGG_ISSUER_URL: ${{ secrets.FRONTEGG_ISSUER_URL }}
          ACME_API_TOKEN: ${{ secrets.ACME_API_TOKEN }}
```

Action outputs:

- `deployment-url` — the Worker URL
- `bundle-sha256` — content-addressed envelope digest (pin in release notes)

## Common Mistakes

- **Embedding secrets in `wrangler.toml` or the deploy YAML.** The cross-validator + schema both reject inline secret values. Always `wrangler secret put`.
- **Using `wrangler deploy` for every push.** A new bundle reaches the Worker through its Cron Trigger or a push to `POST /__skilled_openapi/push`. Only a change of the Worker itself needs a deploy.
- **Forgetting to declare `signing.replay.nonceKv`.** The cross-validator of the manifest requires the value to match a binding in `bindings.kvNamespaces[]`. The Worker itself keeps the `jti`s of pushes in the `FRONTMCP_PUSH_REPLAY` Durable Object.
- **Mixing `acme-api` as both a spec id AND an AgentScript namespace.** Dashes aren't valid JS identifiers — add `bindingName: acmeApi` on the spec entry, or rename the spec.
- **Assuming `notifications/resources/updated` carries no URI.** It does — `notifications/resources/list_changed` is the one with empty params.
- **Wrapping `callTool` in `try`/`catch`.** AgentScript has none (`Unsupported statement: TryStatement`). Pass `{ throwOnError: false }` and branch on `ok` and `status`.
- **Using `fetch`, `console` or another global in a `run_workflow` script.** A script has `callTool`, `Math` and `JSON` only, and one that names anything else is refused before it runs: ``AgentScript rejected: `fetch` isn't available in run_workflow. A script reaches the API only through `callTool(actionId, input)`, and can use `Math` and `JSON`.`` Reach the API through `callTool`. Up to 1.11.1 the script ran and failed with the sandbox's internal name, `'__safe_fetch' is not defined`.
- **Expecting the API's error body with `outbound.errorBodies: 'status-only'`.** With it, the thrown error names the status alone, and a `{ throwOnError: false }` result has no `data`.

## See Also

- `references/deploy-manifest-yaml.md` — full `frontmcp.deploy.yaml` schema reference
- `references/deploy-to-cloudflare.md` — the decorator build, `frontmcp build --target cloudflare`
- `wrangler-config`, an example of `production-cloudflare` in `frontmcp-production-readiness` — wrangler.toml checklist
- Docs: https://frontmcp.dev/reference/deployment/cloudflare-workers
- Docs: https://frontmcp.dev/reference/sdk/skill#connecting-for-skills-only
