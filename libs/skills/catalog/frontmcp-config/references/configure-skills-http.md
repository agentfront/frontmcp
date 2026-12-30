---
name: configure-skills-http
description: Full reference for skillsConfig — HTTP catalog endpoints, auth, caching, instructions injection, the read_skill tool, SKILL.md resource annotations, and tamper-evident audit log.
tags: [config, skills, skills-http, llm-txt, instructions, audit, injection, annotations]
---

# Configure `skillsConfig`

`skillsConfig` is the single configuration object on `@FrontMcp({ ... })` that controls everything about the Skills HTTP surface (`/skills`, `/llm.txt`, `/llm_full.txt`), the MCP `skill://` resource catalog (SEP-2640 — singular scheme), the auto-injected `instructions` field on the MCP `initialize` response, and the tamper-evident skill audit log.

## Top-Level Shape

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MainApp],

  // Server-level instructions, exposed as `instructions` on initialize.
  // Combined with the skills line or catalog summary per skillsConfig.injectInstructions.
  instructions: 'You are a helpful assistant for booking flights.',

  skillsConfig: {
    enabled: true, // turn on /skills, /llm.txt, skill:// resources
    mcpResources: true, // expose skills as MCP resources (skill://<skillPath>/SKILL.md) and the skills/list request
    tool: false, // true: also serve the skills through a `read_skill` tool, see below
    resourceAnnotations: 'no-priority', // 'no-priority' (default) | 'full' | 'off'
    llmTxt: true, // serve /llm.txt
    llmFullTxt: false, // serve /llm_full.txt (full SKILL.md bodies)
    auth: 'api-key', // 'inherit' (default) | 'public' | 'api-key' | 'bearer'
    apiKeys: ['sk-xxx', 'sk-yyy'],
    jwt: { issuer: 'https://auth.example.com', audience: 'skills-api' },
    cache: {
      enabled: true,
      redis: { provider: 'redis', host: 'localhost', port: 6379 },
      ttlMs: 60_000,
    },
    injectInstructions: 'compact', // 'compact' (default) | 'off' | 'append' | 'prepend' | 'replace'
    failOnInvalidSkills: true, // false: a 'strict' skill with a missing tool is logged, not fatal
    externalProvider: new RestSkillProvider({ mode: 'read-only' }), // external skill storage, see below
    decision: { decider: decisionsApiDecider({ apiKey: process.env.OPENAI_API_KEY! }) }, // rank search with a decision model, see below
    embeddings: { modelName: 'Xenova/all-MiniLM-L6-v2' }, // rank search by embeddings, see below
    audit: {
      enabled: true,
      signer: customSigner, // SkillAuditSigner — see audit section below
      store: customStore, // SkillAuditStore — see audit section below
      metrics: createSkillAuditMetrics({ createCounter }), // counts failed and dropped writes
      subjectMode: 'hash', // 'plain' | 'hash' | 'omit'
      subjectHashSecret: process.env.AUDIT_SUBJECT_HASH_SECRET, // optional HMAC key for 'hash', >= 32 bytes
      headAnchorIntervalMs: 300_000,
    },
  },
})
class MyServer {}
```

## Server-Level `instructions`

The new top-level `instructions?: string` field on `@FrontMcp` is forwarded verbatim into the MCP `initialize` response. MCP clients use it as the global system prompt for the connected server.

| Field          | Type     | Default | Description                                                             |
| -------------- | -------- | ------- | ----------------------------------------------------------------------- |
| `instructions` | `string` | `''`    | High-level prompt the server gives to the LLM client at connection time |

`skillsConfig.injectInstructions` controls what FrontMCP adds about the server's skills to those instructions on every `initialize` request: one short line by default, or a generated **skill catalog summary**.

## Skill Catalog Injection Policy

| Mode      | Behavior                                                                                                                                                                                        |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compact` | Server `instructions`, then channel hints, then one line with the number of skills and where to read them, joined by `\n\n---\n\n`. No line when the caller sees no skill. **(Default.)**       |
| `off`     | No skills line or catalog. Server `instructions`, channel hints and the `sep2640InInstructions` hints are still surfaced.                                                                       |
| `append`  | Server `instructions`, then channel hints, then the catalog summary (every skill's name and description). The default up to 1.10.15.                                                            |
| `prepend` | Catalog summary first, then channel hints, then server `instructions`.                                                                                                                          |
| `replace` | Surface ONLY the server `instructions`; the catalog AND channel hints are dropped. When `instructions` is empty/undefined this falls back to `'append'` so a misconfig doesn't drop everything. |

The `compact` line reads:

```text
This server has 3 skills: the `skills/list` request gives each skill's `SKILL.md` URI.
```

With `mcpResources: false` it points at the `skills/*` methods instead:

```text
This server has 3 skills: find one with the `skills/search` request and load it with `skills/load`.
```

With a read-only `externalProvider` the line names no number (`This server has skills: …`): the provider's skills are listed by `skills/list` and found by `skills/search`, not held by the registry, so they can't be counted. The line is sent even when the server declares no skill itself.

On a server with the Skilled OpenAPI plugin, the line and the catalog summary point to the plugin's tools, which every client can call:

```text
This server has 3 skills: load one by name with `load_skill`, or find one with `search_skill`; then run an action with `execute_action`, or chain several with `run_workflow`.
```

The summary is headed ``Available skills (load one by name with `load_skill`; `search_skill` finds others):``. `initialize` waits for the plugin's bundle to load first, so a client's first connection counts its skills (up to 1.11.0, a client that initialized before the bundle loaded got no line, and the line pointed to `skill://index.json`). While no bundle is loaded (its first pull failed, or hasn't finished), the line says so instead:

```text
This server's skills have not loaded yet (<reason>). Ask for them again shortly; the server sends notifications/resources/list_changed once they load.
```

and the skill methods and resources answer the retryable `SKILL_BUNDLE_NOT_LOADED` error, as the plugin's tools do (below). Up to 1.11.0 they all answered as if the server had no skills, and a client kept that answer.

A plugin that registers skills at runtime does the same by providing a `SkillCatalogSource` under `SkillCatalogSourceToken` (both from `@frontmcp/sdk`): `ready()` resolves once its skills are registered, and is awaited before the instructions are composed (a rejection is logged, and the instructions are composed anyway). Its optional `pointers` (`header`, `truncationHint`, `compact`) replace the default wording. Its optional `actions` (`hint`, and `visibleTo(skill, authInfo)`, which returns the actions of `skill` the caller may run) add an `## Actions` section to each of its skills' `SKILL.md`: the hint, then each action's id, summary, description, and input and output JSON Schemas. Without `actions`, `SKILL.md` lists no actions, since only the plugin can judge which ones a caller may run.

Its optional `notLoadedReason()` says why its skills aren't loaded once `ready()` has settled, and returns undefined once they are. While it gives a reason:

- the instructions say the skills have not loaded yet, in place of the count or summary (not under `'off'`, or `'replace'` with server instructions);
- `skills/list` and `skills/search` answer `SkillBundleNotLoadedError` (exported from `@frontmcp/sdk`): JSON-RPC `-32603`, message `No skill bundle is loaded: <reason>`, `data: { code: 'SKILL_BUNDLE_NOT_LOADED', retryable: true }`. A partial list would be kept as the whole one, so they refuse even when the server has skills of its own;
- `skills/load` and a `skill://<skillPath>/SKILL.md` or file read answer it only for a skill not found; the server's own skills still load;
- a tool that throws it answers `_meta: { code: 'SKILL_BUNDLE_NOT_LOADED', retryable: true }`.

Each surface waits for `ready()` first, so a client that skips `initialize` (a stateless 2026-07-28 request, or a Worker's first request) also gets the plugin's skills, or the error. When the skills are registered, connected clients get `notifications/resources/list_changed`. A server without a source answers as before.

**Default change (1.10.16):** up to 1.10.15 the default was `'append'`, which lists every skill's name and description (up to 16 KB). Some clients copy the server's instructions into every tool's description, so a large catalog was repeated once per tool. Set `injectInstructions: 'append'` to get the full catalog back.

The composed instructions count against `@FrontMcp({ instructionsBudget })`, 1024 characters by default: over it, the server logs a warning at startup and `frontmcp build` reports it in its manifest lint (see `frontmcp-deployment` → `build-manifest`).

The catalog summary is built by `composeInitializeInstructions(...)` and `buildSkillsCatalogSummary(...)` (exported from `@frontmcp/sdk`). It is bounded at **16 KB** with a truncation footer. Its header and footer point clients at the `skills/list` request (SEP-2640), which gives each skill's `skill://<skillPath>/SKILL.md` URI, unless a plugin's `SkillCatalogSource` gives its own `pointers` (above). `buildSkillsCatalogSummary(registry, { pointers })` takes them too. With `mcpResources: false` no `skill://` resource is served, so they point at the `skills/load` and `skills/search` methods instead, and `sep2640InInstructions` is ignored.

> **Dynamic skills:** because the composer recomputes the summary on every `initialize` request, skills registered after server boot **are** picked up automatically. A skill registered with a `bundleVersion` (`registerSkillContent({ ..., bundleVersion })`, a Skilled OpenAPI bundle skill) carries it in `skills/list` and `skills/search` results; other skills' results have no such field (up to 1.11.0 neither method sent it). Their `skill://<skillPath>/SKILL.md` resources follow too: a skill registered or removed after boot (`this.scope.skills.registerSkillContent()` / `unregisterSkill()`, a skill-bundle plugin) is added to or dropped from `resources/list`, and clients get `notifications/resources/list_changed`. Up to 1.9.4 `resources/list` named only the skills present at startup.

> **Per caller:** the compact line or the summary (and the SEP-2640 `skill://` hints under `sep2640InInstructions`) is composed for the client that initializes, like `skills/list`: it only counts or names skills whose `authorities` that caller satisfies and that the hookable `skills:filter` flow keeps, so a flag-disabled skill's name and description are left out. With nothing gating a skill the instructions are unchanged. Transports use `composeCallerInstructions(scope, { ctx })`, exported from `@frontmcp/sdk` for custom transports.

## Serving Skills Through a Tool (`tool`)

`@Skill` adds no tool: a client finds the skills with `skills/list` and reads them as `skill://` resources. An app that only gives its model tools never shows them. `tool: true` (off by default, 2.0.x) adds one read-only tool for such apps:

```typescript
skillsConfig: {
  tool: true,
}
```

| `read_skill` input | Description                                                                                                                                           |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`             | The skill, as the tool's description names it: its name, or its path when it has a nested `skillPath` (`acme/billing/refunds`)                        |
| `file`             | Optional. Another file of the skill, as its text links to it (`references/oven.md`). By default `SKILL.md`, whose frontmatter comes with the markdown |

- **The description names the skills.** `tools/list` gives each caller a description with the name and description of every skill that caller may see, up to 16,000 characters. `authorities`, `availableWhen`, `visibility: 'http'`, `hideFromDiscovery` and the `skills:filter` flow keep a skill out of it, as out of `skills/list`. A caller who may see no skill is not listed the tool. A skill added or removed at runtime sends `notifications/tools/list_changed`.
- **It answers what `resources/read` answers** for the same `skill://` file and caller, with the same checks and hooks: text as text, a picture as an image, and one line with the type and size for any other binary file. It works with `mcpResources: false` too.
- **Refusals name what the caller can read.** A skill that doesn't exist and one the caller may not read get the same error (`_meta.code: 'SKILL_NOT_FOUND'`) with the names of the caller's skills. A file the skill doesn't have gets `SKILL_FILE_NOT_FOUND` with the skill's files.
- **The instructions send the model to the tool:** ``This server has 3 skills: before a task, read the one that fits it with the `read_skill` tool.``
- **Its name is reserved while the option is on.** A tool of yours named `read_skill`, or with that alias, stops the start with an `EntryValidationError`. Rename it, or leave the option off.
- Anonymous callers need `read_skill` in `publicAccess.tools` when that is a list. A strict skill session allows it only when the active skill lists it. `?mode=skills_only` gives no tools, this one included. `@frontmcp/plugin-cache` never caches its answers.
- With **CodeCall** in `codecall_only`, `read_skill` is hidden from `tools/list` as any other tool: `codecall.search` finds it, and `codecall.invoke` and scripts run it. A direct call by name is answered too.
- With **Skilled OpenAPI**, the plugin's `search_skill` and `load_skill` stay the way in: the instructions and the description of `read_skill` point to them and don't list the skills a second time. You rarely need the option there. It adds the files of a skill (`references/`), which `load_skill` doesn't read.

## SKILL.md Resource Annotations

Each `skill://<skillPath>/SKILL.md` resource in `resources/list` carries the annotations `skillsConfig.resourceAnnotations` selects:

| Mode          | Annotations                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------- |
| `no-priority` | `audience: ['assistant']`, plus `lastModified` for a file-backed skill. **(Default.)**       |
| `full`        | `audience: ['assistant']`, `priority: 0.8` (the SEP-2640 recommendation) and `lastModified`. |
| `off`         | No `annotations` field.                                                                      |

**Default change (1.10.16):** up to 1.10.15 every `SKILL.md` resource carried `priority: 0.8`, and nothing turned it off. Some clients (for example a Rust MCP client whose JSON parser keeps arbitrary-precision numbers) fail the whole `resources/list` when an annotation is a number, so the default sends no numeric annotation. Set `resourceAnnotations: 'full'` to send `priority` again; a hook that deleted `priority` from the list is no longer needed.

Both settings are server-wide. To change them for one client, match its `clientInfo.name` with a `clients` profile: `annotations: 'full' | 'no-numbers'` and `instructions: 'full' | 'compact'` win over `resourceAnnotations` and `injectInstructions` for that client (`'no-numbers'` also drops `priority` from your own resources). See `configure-client-profiles`.

An unknown `injectInstructions` or `resourceAnnotations` value stops the server at boot: `@FrontMcp` throws `InvalidDecoratorMetadataError` for `skillsConfig`, naming the field and the accepted values.

## Skills-Only Connections (`?mode=skills_only`)

A client that connects to the MCP endpoint with `?mode=skills_only` (for example a planner agent that reads skills and hands execution to sub-agents) gets no tools. The mode restricts tools only:

- `tools/list` returns no tools.
- `tools/call` is answered as for an unknown tool (`Tool "<name>" not found`), whether or not the tool exists. Tools a tool, resource, prompt, agent or job calls in process (`this.callTool()`) still run.
- `skills/search`, `skills/load`, `skills/list`, resources (`skill://` and the server's own) and prompts work as usual.

It works on every transport and protocol revision (streamable HTTP, legacy SSE, stateless HTTP, MCP 2026-07-28, `createFetchHandler()` and Workers) and in every auth mode. Each request that carries the query is in the mode, and a session opened with it stays in the mode for its later requests (legacy SSE's `/message` endpoint drops the query, the session keeps it). Both decisions are hookable flow stages: `http:request` → `resolveSkillsOnlyMode` marks the request, and `tools:call-tool` → `checkSkillsOnlyMode` refuses the call. Up to 1.9.4 the mode only applied to a session opened with a verified JWT, and `tools/call` still ran the tools.

## External Skill Storage

`skillsConfig.externalProvider` installs an `ExternalSkillProviderBase` subclass while the server starts, as `this.scope.skills.setExternalProvider()` does at runtime:

| Provider mode  | Behavior                                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'read-only'`  | Skills are searched, listed and loaded through the provider. The server serves the skills methods even when it declares no skill itself.                   |
| `'persistent'` | Local skills stay the source of truth; `await this.scope.skills.syncToExternal()` copies them to the provider (added / updated / unchanged / removed ids). |

The provider is initialized (`initialize()`) before the server uses it. The value is checked by shape (`initialize`, `isReadOnly`, `search`, `load`, `list`, `count` and `syncSkills` functions), so a provider built against another copy of `@frontmcp/sdk` is accepted.

A read-only provider's skills are also served over `skill://`: `skills/list` lists each one as `skill://<name>/SKILL.md`, and the `skill://{+skillPath}/SKILL.md` template reads it. A provider skill is served only under names no registered skill answers to: a registered skill's id, name, qualified name or path. A provider skill whose name or id is one of these is left out of `skills/list` and is not found on reads or `skills/get`; the registered skill wins and keeps its own URI. `resources/list` names a concrete `SKILL.md` resource for registered skills only: an external store sends no change events and may hold many skills, so its skills are discovered through the index and read through the template. `setExternalProvider()` is declared on `this.scope.skills` (`SkillRegistryInterface`); up to 1.9.4 it was only on the `SkillRegistry` class and nothing installed a provider at startup.

## Ranking Search by Embeddings

`skillsConfig.embeddings` ranks skill search (`skills/search`, Skilled OpenAPI's `search_skill`) by meaning with a local sentence-embedding model. Each skill's text (name, description, tags, instructions) and the query are embedded through VectoriaDB, and skills are ranked by cosine similarity, so "bill a customer" finds a skill about invoices.

```typescript
skillsConfig: {
  embeddings: {
    modelName: 'Xenova/all-MiniLM-L6-v2', // the default
    cacheDir: './.cache/transformers', // the default; the model is downloaded here on the first search
    useHNSW: false, // true: an approximate HNSW index, faster on a large catalog
  },
}
```

- Install `@huggingface/transformers` (an optional peer dependency of `vectoriadb`). Nothing loads until the first search.
- A model that can't be loaded (offline with nothing in `cacheDir`, transformers not installed) is logged once as a warning, and search ranks with TF-IDF for the rest of the process. Search never fails because of it.
- The index is rebuilt after skills are added or removed, on the next search.
- `scoring` and the index snapshot cache apply to TF-IDF only. `decision` reranks the embedding results as it reranks TF-IDF's.
- `createSkillStorageProvider({ provider: 'vectordb' })` builds the same storage (`vectordb: { strategy: 'ml' | 'tfidf', modelName, cacheDir }`); up to 1.x it logged "not yet implemented" and searched with TF-IDF.

## Ranking Search with a Decision Model

By default skill search (`skills/search`, Skilled OpenAPI's `search_skill`) ranks with the TF-IDF index, which matches words, not meaning: `kittens` doesn't find a skill about cats. `skillsConfig.decision` ranks with a **decision model** instead: a model that answers a bounded choice with a probability for each option, without embeddings, such as OpenAI's Decisions API (`gpt-6-luna`) or TypeSafe's Jev.

```typescript
import { decisionsApiDecider } from '@frontmcp/sdk';

skillsConfig: {
  decision: {
    decider: decisionsApiDecider({ apiKey: process.env.OPENAI_API_KEY! }),
    // Jev, through a gateway that serves the same API:
    // decider: decisionsApiDecider({ apiKey, baseUrl: 'https://api.llmgateway.io/v1', model: 'jev-1.13.0' }),
    maxCandidates: 50, // default 50, at most 254
    minProbability: 0.1, // default 0.1
    timeoutMs: 5000, // default 5000
    cache: { ttlMs: 600_000, maxEntries: 500 }, // the default; false turns it off
  },
}
```

How a search runs:

1. The index supplies the candidates: up to `maxCandidates` skills that the search's `tags` and `tools` filters keep, hidden skills left out, ranked by the index. A caller's authorities and the `skills:filter` flow are applied to the ranked results afterwards, as without a decision model. In a catalog of no more than `maxCandidates` skills, every skill is a candidate, so a query that shares no word with a skill can still find it.
2. The decider gets the query, the anti-query (`notQuery`) and the candidates, and returns a probability for each. `decisionsApiDecider()` sends one `choice` question to `POST <baseUrl>/decisions`, with the candidates and a "none of these" option. The catalog goes in `input`, which stays the same for a skill set, so the API's prompt cache can reuse it (`prompt_cache_key`), and the query goes in the question.
3. Results are ranked by probability, the probability is their `score`, and those under `minProbability` are left out.

A decision is cached in memory, keyed by the query, the anti-query and the candidates (their ids, names, descriptions and tags), so a repeated search makes no call. A decision that fails, is refused or takes longer than `timeoutMs` leaves that search ranked by the index, and is logged as a warning. An empty query never asks the model.

Any model can decide: `decider` is a function, `({ query, notQuery, candidates, signal }) => Promise<Array<{ id, probability }>>`. Abort the call on `signal`, which fires at `timeoutMs`. The API key is passed to `decisionsApiDecider()` and sent only as `Authorization: Bearer`; it is never logged.

## Skills HTTP Authentication

```typescript
// API key auth
skillsConfig: {
  enabled: true,
  auth: 'api-key',
  apiKeys: [process.env.SKILLS_API_KEY!],
}

// JWT bearer auth
skillsConfig: {
  enabled: true,
  auth: 'bearer',
  jwt: {
    issuer: 'https://auth.example.com',
    audience: 'skills-api',
  },
}
```

When `auth` is omitted it defaults to `'inherit'`, which means the Skills HTTP
surface adopts whatever authentication policy the parent server enforces
(typically the same `auth` block on `@FrontMcp(...)`). Use `'public'`
explicitly to opt out of authentication; use `'api-key'` or `'bearer'` to
override the inherited policy with a Skills-specific one. **In production,
set `auth` explicitly so the policy is visible at the call site.**

With `'inherit'`, `/skills`, `/llm.txt` and `/llm_full.txt` need the same credential
as the MCP endpoint (401/403 otherwise; only a public-mode server lets everyone in),
and skills with `authorities` are listed only for a caller whose verified claims
satisfy them. The other modes surface no claims, so gated skills are never served
over HTTP there, and `GET /skills/<gated id>` answers 404. So does a skill with
`authorities` from an external provider on a server without an `authorities` config.

`/llm_full.txt` and `GET /skills/<id>` give the schemas of the tools the caller's
`tools/list` has. Every other tool a skill names (its `authorities` or `publicAccess`
leave it out, it is off, or it is for agents only) is among the missing tools. The
modes that surface no claims have no schema of a tool with `authorities`: use
`'inherit'` for a client that plans with those. A custom route passes the caller to
`formatSkillsForLlmFull(registry, tools, 'http', skills, { scope, context, authInfo })`.

Custom routes that guard skills content should call `authorizeSkillHttpRequest(scope,
skillsConfig, request)` from `@frontmcp/sdk`, which covers every mode.
`createSkillHttpAuthValidator()` is only for an explicit `'api-key'` or `'bearer'`
(it returns `null` only for `'public'`); its validator only sees headers, so it
refuses every request under `'inherit'` or an unset `auth`, and code that treated
`null` as "no auth needed" must switch to `authorizeSkillHttpRequest`.

## Skills HTTP Caching

```typescript
skillsConfig: {
  enabled: true,
  cache: {
    enabled: true,
    // memory cache (default): no redis option
    // distributed cache: pass redis options
    redis: { provider: 'redis', host: 'localhost', port: 6379 },
    ttlMs: 60_000,
  },
}
```

Memory cache is the default; for multi-pod deployments use Redis or another supported provider.

`/llm.txt` and `/llm_full.txt` are kept. A kept document is served only while everything it prints (the skills' text, the tools and their schemas) is still what this server would print, so a changed skill shows at once. Each server of a process has its own cache. Servers that share a Redis need a `keyPrefix` each (default `frontmcp:skills:<scope id>:cache:`): with the same one they replace each other's documents, and none is ever reused.

The answers of `/llm.txt`, `/llm_full.txt` and `/skills` carry `Cache-Control: no-store`: what they give depends on the caller, so no client or proxy keeps them.

## Audit Log

`skillsConfig.audit` enables a tamper-evident, hash-chained audit log of skill action executions (authority pass / authority fail / HTTP success / HTTP failure phases). Records are signed and chained so that any later mutation breaks verification.

| Field                  | Type                          | Default   | Description                                                                                             |
| ---------------------- | ----------------------------- | --------- | ------------------------------------------------------------------------------------------------------- |
| `enabled`              | `boolean`                     | `false`   | Turn the audit writer on                                                                                |
| `signer`               | `SkillAuditSigner`            | dev HS256 | The signer used to sign each record. **Use `Rs256AuditSigner` in production.**                          |
| `store`                | `SkillAuditStore`             | memory    | Where records are persisted. Use `StorageAdapterAuditStore` for Redis/Upstash/SQLite-backed persistence |
| `metrics`              | `SkillAuditMetrics`           | unset     | Counts failed and dropped writes. Build it with `createSkillAuditMetrics({ createCounter })`            |
| `subjectMode`          | `'plain' \| 'hash' \| 'omit'` | `'hash'`  | Redaction policy for the subject (e.g., user ID) embedded in each record                                |
| `subjectHashSecret`    | `string \| Uint8Array`        | derived   | HMAC key for `'hash'` (at least 32 bytes). Unset: derived from the signer's key material (see below)    |
| `headAnchorIntervalMs` | `number`                      | unset     | Reserved for out-of-band head anchoring (tail-truncation detection); validated but not read yet         |

The audit module lives in `@frontmcp/skill-bundles`, which the SDK does not import. `@frontmcp/plugin-skilled-openapi` registers it when the plugin is installed; without the plugin, register it once at boot with `setSkillAuditFactory(() => auditModule)` (see `skill-audit-log`). With `audit.enabled` and no module registered, the server runs without the audit log in development and refuses to start when `NODE_ENV` is `production`; a `signer` and `store` do not replace the module.

**Subject hashes:** with `subjectMode: 'hash'` and no `subjectHashSecret`, the HMAC key is derived (HKDF) from the signer's key material, so the hashes change when the signing key does. Releases up to 1.9.4 derived it from the public `keyId`, so subject hashes written before an upgrade from them do not match the ones written after, unless `subjectHashSecret` was set. A signer with no key material to derive from (an HSM or KMS signer) records subjects as `'redacted'` and warns at startup; set `subjectHashSecret` to keep hashing. `subjectMode` also covers a record's `errorMessage`: with `'hash'` or `'omit'`, the caller's subject inside the message is replaced the same way (up to 1.12.0 it was kept as is).

**Production constraint:** without a `signer`, the SDK falls back to an HS256 signer with a random, process-local secret, and refuses to start when `NODE_ENV === 'production'`. A random secret also makes records unverifiable after a restart. Without a `store` it falls back to the in-memory store, and with audit enabled in production it refuses to start as well; the error names the fix (configure `store`, e.g. a `StorageAdapterAuditStore` over Redis). The recommended production pattern is `Rs256AuditSigner` reusing the bundle-signing keypair plus a `StorageAdapterAuditStore`.

**Multi-pod constraint:** the audit chain is **single-writer**. Pods that share the same `SkillAuditStore` can link records to the same tail, and `verifyChain` then reports a `prevHash` mismatch; nothing warns at write time. Route audit writes to a single elected leader pod or to per-pod chains that you stitch offline.

See [`skill-audit-log`](../../frontmcp-extensibility/references/skill-audit-log.md) for the full architecture, threat model, custom signer / custom store recipes, and chain verification with `verifyChain(...)`.

## Decision Matrix

| Situation                                 | Recommended setting                                                                                   |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Local dev, no skills                      | `skillsConfig` unset                                                                                  |
| Public server, hand-curated server prompt | `instructions: '...'`, `injectInstructions: 'off'`                                                    |
| Server with many dynamic skills           | `injectInstructions: 'compact'` (default): clients call `skills/list` when they need a skill          |
| Clients must see every skill up front     | `injectInstructions: 'append'`, or `'prepend'` if skill guidance must lead the prompt                 |
| Apps that only give their model tools     | `tool: true`: the `read_skill` tool names the skills and reads them                                   |
| Client that relies on resource `priority` | `resourceAnnotations: 'full'`                                                                         |
| Multi-pod production                      | `cache: { enabled: true, redis: {...} }`, `audit: { signer: Rs256, store: StorageAdapterAuditStore }` |
| Compliance / forensic requirements        | RS256 signer + persistent store + scheduled `verifyChain(...)` in CI                                  |
| Search must match meaning, not words      | `embeddings: {}` (local model), or `decision: { decider: decisionsApiDecider({ apiKey }) }`           |

## Examples

| Example                                                                           | Level    | Description                                                                                                    |
| --------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------- |
| [`inject-instructions`](../examples/configure-skills-http/inject-instructions.md) | Basic    | Set a server-level instructions string and append the full skill catalog summary on every initialize response. |
| [`audit-log-basic`](../examples/configure-skills-http/audit-log-basic.md)         | Basic    | Enable the skill audit log with the in-memory store and HS256 signer for development and tests.                |
| [`audit-log-redis`](../examples/configure-skills-http/audit-log-redis.md)         | Advanced | Production-grade audit log with the Redis-backed StorageAdapterAuditStore and the RS256 bundle-signing key.    |

> See all examples in [`examples/configure-skills-http/`](../examples/configure-skills-http/)

## Reference

- [Skills HTTP](https://frontmcp.dev/learn/teaching-the-model-skills)
- Related skills: `decorators-guide`, `skill-audit-log`, `vendor-integrations`
