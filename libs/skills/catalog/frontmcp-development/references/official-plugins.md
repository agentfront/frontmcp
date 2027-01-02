---
name: official-plugins
description: Guide to the official plugins for discovery, memory, auth, caching, flags, monitoring, WebMCP, and large answers
---

# Official FrontMCP Plugins

FrontMCP ships official plugins that extend server behavior with cross-cutting concerns: semantic tool discovery, session memory, authorization workflows, result caching, feature gating, visual monitoring, exposing in-browser tools to browser agents (WebMCP), and folding large tool answers into a handle the model reads in slices. Install individually or via `@frontmcp/plugins` (meta-package re-exporting cache, codecall, dashboard, and remember). The Skilled OpenAPI plugin (`@frontmcp/plugin-skilled-openapi`), which serves a REST API as skills, has [its own page](https://frontmcp.dev/reference/plugins/skilled-openapi).

> **Note:** The Dashboard plugin (`@frontmcp/plugin-dashboard`) is currently in **beta** and may not work correctly in all environments. It is not recommended for production use at this time.

## When to Use This Skill

### Must Use

- Installing and configuring any official FrontMCP plugin (CodeCall, Remember, Approval, Cache, Feature Flags)
- Adding session memory, tool caching, or authorization workflows to an existing server
- Integrating feature flag services (LaunchDarkly, Split.io, Unleash) to gate tools at runtime
- Exposing the tools of a FrontMCP server running in the browser to in-browser agents through WebMCP (`document.modelContext`)
- Keeping large tool answers out of the model's context, readable in slices through `result_query` (see `result-handles-plugin`)

### Recommended

- Exploring the Dashboard plugin for visual monitoring (beta — not recommended for production)
- Configuring CodeCall for semantic tool discovery when the server has many tools
- Combining multiple official plugins in a production deployment

### Skip When

- You need to build a custom plugin with your own providers and context extensions (see `create-plugin`)
- You only need lifecycle hooks without installing an official plugin (see `create-plugin-hooks`)
- You need to generate tools from an OpenAPI spec (see `official-adapters`)

> **Decision:** Use this skill when you need to install, configure, or customize one or more of the official FrontMCP plugins. The Dashboard plugin is in beta — see its section below for details.

All plugins follow the `DynamicPlugin` pattern and are registered via `@FrontMcp({ plugins: [...] })`.

```typescript
import { ApprovalPlugin } from '@frontmcp/plugin-approval';
import CachePlugin from '@frontmcp/plugin-cache';
import CodeCallPlugin from '@frontmcp/plugin-codecall';
import FeatureFlagPlugin from '@frontmcp/plugin-feature-flags';
import RememberPlugin from '@frontmcp/plugin-remember';
import { FrontMcp } from '@frontmcp/sdk';

// import DashboardPlugin from '@frontmcp/plugin-dashboard'; // Beta — not recommended for production

@App({ name: 'MyApp' })
class MyApp {}

@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  plugins: [
    CodeCallPlugin.init({ mode: 'codecall_only', vm: { preset: 'secure' } }),
    RememberPlugin.init({ type: 'memory' }),
    ApprovalPlugin.init({ mode: 'recheck' }),
    CachePlugin.init({ type: 'memory', defaultTTL: 86400 }),
    FeatureFlagPlugin.init({ adapter: 'static', flags: { 'new-tool': true } }),
    // DashboardPlugin.init({ enabled: true }), // Beta — see Dashboard section below
  ],
  tools: [/* your tools */],
})
class MyServer {}
```

List each plugin once per `plugins` list. Two entries of one plugin in the same list (the class twice, or two `init()` calls) fail at startup with `DuplicatePluginEntryError` (code `DUPLICATE_PLUGIN_ENTRY`), naming the plugin, its list and both entries; up to 1.11.0 only the last entry was installed. Put all its options in one `init()`, or install each configuration on its own `@App` (see `create-plugin`).

---

## 1. CodeCall Plugin (`@frontmcp/plugin-codecall`)

Meta-tools for semantic search and sandboxed VM execution of tools. The AI discovers, describes, and orchestrates your tools via AgentScript instead of calling them individually.

### Installation

```typescript
import CodeCallPlugin from '@frontmcp/plugin-codecall';

@FrontMcp({
  plugins: [
    CodeCallPlugin.init({
      mode: 'codecall_only', // 'codecall_only' | 'codecall_opt_in' | 'metadata_driven'
      topK: 8, // Search results per query when a codecall.search call names no topK
      maxDefinitions: 8, // Max tool definitions per codecall.describe call (more is refused)
      vm: {
        preset: 'secure', // 'locked_down' | 'secure' | 'balanced' | 'experimental'
        timeoutMs: 5000,
        allowLoops: false, // false: only for-of loops; true: for and for-of
        rapidEnumerationThreshold: 30, // calls to one tool within about 2 s (default 30)
        rapidEnumerationOverrides: { 'users.get': 100 }, // per-tool values of the threshold
      },
      embedding: {
        strategy: 'tfidf', // 'tfidf' | 'ml' (ml falls back to tfidf when its model can't load)
        synonymExpansion: { enabled: true }, // false turns synonym matching off
      },
    }),
  ],
})
class MyServer {}
```

`embedding.strategy: 'ml'` downloads `embedding.modelName` into `embedding.cacheDir` the first time tools are indexed. When the model can't be loaded or used (no network and nothing cached, `@huggingface/transformers` not installed, or embedding the tools fails), CodeCall logs one warning and searches with TF-IDF until the server restarts. A tool whose metadata can't be read is skipped with a warning, and a new index replaces the current one only once it is built, so the other tools stay searchable. Up to 1.9.4 that failure ended the process.

`plugins: [CodeCallPlugin]` (the class, no `init()`) is the same as `CodeCallPlugin.init()`: default options, the `codecall.*` meta-tools and `CodeCallConfig`. Up to 1.9.3 the class form installed no tools while `codecall_only` still hid the app's own, leaving `tools/list` empty.

### Modes

- `codecall_only` -- Hides all tools from `list_tools` except CodeCall meta-tools. All other tools are discovered only via `codecall.search` and reached only through CodeCall: a client's direct `tools/call` of a hidden tool is refused. Best when the server has a large number of tools and you want the AI to search-then-execute. When `appIds` is set, only tools from those apps are hidden — tools from other apps remain visible.
- `codecall_opt_in` -- Shows tools in `list_tools` normally, except a tool with `visibleInListTools: false`. Tools opt-in to CodeCall execution via metadata. Useful when only some tools benefit from orchestrated execution.
- `metadata_driven` -- Per-tool `metadata.codecall` controls visibility and CodeCall availability independently. Most granular control.

### Multi-App Scoping

Use `appIds` to scope CodeCall to specific apps in a multi-app server:

```typescript
// Only hide ecommerce tools — calc tools remain visible in list_tools
CodeCallPlugin.init({
  mode: 'codecall_only',
  appIds: ['ecommerce'],
  vm: { preset: 'secure' },
});
```

Without `appIds`, `codecall_only` mode hides every tool the plugin judges: all tools of the server when it is installed on the server, or its own app's tools and those of apps without a CodeCall plugin of their own when it is installed on an app. With `appIds`, only tools from the specified apps are hidden — tools from other apps remain directly callable. An app with its own CodeCall plugin is judged by that plugin alone, in `list_tools` and on a direct `tools/call` alike; up to 1.8.7 another app's `codecall_only` plugin hid its tools from `list_tools` while its own plugin still let clients call them.

### Hidden Tools Are Not Directly Callable

A tool CodeCall hides from `list_tools` (in any mode: every non-meta tool in `codecall_only` unless it sets
`visibleInListTools: true`, any tool with `visibleInListTools: false` otherwise) is reachable only through CodeCall, and
so, in every mode, is a `visibility: 'hidden'` tool unless it sets `visibleInListTools: true`. A
client's direct `tools/call` of it -- MCP, an MCP Apps widget, an in-page WebMCP agent, `DirectMcpServer.callTool()` --
is answered exactly like a call of an unknown tool (`Tool "<name>" not found`), before its input is validated. Still
allowed: CodeCall's own calls (`codecall.execute`, `codecall.invoke`), server-side composition (`this.callTool()` from
a tool, agent or job), and the server's own system tools (such as `sendElicitationResult`). Give a tool that clients
or widgets call directly `codecall: { visibleInListTools: true }`. Up to 1.8.7 the tool was only missing from the
listing, and a client that knew its name ran it directly, past `includeTools`, `enabledInCodeCall`, the blocked
namespaces and `directCalls`.

### VM Presets

The sandboxed VM runs AgentScript (a restricted JavaScript subset). Presets control security boundaries:

- `locked_down` -- Most restrictive. Only `for-of` loops, minimal builtins. Suitable for untrusted environments.
- `secure` -- Default. Reasonable limits for production use. Only `for-of` loops (`allowLoops: false`).
- `balanced` -- Relaxed constraints for development. `for` and `for-of` loops, with iteration limits.
- `experimental` -- Minimal restrictions. `for` and `for-of` loops, extended builtins. Development only.

`while`, `do-while` and `for-in` loops are always refused by the sandbox. Scripts have `console` only when the server
sets `vm.allowConsole: true` explicitly; no preset turns it on. Then each `console.log`, `info`, `warn`, `error` and
`debug` call is one line of the server's logger `CodeCall:script` (`log` and `info` at info level), within the sandbox's
per-script limits (1000 calls, 1 MB; one more call fails the script) and at most 50 lines a second per server (the rest
of that second's are dropped, with one warning). Without it, a script that refers to the global `console` is refused
before it runs (a field named `console` is fine): log with `mcpLog(level, message)`, at most 1 MB
a run with `mcpNotify` (the rest is dropped, with one warning). Up to 1.11.2 `vm.allowConsole` had
no effect. The `codecall.execute` description is written from the effective
`vm` options (loops, `disabledBuiltins`/`disabledGlobals`, `timeoutMs`, the `rapidEnumerationThreshold` for calls to one
tool). It holds what a model needs for its first script; the result of a script names any other limit it reached, a
refused construct with what to use instead, and how to resume a paused run. The options also write
`codecall.search`'s from `topK` and the `minRelevanceScore` default, `0.1` (up to 1.9.2 both named fixed values).
`vm.disabledBuiltins` and `vm.disabledGlobals` refuse a script that refers to a listed global (`illegal_access`,
`JSON is disabled by vm.disabledGlobals`); they add to what the sandbox already refuses (up to 1.9.2 they were
ignored). A script that names `Reflect`, `Proxy` or `globalThis` is refused in every configuration, whatever these
lists hold (`Reflect is not available in CodeCall scripts; use Object.keys(value) and value[key]`). So is one where `<!--` is a comment or an operator depending
on the rest of the script (`AMBIGUOUS_SYNTAX`): comments start with `//`; `<!--` in a string is fine. Every loop that runs more than 10,000 times ends with
`Maximum iteration limit exceeded (10000). This limit prevents infinite loops.`

`vm.maxToolCalls` caps the tool calls of one script (`callTool()`, namespace methods and `parallel()` calls alike), an
integer from 1 to 100,000. Its old name `vm.maxSteps` is removed in 2.0 (BC2-184): a config that sets it is refused
when the plugin starts, and `frontmcp upgrade` renames it.

#### Runtime, security level and process boundary

A preset is CodeCall's policy, not where scripts run. `vm.runtime` picks the Enclave runtime: `'node-vm'` (the
default) is Enclave's sandbox on Node's `vm` module on Node, and an explicit `'node-vm'` in a
`frontmcp build --target cloudflare` bundle is refused when the plugin starts (`nodejs_compat` only stubs `node:vm`).
In a Next.js app, on Vercel too, set `vm: { runtime: 'interpreter' }`: its build leaves `@enclave-vm/core`
out, so with `'node-vm'` the server logs `could not load @enclave-vm/core` when it starts and `codecall.execute` fails.
In a browser build (a bundler with the `browser` condition) `'node-vm'` loads `@enclave-vm/core/browser` and runs
scripts in Enclave's interpreter (`InterpreterAdapter` as the `sandboxAdapter`), so a page's `create()` server runs
CodeCall with no option to change. CodeCall applies Enclave's tool-call sequence checks there itself (`EXFIL_LIST_SEND`,
`RAPID_ENUMERATION` with its threshold and overrides, `CREDENTIAL_EXFIL`, `BULK_OPERATION`, `DELETE_AFTER_ACCESS`), with
Enclave's refusal messages; the double VM's operation rate limit needs `node:vm` and doesn't apply in a page. A script
gives the same answer on every runtime (`@enclave-vm/core` 2.21.10 or later), errors and `parallel()` order included. Two
things differ in the interpreter: a call without `await` is waited for where it is made, and with
`vm.runtime: 'interpreter'` a script ends at `vm.timeoutMs` with no grace period for a call still running.
`'interpreter'`, Enclave's validated AgentScript interpreter, runs on Node and in Cloudflare Workers with
`nodejs_compat`, with `@enclave-vm/core` 2.20.0 or later (a dependency of the plugin); if an older Enclave resolves,
execution fails closed. Select it explicitly in a Worker build. Its budgets,
`vm.maxInterpreterSteps` (default 1,000,000, max 5,000,000), `vm.memoryLimitBytes` (default 1 MiB, max 64 MiB),
`vm.maxCallDepth` (max 256) and `vm.maxPendingCalls` (max 4096), are integers that can be lowered but not raised past
those maxima or turned off, and setting one without `vm.runtime: 'interpreter'` is refused, except
`vm.memoryLimitBytes`: with `'node-vm'` it takes 1 MiB to 64 MiB, for what the texts and lists of a script come to
together and for its result, and 128 times it for everything a run makes along the way, copies included. Raise it only as
far as the scripts need: 4 MiB allows 512 MB along the way.
Enclave's security level is `STANDARD` for every script, and no option turns off its validation or transformation.

Neither runtime, and no preset, is a process boundary: scripts run in the server's own process. On Node, a dedicated,
constrained child process or container around the server is what contains native stderr output and a process-wide
memory failure. A Worker can instead run the interpreter in its own isolate. Time, step, call, memory and Cloudflare
platform limits are finite on purpose; no sandbox is promised
unbreakable. Do not start the server with Node's `--unhandled-rejections=strict`: a script that does not await a
failing call would end it. With `'node-vm'` the plugin refuses to start when the flag is on the command line, in
`NODE_OPTIONS` or in the process's Node configuration file (`CODECALL_VM_RUNTIME_UNAVAILABLE`, an error that names the flag): remove it, or set
`vm: { runtime: 'interpreter' }`, which works in every mode.

### Meta-Tools Exposed

CodeCall contributes 4 tools to your server:

- `codecall.search` -- Semantic search over all registered tools using TF-IDF scoring with synonym expansion. Input: `{ queries: string[], topK?: number }` (array of atomic action phrases, max 10; `topK` defaults to the plugin's `topK`). Decompose complex requests into simple actions (e.g., "delete users and send email" becomes `queries: ["delete user", "send email"]`). Returns ranked tool names, descriptions, and relevance scores.
- `codecall.describe` -- Returns full input/output JSON schemas for one or more tools. Input: `{ toolNames: string[] }` (tool names from search results; a call with more than `maxDefinitions` names, found or not, is refused). Use after search to understand tool interfaces before execution. If `notFound` array is non-empty in the response, re-search with corrected queries. Results are cached for 60 seconds per server and per caller.
- `codecall.execute` -- Runs an AgentScript program in the sandboxed VM. Input: `{ script: string }` (AgentScript code). Use `callTool(name, args)` to invoke tools within scripts. The script can call multiple tools, branch on results, and compose outputs.
- `codecall.invoke` -- Direct single-tool invocation (available when `directCalls` is enabled). Bypasses the VM for simple one-shot calls.

With `runs.resume` (on by default) it also lists `codecall.resume`, `codecall.status` and `codecall.cancel`, for runs
that pause (see [Pause and resume](#pause-and-resume)).

### Run records

Each `codecall.execute` that has an owner (a session, or a signed-in caller, named by the issuer and tenant of its
token as well as its subject) leaves a run record, and its result carries `runId`. The record holds the owner (session
and caller), the script's SHA-256, the status, `startedAt` and
`endedAt`, `reviewDecision` (the review's status, `'allow'` when it let the script run, `null` with `review` off), the
return value's size in bytes, and a journal with
one entry per tool call: `position` (from 1, in the order the host's tool handler was entered, the same on both
runtimes), `tool`, `argumentsHash` (SHA-256 of the arguments' canonical JSON), `outcome` (`success`, `failure`, or
`unfinished` when the run ended first), `phase` for a failure (`access`, `input`, `limit`, `execute`, `result` or
`review`; `execute` once the call flow entered the tool, whatever its error's code, or when it may have; `access` also
for a call that a hook refused before its tool, or that had not reached it when a run ended other than `ok`; `result` for a result refused after its tool ran; `review` for a call a
call-phase decision of the review or a budget refused before it reached its tool),
`durationMs` and `resultBytes`. A call's result is kept
only with `runs.resume: true`, and only while the run's results fit in `runs.maxRecordBytes`; with it are kept the
arguments of a call to a tool with `authorities`, which are asked about that call again before a later round gets its result. A run a call's client
signal stopped (client input, credentials, a missing capability; an error raised by the server or a tool, never the
`_meta.code` of an error result, which the script can catch as any failure) is kept `paused` at that call, with the calls that
completed before and beside it and their results, when it can pause (`runs.resume`, an owner, every call settled), and
the signal goes out unchanged. The client's retry continues it: on protocol 2026-07-28 the `input_required` result's
`requestState` carries the run and its pause, so the retry with the answers continues it; on 2025-11-25 the same
`codecall.execute` (same script and `allowedTools`) from the same owner continues it while it waits, as does
`codecall.resume` with its `runId`. The completed calls answer from the record and never run again; the stopped call
runs again with the same idempotency key, then the rest of the script. Each call asks the client under keys of its own
(`codecall/<runId>/<position>/elicitation-1`, with the hash of corrected arguments after the position, for
`codecall.invoke` its place in the request), so two calls of a `parallel()`, or two invokes of one request, never swap
answers, and CodeCall's own question about a person's approval is kept and continued the same way. Of two retries, on
any instance sharing the
store, one continues the run and the other gets `RUN_NOT_PAUSED`; a retry of a run that expired or already went on is
refused, a retry of a run `codecall.cancel` ended gets `RUN_CANCELLED`, and nothing runs again. On
2025-11-25 the same request is linked to the run until its pause expires, and for as long as a continuation of it may
run. After that it is a new run, from the start of the script. A store that cannot read the link refuses it as retryable
(`RUN_LOOKUP_FAILED`) rather than running it anew; a request that cannot be linked answers with the paused `runId` to
continue with `codecall.resume` instead of the signal. Each `codecall.execute` or `codecall.resume` call in one request
carries its own continuation, and the
retry gets what one answered whose run ended after a call with effects or an approval (below), or `RUN_ALREADY_ENDED`
without `review` and `budgets`. A call that stopped for the client counts once against a budget. A run that cannot pause
lets the signal out only from `codecall.execute` when no call with effects (a tool without `readOnlyHint`, or with `destructiveHint`) besides the
one whose request goes out reached its tool, and no `codecall.resume` gave the run corrected arguments, so the retry
runs the script again and repeats only reads; otherwise it ends `tool_error`, whose message says to call the tool on its
own with `codecall.invoke`, and the signal does not go out. Instances that share a store set the same `VAULT_SECRET`
(or a `JWT_SECRET` of 32 bytes or more), which signs `requestState`. Once a
signal stops the run no later call reaches its tool, also one that was already waiting in its call flow (a hook, input
validation): it fails as a call made after the stop, and takes nothing from a budget.

Records live in the result-handle store (`ResultHandleStore` from `@frontmcp/plugin-result-handles`): encrypted under
keys derived from the run id, the owner and a server secret, so only the owner reads one, until `runs.ttlSeconds`. A
tool reads one with `this.get(CodeCallRunStoreToken).read(runId, this)`; another session or caller gets `undefined`.
The secret is `MCP_CODECALL_SECRET`, else `MCP_SESSION_SECRET`, else `MCP_SERVER_SECRET`, else one made per process: set
the same one on every instance that shares a Redis or SQLite store. Each owner (the signed-in caller across its
sessions, named by issuer, tenant and subject, else the session) keeps records of at most `runs.maxRecordsPerOwner`
new runs within `runs.ttlSeconds`; a run past it runs without a record. In memory the store holds at most `storage.memory.maxEntries` entries (10000) and drops
none for a new one, so one caller's runs never push out another caller's paused run.

```typescript
CodeCallPlugin.init({
  runs: {
    enabled: true, // false keeps no records, and results carry no runId
    ttlSeconds: 600,
    maxRecordBytes: 256 * 1024, // journal entries past it are left out and counted in omittedEntries
    resume: false, // true keeps each call's result in its journal entry
    maxRecordsPerOwner: 100, // new runs one owner keeps records of within ttlSeconds
    storage: { type: 'auto' }, // createStorage(): memory, redis, upstash, sqlite, cloudflare-kv, cloudflare-d1 or cloudflare-durable-object
    // namespace: 'codecall-runs:<hash>' by default, which names the server by its info.name; servers with the same one share runs
  },
});
```

A store that fails is logged as a warning, and the result goes out without `runId`; so does a record whose metadata
alone (a very long session id, say) is over `runs.maxRecordBytes`. In a browser, a `runs.storage` on
Redis or SQLite is refused at startup.

### Pause and resume

With `runs.resume` (on by default), a run that stops **before** a call ran is kept `paused` instead of failing: a
call-phase decision refused it (review's or a budget's `needs_approval`, or an uncaught `needs_changes` or `denied`),
or the call flow refused it, uncaught, before its tool ran (its input, or a budget as the tool started). The result
keeps its status, says which call did not run and how to resume the run (in `reason`, `error.message` or the first
finding), and adds `paused: { call: { position, tool }, expiresAt }`. Fix the cause (a person approves, or send
corrected arguments), then call `codecall.resume { runId, arguments?, position? }` instead of sending the script again: it runs the
same script, answers each call that ran from the record (matched by position, tool and arguments), replays the
script's `Date` and `Math.random()` values, and runs the paused call live, with `arguments` replacing that call's
only (arguments the `BULK_OPERATION` sequence check matches answer `denied`, and the run stays paused). Corrected
arguments go to `review.reviewer` and `review.provider` first; when they want an approval, the person is asked in the
same request through elicitation, or the answer is `needs_approval` for the Approval plugin (resume the run without
arguments once granted). When the caller may not call the tool with them, nobody is asked, and the answer is `denied`
(`tool_error` on a server without reviewers). The run keeps the arguments sent last until the call ran, whatever the
reviewers answer. Send `position` with them, the `paused.call.position` of the answer: they go to that call only.
Without `position`, arguments sent before are for the call they were first sent for, and new ones for the paused call. A
resume for another call than the paused one runs nothing: the answer is `denied` with `paused`, and its reason says how
to go on (since 2.0, BC2-330). `position` is needed for a later call with the same arguments as an earlier one, for new
arguments in a retry whose `requestState` is missing or cannot be verified, for those of a resume that was refused or
failed before the run took them (while another request was resuming it, for one), and for any new ones once that
happened to two sets. An answer that says the server could not note the arguments means that they need it too. On
protocol 2026-07-28 a retry with a person's answer makes the call only with the arguments they were asked about: when
another resume gave it others since, or its `requestState` expired, is missing or cannot be verified, it answers
`denied` with `paused` (`RUN_NOT_PAUSED` once the run went on), and a new resume asks again. A question of the call's
tool is asked again when the call gets other arguments. A tool of yours that asks the client before it calls
`codecall.resume` must send it. Arguments the record has no room for in `runs.maxRecordBytes` are refused with
`RUN_CORRECTION_TOO_LARGE`, with `position` as well. The answer is a `codecall.execute` result, which may pause again. A
resume with corrected arguments makes its call with exactly these, or not at all: a run that stops for another call
while that one did not run is over (no `paused`), unless the script got that call's refusal and went on to a later call,
and the answer names the calls that did not run, every one that ran, those still in their tools, or on their way there
with an approval they had used, as the run ended (check their effect before you send them again) and, in `kept`, what the
run kept. Send only the calls that did not run, in a new script, which can `recall` what is still kept. An approval the
reviewers want for corrected arguments counts for that run only. `codecall.status` reads a run, and `codecall.cancel`
ends a paused one and removes the link of its request (a later resume or retry gets `RUN_CANCELLED`). A run resumes once (a claim in `runs.storage`),
only for its owner, within `runs.pause.waitSeconds` and `runs.pause.lifetimeSeconds` (30 minutes each). A client that
cancels the request of a `codecall.execute` or `codecall.resume` ends the run at once: the script calls no further tool,
a tool still running gets the abort on `this.signal`, and the run is kept `cancelled` (a resumed run without a call yet
stays paused). So a long tool a script calls should pass `this.signal` on, as for a direct call. On protocol 2026-07-28
over HTTP, closing the request before its answer cancels it. The server's `throttle.defaultTimeout` on
`codecall.execute` or `codecall.resume` ends a run the same way. A resumed run that ends before any call (its script
review failed or refused it, or a tool whose result it replays is no longer allowed) stays paused, and its answer has
`paused` again. While it has, `codecall.cancel` the run before you send the calls that did not run in a new script, or a
later resume makes them again. Lines the run logged before the pause are not written to the server's log again.

```typescript
CodeCallPlugin.init({
  runs: { resume: true, pause: { waitSeconds: 1800, lifetimeSeconds: 1800 } }, // the defaults
});
```

A run that ends other than `ok` starts no further call: one that had not entered its tool by then does not run, and one in
its tool, or one that used an approval (unless the client cancelled the request, or the run ended since another call needs something of the client), is not stopped. The answer names both with position and tool (`Did not run, as the run ended first: …`, `Still
under way when the run ended: …; check the effect of each before you send it again`), in `error.message`, the `reason` of
`denied` or a finding (`unfinished-calls` when no other says which calls to send). After `ok`, a call the script did not
await goes on.

Inside `parallel()` (or any calls running at once), the answer that stops the run is held until the other calls that
reached the host finish, so each is recorded with its result: they are neither cancelled nor run again. The run then
pauses at that call, and a resume answers the others from the record and runs only the paused one. A `parallel()` of
five calls whose third needs approval resolves, once a person approves it, to the same five results, and only the third
call runs. Several calls that stop: the run pauses at the first in call order (a `needs_approval` first); the others did
not run and are asked again on resume, so it may pause again at the next, one approval at a time. A refusal the script
got (refused input, `needs_changes`, `denied`) pauses the run only when the script ended with it, alone or as the first
failure of a `parallel()`, and made no call after; for refused input such a run answers `tool_error`. The wait ends before the review hook times out
(`review.timeoutMs`, 30 s by default) and with `vm.timeoutMs`; a call still running then keeps the run from pausing,
and it answers as before. A record with calls after the paused one pauses only when the run made them within 5 s of its
first call, fewer than 100 of them, within `vm.rapidEnumerationThreshold`. Up to 1.13 a stopping call inside a
`parallel()` beside other calls never paused, and sending the script again ran the other calls again.

### Trace

`codecall.execute` returns a short `trace` from the run's journal, one line per tool call:
`2. users-get: failure (input), 3 ms` or `1. users-list: success, 4 ms, 412 bytes`. The server picks the level with
`trace.level`: `'off'`, `'failure'` (the default: only a run whose status is not `ok`) or `'calls'` (every run). A
trace has at most `trace.maxLines` lines (default 20): it keeps the last calls, and its first line counts the earlier
ones (`12 earlier calls not shown`). Lines show sizes, never values, unless `trace.values: true`, which adds each
call's arguments and a successful call's result as JSON cut to 200 characters.

With observability on (`@frontmcp/observability` tracing), each run is a `codecall run` span under the
`codecall.execute` tool span (`codecall.run.id`, `codecall.run.status`, `codecall.run.calls`,
`codecall.run.result_bytes`, `codecall.script.hash`, `codecall.vm.runtime`, and with `review` on
`codecall.review.decision`, `codecall.review.findings.count`, `codecall.review.findings.rules` and
`codecall.review.findings`, the findings as JSON without suggestions), with a child span per tool call, `codecall call <tool>` (`codecall.call.position`, `.tool`,
`.outcome`, `.phase`, `.duration_ms`, `.result_bytes`). A failed run or call ends with ERROR status. The call spans
carry `codecall.call.arguments` and `codecall.call.result` only with `trace.values: true`. With observability off,
CodeCall sends no spans.

```typescript
CodeCallPlugin.init({
  trace: { level: 'failure', maxLines: 20, values: false }, // the defaults
});
```

### Review

`review` (off by default; without it nothing changes) checks each script before it runs and each call, with its real
arguments, before the tool sees it. Turn it on with the built-in rules, a model provider, your own function, or any
mix:

```typescript
CodeCallPlugin.init({
  review: {
    rules: { readThenSend: 'denied' }, // all on by default; false turns them off
    provider: { provider: 'openai', apiKey: process.env.OPENAI_API_KEY!, model: 'gpt-4.1-mini' }, // needs policy
    reviewer: async ({ code, analysis, policy, tools }) => ({ decision: 'allow' }), // Enclave's functionReviewer
    policy: 'Scripts may read customers. Refunds need a person.',
    policyVersion: '1', // change it to ask again for every approval
    timeoutMs: 30_000, // one review hook; a slower one fails the review
    approvalMaxAgeSeconds: 3600,
    storage: { type: 'redis', redis: { url: process.env.REDIS_URL } }, // counts the calls each grant let through
  },
});
```

The built-in rules use explicit tool annotations and input schemas, with no model call:

- `inputSchema`: a literal argument of the wrong type or value (`limit: "20"` where a number is wanted), and each
  call's real arguments: `needs_changes`, with the location and a suggestion (`limit: 20`).
- `availability`: a tool outside the CodeCall policy, the caller's authorities or the script's `allowedTools`: `denied`.
- `destructive`: a tool with `destructiveHint: true`: `needs_approval`, or `denied` when nobody can approve.
- `readThenSend`: a `readOnlyHint` tool's result flowing into an `openWorldHint` tool's arguments: `needs_changes`
  (`'denied'` by policy, `false` to turn it off).
- `fanOut`: a call in a loop over a tool result with no bound below `vm.maxToolCalls`: `needs_changes`.

The tools of a remote app (`App.remote()`) have the annotations that the remote sends, and the rules `destructive` and
`readThenSend` go by them: a remote that sends no `destructiveHint` for a tool that deletes gets no approval. Where you
do not rely on a remote for that, leave its tools out with `includeTools` (`tool.annotations?.['frontmcp:remote']` is
`true` for them), or decide in `reviewer`.

`codecall.execute` then has four more statuses, and each result says what to do next: `needs_changes` (`findings`),
`needs_approval` (`reason`, `approval`), `denied` (`reason`) and `review_failed` (`error.message`). A review that fails
before the script runs leaves nothing run, and the same script can be sent again; one that fails at a call stops the run
after the calls before it, whose effects are not rolled back, and the message names the call's tool. With `paused`,
resume the run instead of sending the script. A reviewer's `context` holds `session`, `subject`, `issuer`, `tenant` and
`surface`; a subject is unique only within its issuer and tenant. The model provider and the function reviewer get the script, its analysis and the tool
descriptions as untrusted data, never as instructions; the API key goes only into the request's `authorization` header.

`approval.id` covers one call: the script's SHA-256, the call's tool and arguments and the policy version; the Approval plugin's
record binds the caller and the expiry. Grant it with the Approval plugin (`this.approval.grantSessionApproval(approval.id)`,
or any other scope) and send the same script again; the grant lets that call run once (or `metadata.maxCalls` times),
so the next identical call, or the same script sent again, asks again, and a changed script asks again. A grant on
`approval.anyArgumentsId` with `metadata: { maxCalls: 20 }` covers any arguments of that tool in that script, up to 20
calls in all. When `provider` or `reviewer` asks, `approval.id` covers one run of the whole script with the tools its
names reach: it asks again when those tools change, and when a tool is added to or removed from a namespace the script
mentions, in a string too (any namespace, when it has a `\u` escape; any tool, when it computes a tool's name). Each grant's calls are counted in `review.storage` (`{ type: 'auto' }`): share it across instances. With
`elicitation: { enabled: true }` and a client that declares it, CodeCall asks the person itself, showing the tool and
every argument (canonical JSON, keys sorted, hidden characters escaped), once per call, and runs the same script again
once they approve. On protocol 2026-07-28 the answer counts with its `requestState`, for the first request that brings
both, for 24 hours after the question (longer when the `requestState` lives longer); the same request sent once more
asks again. `review.storage` (`budgets.storage` without `review`) keeps that, so it needs conditional writes: with
Cloudflare KV a request that brings answers is refused (`APPROVAL_STORAGE_UNSUPPORTED`), unless its run was kept paused.
`budgets.storage` has to count: with Cloudflare KV every call is refused, whatever the budgets count (since 2.0, BC2-333).
A server's tool that makes several `codecall.invoke` or `codecall.execute` calls in one request has each question asked
once, together for calls made at once and one round each for calls made in turn; an approved call that finished in an
earlier round answers what it answered then, while the caller may still call the tools it came from. That is kept in the
same storage, up to `runs.maxRecordBytes`, else the call is refused (`RUN_ALREADY_ENDED`), for `runs.maxRecordsPerOwner`
requests of one owner in 24 hours that wait for a person or keep an answer: past those nobody is asked and the call does
not run (`KEPT_ANSWERS_LIMIT`), so let the client make it as a call of its own. The next round waits for an approved call, or one with
effects, that was still running 30 seconds after another one asked. When it takes 30 seconds more, that round runs
nothing and gives `RUN_STILL_RUNNING`: send the same request again later. Arguments longer than 8192 characters are not
asked about (`needs_approval` stays for the Approval plugin, else `denied`). The `denied` of a call that nobody approved
names the calls that already ran in the script, unless the result has `paused`: then resume the run, or cancel it.
An approved script runs again from the start, so a call that needs approval after a tool with effects (without `readOnlyHint`, or with `destructiveHint`) already ran in the script gets `needs_changes`
(`approval-after-effects`): send that call in a script of its own, or run the earlier calls separately. Where the run
cannot pause (`runs` or `runs.resume` off, a caller without an owner), nobody is asked about a call after read-only ones
either, nor again about a call whose arguments change on each run (`Date`, `Math.random()`): the answer is `denied`
(since 2.0, BC2-331), so send that call in a script of its own, with its arguments written out.
`codecall.invoke` is reviewed the same way, as the one-call script it stands for. Tools a client calls directly (listed
outside `codecall_only`) are not reviewed yet.

### Per-Tool CodeCall Metadata

Control how individual tools interact with CodeCall:

```typescript
@Tool({
  name: 'my_tool',
  codecall: {
    visibleInListTools: false, // Hide from list_tools; reached only through CodeCall (direct tools/call refused)
    enabledInCodeCall: true, // Available for execution via codecall.execute
    tags: ['data', 'query'], // Extra indexing hints for semantic search
  },
})
class MyTool extends ToolContext {
  /* ... */
}
```

### Tool Access Policy

One policy decides every CodeCall surface: `codecall.search`, `codecall.describe`, `callTool`/`getTool` and the namespace bindings in `codecall.execute`, and `codecall.invoke`. A withheld tool is not indexed, is reported in describe's `notFound`, and is refused at execution.

```typescript
CodeCallPlugin.init({
  mode: 'codecall_only',
  // `tool` is { name, fullName, appId, source, description, tags, annotations, metadata }, read-only;
  // `name` is the tool's own name, never `<appId>.<name>`
  includeTools: (tool) => !tool.name.startsWith('admin.') && !tool.annotations?.destructiveHint,
  directCalls: {
    enabled: true,
    allowedTools: ['users.list', 'crm.users.get'], // bare name, or `<appId>.<name>` to pin one app
  },
});
```

- Always withheld: `enabledInCodeCall: false` tools, hidden tools (`visibility: 'hidden'`), `visibility: 'internal'` tools, `codecall.*`, and any tool whose name, qualified name or requested spelling starts with `system.`, `internal.` (or their 1.x `system:`, `internal:`) or `__`.
- An app tool named with `codecall.` is never called by CodeCall, and in `codecall_only` it is hidden like any other tool: set `codecall: { visibleInListTools: true }` on it to keep it listed and directly callable.
- A tool for the MCP Apps page only (`_meta: { ui: { visibility: ['app'] } }`) is withheld in every mode, also with `enabledInCodeCall: true`: CodeCall's tools are the model's (`codecall.searchSkills` leaves it out of a skill's `tools` too). Use `visibility: ['model', 'app']` to offer it to both. In `codecall_only` a page-only tool needs `codecall: { visibleInListTools: true }`, so the page can call it.
- A script's namespaces hold only the tools its caller is offered: not one the caller's `authorities`, its `enabled`, its feature flag or its `availableWhen` keeps from them. A tool their authorities hide is answered as an unknown one by `callTool()` and `codecall.invoke`, unless `authorities.scopeMapping` names scopes that would grant it. A tool whose rule reads its arguments is called by name: `callTool('reports.publish', { id })`; with `review` on, the `availability` rule denies it.
- A name reaches the tool `tools/call` reaches by it: the exact name first, then the other spelling of `-` and `_`. Where tools of two apps share a name, search, `getTool` and describe name the one the bare name does not reach by its full name (`support.summary`): call it by that.
- A call goes to the tool the policy, budgets and review decided about. When another tool would serve it (the tools changed meanwhile, or a hook of any stage switches the call: rewrites `state.input.name` or sets `state.tool`), it is refused: a script reads the code `NOT_FOUND`, and `codecall.invoke` answers `Tool "…" is not available`, as for a tool that is not there. A script calls the other tool by its own name instead.
- `tool.appId` names the owning app for the tools its adapters and plugins provide too, so `includeTools: (tool) => tool.appId !== 'admin'` withholds every tool of app `admin`.
- `codecall.search`, `codecall.describe` and scripts (`getTool()`, namespaces, the review) ask the SDK's `tools:filter` flow which tools are on for the caller, so they leave out a tool whose feature flag is off, and for an anonymous caller one that `publicAccess.tools` does not list (since 2.0, BC2-324). A plugin of your own that hides tools from `tools/list` with a `ListToolsHook` hides them here with a `Did('filterTools')` hook on that flow.
- `codecall.searchSkills` and `codecall.searchKnowledge` are listed and answered only when the server serves skills (its own, a plugin's with `dynamicSkills: true`, or a read-only `skillsConfig.externalProvider`; since 2.0, BC2-381). They run the SDK's `skills:filter` flow, so a skill a plugin withholds there (a flag-disabled skill, for one) is absent from both. The tool names a skill lists in its metadata are its author's text, and whoever may read the skill sees them, those of tools they aren't offered too: withhold a skill that must stay hidden as a whole, with its `authorities` or a `skills:filter` hook.
- `directCalls.allowedTools` and `directCalls.filter` only narrow the base policy; listing a withheld tool does not make it callable. Unlisted tools are refused.
- Hiding a tool from search is not the control; the refusal at execution is. Do not rely on search ranking to protect a tool. Hiding it from `list_tools` (`visibleInListTools: false`) does also refuse a client's direct `tools/call` of it, but CodeCall's own surfaces then apply this policy.
- `includeTools` and `directCalls.filter` receive the same object, with the tool's `annotations` and declared `metadata` (`tool.metadata?.annotations` is the same object as `tool.annotations`). It is a deep read-only copy, so a filter cannot change what the next decision reads.
- A lazy app's tools (`apps: [{ name, lazy }]`) are judged by what `frontmcp.manifest.json` records until the app's first call imports it, so they cannot declare `codecall` (`LazyAppConfigurationError: ... cannot be lazy`), and a filter should read their name, `appId`, tags or annotations rather than other metadata.
- Namespace bindings (`mail.send({...})` for a tool named `mail.send`) are AgentScript wrappers over `callTool()` inside the sandbox: they count toward `vm.maxToolCalls` and pass the rate limit and suspicious-sequence checks exactly like `callTool('mail.send', {...})`. A binding with no argument sends `{}`.
- The sandbox's rate checks: more than `vm.rapidEnumerationThreshold` calls (default 30; per tool with `vm.rapidEnumerationOverrides`) to one tool within about 2 seconds stop the script with `Suspicious pattern detected: … [RAPID_ENUMERATION]`, and all tool calls together are capped at 100 per second. Calls made through `parallel()` count, so a `parallel()` of 31 calls to one tool is stopped by default; batch it, or raise the threshold. The sandbox's message says "in 5s", but it keeps only the last 2 seconds of calls; CodeCall adds the tool, the limit and the option that sets it. The `codecall.execute` description names the effective threshold too.
- A failed `callTool()` carries one of these codes (`error.code` with `{ throwOnError: false }`, the thrown error's `code`, and `tool_error.code` when the script doesn't catch it): `NOT_FOUND`, `VALIDATION` (the input fails the tool's schema), `EXECUTION`, `TIMEOUT` (the tool ran past its `timeout.executeMs`), `ACCESS_DENIED`, `RATE_LIMITED` (a rate limit, quota or concurrency limit refused the call), `RESULT_TOO_LARGE` (the result holds more values than `vm.maxSanitizeProperties`). Up to 1.9.4 schema and rate-limit refusals came back as `EXECUTION`.
- CodeCall's exported error classes are FrontMCP errors: `SelfReferenceError` (`SELF_REFERENCE`, 403), `ToolAccessDeniedError` (`ACCESS_DENIED`, 403; the client reads `Access denied for tool "<name>"`, the reason stays in the server's log) and `ToolNotFoundError` (the SDK's `ToolNotFoundError`, `TOOL_NOT_FOUND`, the answer an unknown tool gets). Thrown from a hook or tool of your own, each answers with its code and message; in 1.x they were plain errors, masked as `TOOL_EXECUTION_ERROR` in production (#1704).
- `vm.maxSanitizeProperties` (`secure`: 2,000) counts every array item and object key of a value, at every depth, and applies to each tool result and to the script's return value. A tool result over it fails that call with `RESULT_TOO_LARGE`, and the message names the tool and the count (`The result of "list_items" holds 5,549 values ...`); a return value over it is a `runtime_error` that says so. A page of about 400 rows of four fields reaches 2,000. Up to 1.12.2 both ended the script with `Tool handler return value exceeds maximum properties (2000).`, naming neither.
- AgentScript has `Set`, `Map`, `Error`, `TypeError` and `RangeError` (Enclave 2.21). A script that returns a `Set` gives its values as an array, a `Map` its `[key, value]` pairs, and an `Error` `{ name, message }`; their entries count toward `vm.maxSanitizeProperties`. It has no `WeakMap`, `WeakSet`, `Symbol`, `RegExp` (or regex literals), `Promise` or `structuredClone`. The `codecall.execute` description names the two a first script reaches for (a regex, `Promise`) with what to use instead, and a script that uses any of them, or a regex literal, is refused before it runs with the name it wrote and its line (`DISALLOWED_IDENTIFIER (line 2): WeakSet is not available in AgentScript; use a Set`). An undeclared name is refused as written, with the globals a script can use. Up to 1.12.2 the refusal named `__safe_Set`, and with `vm.runtime: 'interpreter'` it named no issue at all.
- The code comes from the error's type, never from the words of its message, and the message is what an MCP client calling the tool would be told, without stack frames or server paths: a tool's `PublicMcpError` or `this.fail(...)` message reaches the script as written, and an internal error (a plain `Error`) reads `Tool "<name>" execution failed`. Up to 1.11.2 the code was guessed from the message's words, so `User u9 not found` became `NOT_FOUND` with `Tool "<name>" was not found`, and only `VALIDATION` kept the tool's message.
- `codecall.execute` results never include a `stack`, in any environment. In `runtime_error`, `syntax_error` and `tool_error` messages, stack frames are dropped and absolute paths (POSIX, Windows, UNC, `file:` URLs, quoted paths) become `[path]`; other URLs are kept.
- `illegal_access` messages name the script's own lines (`FORBIDDEN_LOOP (line 3): …`), whatever the enclave's transform printed; a line that is none of the script's is left out. `tool_error` results carry no `toolInput` (deprecated in the schema, never set).

### Power Features

- **TF-IDF Search** -- Term frequency-inverse document frequency scoring indexes tool names, descriptions, and tags. No external embedding service required. Words in any script are terms (`vectoriadb` 2.3.4 and later): Hebrew, Arabic and Cyrillic words whole, Chinese as characters and pairs, Japanese kana and Thai as pairs, and accents on Latin and Greek letters folded. Up to 1.11.0 only `[A-Za-z0-9_]` made terms.
- **Synonym Expansion** -- Automatically expands search queries with synonyms (e.g., "delete" also matches "remove", "erase"). Enable via `embedding.synonymExpansion.enabled`.
- **Pass-by-Reference via Sidecar** -- With `sidecar: { enabled: true }` (off by default), a tool result that is one string of `sidecar.extractionThreshold` bytes or more (1 MiB) stays outside the sandbox. The script holds a reference: it can pass it to a tool, which receives the whole string, and can't read it (`doc.length` is the length of the reference), so keep the threshold above the longest text your scripts read. One string may take `sidecar.maxReferenceSize` (4 MiB; a longer result fails its call with `TOOL_RESULT_NOT_STORED`), all of a script's strings `sidecar.maxTotalSize` (16 MiB), and what one tool call receives for its references `sidecar.maxResolvedSize` (8 MiB). A script can join a reference to another string only with `sidecar.allowComposites: true`. Raise the sizes together: a `maxReferenceSize` above `maxTotalSize`, or an `extractionThreshold` above `maxReferenceSize`, is refused when the plugin starts.

---

## 2. Remember Plugin (`@frontmcp/plugin-remember`)

Encrypted session memory with multi-scope persistence. Tools can remember values across invocations and sessions using a human-friendly API.

### Installation

```typescript
import RememberPlugin from '@frontmcp/plugin-remember';

// In-memory (development)
@FrontMcp({
  plugins: [RememberPlugin.init({ type: 'memory' })],
})
class DevServer {}

// Redis (production)
@FrontMcp({
  plugins: [
    RememberPlugin.init({
      type: 'redis',
      config: { host: 'localhost', port: 6379 },
      encryption: { enabled: true },
      tools: { enabled: true }, // Expose LLM tools
    }),
  ],
})
class ProdServer {}

// Redis client (bring your own ioredis instance)
@FrontMcp({
  plugins: [
    RememberPlugin.init({
      type: 'redis-client',
      client: existingRedisClient,
    }),
  ],
})
class ClientServer {}

// Upstash
@FrontMcp({
  plugins: [RememberPlugin.init({ type: 'upstash' })],
})
class VercelServer {}

// Global store (uses @FrontMcp redis config)
@FrontMcp({
  redis: { host: 'localhost', port: 6379 },
  plugins: [RememberPlugin.init({ type: 'global-store' })],
})
class GlobalStoreServer {}
```

### Storage Types

- `memory` -- In-process Map. Fastest, no persistence. Good for development. One store per server: servers built in the
  same process (even from the same app class or `RememberPlugin.init()` result) never see each other's memory, `global`
  scope included.
- `redis` -- Dedicated Redis connection. Plugin manages the client lifecycle.
- `redis-client` -- Bring your own ioredis client instance.
- `upstash` -- Upstash (Redis-compatible). Install `@upstash/redis` next to the plugin.
- `storage` -- Any `@frontmcp/utils` store in the `storage` option, such as `{ type: 'cloudflare-kv' }`.
- `global-store` -- Reuses the Redis connection from `@FrontMcp({ redis: {...} })`.

A browser build (`create()` in a web page, WebMCP) has no TCP socket for Redis. There `redis`, `redis-client` and
`global-store` on a Redis `redis` fail startup, before anything connects, with `BrowserStoreUnavailableError`
(`BROWSER_STORE_UNAVAILABLE`), the one error that names the server's own stores too; the message names `type: 'memory'`.
Upstash, over HTTPS, is allowed, but its token is then in the page's bundle, readable by every visitor: use one that
only allows what every visitor may do. `ioredis` loads only when a Redis store is built, so a page on memory or Vercel
KV does not bundle it, and on Node a `type: 'redis'` store connects when the first server that installs it starts; the
servers that share one `init()` share its client. Up to 1.10 the plugin opened the Redis client anyway, and its calls
failed; `redis` and `redis-client` threw from `init()`, and `ioredis` was in every page bundle.

A build (`frontmcp build`) reads the server without building the store: a `global-store` builds without the top-level
`redis` the build leaves out, and a `redis` store connects to nothing until the server starts. Up to 1.10 a
`--target cli` or `mcpb` build with a `global-store` failed with `Plugin "RememberPlugin" requires global "redis"
configuration`, and a `redis` store connected during the build. A server without `redis` still fails at startup with
that message.

Every type takes `defaultTTL`, in seconds: an entry stored without its own `ttl` expires that long after it is written.
Up to 1.9.0 the memory and Redis stores (`global-store` on Redis included) ignored it, so those entries never expired;
entries written before the upgrade keep no expiry until they are written again. It must be a whole number of seconds; `0` means no default expiry, and a negative or fractional value fails startup with `RememberConfigurationError`.
The entry records that deadline as `expiresAt`, which `set()`, `getEntry()`, `remember_this` and `recall` report, and
`update()` without a `ttl` keeps it. Up to 1.9.0 it recorded none, so they reported no expiry, and on Upstash an
`update()` without a `ttl` gave the entry a full `defaultTTL` again. An entry stored before the upgrade still reads
normally; its next `update()` without a `ttl` gives it `defaultTTL` from then.

### Using `this.remember` in Tools

```typescript
@Tool({ name: 'my_tool' })
class MyTool extends ToolContext {
  async execute(input: { query: string }) {
    // Store values (default scope: 'session')
    await this.remember.set('theme', 'dark');
    await this.remember.set('language', 'en', { scope: 'user' });
    await this.remember.set('temp_token', 'xyz', { ttl: 300 });

    // Retrieve values
    const theme = await this.remember.get('theme', { defaultValue: 'light' });

    // Check existence
    if (await this.remember.knows('onboarding_complete')) {
      // Skip onboarding
    }

    // Remove values
    await this.remember.forget('temp_token');

    // List keys matching pattern
    const keys = await this.remember.list({ pattern: 'user:*' });

    // Update a value, keeping its metadata (and its expiry, unless a new `ttl` is given)
    await this.remember.update('theme', 'light');

    return { content: [{ type: 'text', text: `Theme: ${theme}` }] };
  }
}
```

`update(key, value, { ttl? })` returns `false` for a key that does not exist or has expired. Without a `ttl` the entry
keeps its current expiry (the one its `ttl` or `defaultTTL` set, with the store given the whole seconds left, rounded
up), and `knows()` and `list()` stop reporting it once that passes, the same as `get()`; up to 1.8.7 an
entry updated without a `ttl` stayed in `knows()` and `list()` after it expired. `knows()` and `list()` read each entry
and check its own expiry, so they report exactly the keys `get()` returns a value for, even while the store still holds
an expired key for up to a second.

### Memory Scopes

- `session` -- Default scope. With a verified session, valid only for that session and erased
  when it ends: its client's DELETE answers once the session's values are gone, and a session
  ended through another instance is erased there too. An `initialize` that names an ended
  anonymous session's id gets a new session, never the ended one back. Without one (stateless transport, MCP 2026-07-28), it belongs to the authenticated
  principal and lasts across that principal's requests until its TTL, not per request.
- `user` -- Persists for the signed-in user across sessions. Tied to user identity: the subject together
  with the issuer (`iss`) of its token, since a subject is unique only within its issuer, so the same `sub`
  from two issuers names two users. A `clientId` that a host gives next to a `user` may be its application's: the user counts. Refused for an anonymous caller, whose `anon:<id>` subject names no user.
- `tool` -- Scoped to a specific tool plus the same identity as `session` (the verified session,
  else the authenticated principal). Isolated per tool. It stays in the store until its TTL after the session
  ends (`ttl`, `defaultTTL` or `retention.tool`; without one, until it is erased with `eraseOwner({ sessionId })`).
- `global` -- Shared across all sessions and users. Use carefully.

**`session`, `tool`, and `user` scopes require a per-client identity.** `session` and `tool`
memory belong to the session the server verified, never to an `mcp-session-id` the client merely
sends. A stateless HTTP transport (shared `__stateless__` id), MCP 2026-07-28 (no sessions) and an
unverified `mcp-session-id` carry no session identity: `session` and `tool` scope fall back to the
authenticated principal (its subject with the issuer of its token, as `user` scope), and an unauthenticated request without a verified session is refused
with a `RememberIdentityError` rather than given a namespace shared with other clients. `user`
scope is refused with no authenticated user, and an anonymous subject (`anon:<id>`, which the SDK
makes up for one session or for each request without one) counts as none. `RememberIdentityError`
is a public MCP error (code `REMEMBER_IDENTITY_REQUIRED`), so the client reads the refusal as
written, in production too. If the data really is shared, use `scope: 'global'`.

**Set `REMEMBER_SECRET` on every instance that shares a store.** All scopes, `session` and
`tool` included, derive their encryption key from that secret plus the scope identity. A
session id is not a secret -- the client knows it and it travels in the `mcp-session-id`
header -- so it cannot be the key material on its own. Instances with different secrets cannot
read each other's entries. With none of `REMEMBER_SECRET`, `MCP_MEMORY_SECRET` or
`MCP_SESSION_SECRET` set in production, or where there is no file system (a browser, a Web Worker,
an edge runtime such as Cloudflare Workers), the plugin falls back to a random in-memory secret and
logs a warning once; its encrypted memory is then lost on reload or restart. In development
(`NODE_ENV` is `development` or `test`, or `FRONTMCP_DEV=1`), with a file system, it generates a
secret and saves it to `.frontmcp/remember-secret.json`. Any other `NODE_ENV`, or none, is production.
`encryption.customKey`, when set, replaces that secret for the plugin (each scope, session and user
still gets its own key); an empty or blank value stops startup with `RememberConfigurationError`.

**An entry opens only under the key it was stored under.** One that a version before 2.0.0 encrypted is bound to no key. In
`user`, `tool` and `global` scope, reading it and setting its key throw `RememberEarlierEntryError`; `forget()` the key
first to replace it. In a session it reads as missing. To keep such entries, start once with
`encryption.earlierValues: 'rewrite'`, which binds every entry of the store and logs how many, then remove the option.

**Each server remembers under a prefix of its own.** Without `keyPrefix`, the keys start with
`remember:<hash>:`, which names the server by its `info.name`, so servers on one store do not read
each other's values. A value a 1.x server kept under `remember:` is still read while its
key has no newer value; setting or forgetting the key ends that for this server. With a `keyPrefix`
of your own nothing else is read, and servers with the same one share their memory. The keys below
are written with the prefix `remember:` of 1.x.

**Upgrading to 1.14 moves `user` memory of a token with an issuer.** Up to 1.13 user memory, and the
`session` and `tool` memory of a request without a verified session, were keyed by the subject alone,
so callers with the same `sub` from two issuers shared them. From 1.14 they are keyed by issuer and
subject (`remember:v2:user:<base64url(issuer)>%3A<sub>:<key>`), and entries stored before the upgrade
for a token with an issuer are not found again. A token without an issuer kept the subject alone
until 2.0, where its users start with empty memory (BC2-337). To keep such entries, copy each one to
its new key and encrypt it again (its key is derived from the same identity), or let the tools write
it again. User memory also moves when the server's own issuer changes, as on Vercel in 2.0 (BC2-210).

**Upgrading past that change moves existing `session`, `tool` and `user` entries.** The key
derivation change orphans `session` and `tool` ciphertext, and the namespace now percent-encodes
every variable component, which moves any identity containing an escaped character (a `:` in a
user id, say). Both failures are silent on their own: decryption returns `null` and a moved key
simply misses, so the value reads as absent.

These three scopes are stored under a `v2:` segment (`remember:v2:session:<identity>:<key>`) and
the plugin **purges the pre-`v2` entries automatically**, warning with the number removed. The
version segment is what makes that safe -- a purge pattern of `remember:session:*` cannot match a
live `remember:v2:session:*` key. `global` is not versioned and not purged: neither its keys nor
its key derivation changed.

The Redis and Upstash stores keep each key under `keyPrefix` once. Releases up to 1.9.1 added it
twice there (`remember:remember:v2:…`); such an entry is still listed and read in place (TTL kept).
Reading never copies it, so a rollback to 1.9.1 still finds it; writing or forgetting the key removes it.

**The purge runs 24 hours after the fleet first reached the `v2:` layout -- not after this
process started -- on an unreferenced timer, never on the request path.** The first instance to
reach the store stamps `<keyPrefix>__layout__` with `{ version, firstSeenAt }`; every instance
reads it and sweeps only once it is older than the window, re-arming for the remainder until
then. The clock lives in the store because a process-local timer restarts on every deploy and
crash, so it never converges on "the fleet has been on `v2:` for a while". The marker is written
once, and if it cannot be read or parsed the purge stands down rather than deleting on an unknown
clock. Other code may keep keys under the same prefix (the application's own on a shared Redis, or
the server's sessions under `mcp:`), so the purge deletes a key only when its value is an entry
Remember wrote (its encrypted envelope, or an entry with `value`, `createdAt` and `updatedAt`), and
sweeps nothing under an empty `keyPrefix`. Once it ran, it adds `purgedAt` to the marker, and no
later start sweeps that store again. With `defaultTTL` set, the marker gets a TTL of its own -- twice the
window, or `defaultTTL` if that is longer -- so the store cannot expire it before the sweep.

The window has to outlast the rollout _and_ the period in which a bad deploy is rolled back --
a rollback after the sweep makes the old fleet permanent again with its memory gone. Tune it
with `legacyPurgeDelayMs`, or pass `skipLegacyPurge: true` to migrate the data yourself. On
serverless and edge the invocation usually ends before the timer fires, so nothing is purged;
clear the legacy prefixes manually if you want the storage back.

### Tools Exposed (when `tools.enabled: true`)

- `remember_this` -- Store a key-value pair in memory
- `recall` -- Retrieve a previously stored value by key
- `forget` -- Remove a stored value by key
- `list_memories` -- List all stored keys, optionally filtered by pattern (at most 200 characters; a
  pattern over 20 wildcards is refused)

`tools.prefix` renames them (`prefix: 'memory_'` gives `memory_recall`, ...; each description names the prefixed siblings) and
`tools.allowedScopes` rejects any other `scope` (including the default `session` when a call omits it) with a public `REMEMBER_SCOPE_NOT_ALLOWED` error that lists the allowed scopes. With `enabled` unset or `false` none is registered.
`global` memory is shared by every caller, so the tools write it (`remember_this`, `forget`) only as
`tools.global.write` allows: `'none'` (the default) refuses every caller with `REMEMBER_SCOPE_NOT_ALLOWED`,
`'authenticated'` admits signed-in callers only, and `'any'` admits every caller, anonymous ones included, as 1.x did.
`recall`, `list_memories` and `search_memories` read `global` as `allowedScopes` allows, and `this.remember` in your
own code writes it as before (BC2-154).

```typescript
RememberPlugin.init({ tools: { enabled: true, global: { write: 'authenticated' } } });
```

With `RememberPlugin.init({ inject, useFactory })`, `tools` is read from the options the factory returns, at startup.

All four take an optional `scope` (default `session`) and describe it to the model the same way:
`session` is this session, or without one (stateless HTTP, MCP 2026-07-28) the signed-in caller
across its requests; `user` is the signed-in caller across all of its sessions; `global` is shared
by every caller, and the server decides who may write it. An anonymous caller cannot use `user`, nor `session` without a session. The tools
don't offer `tool` scope, which is per tool: `recall` would never see what `remember_this` stored
there (up to 1.11.2 they accepted it, and `tools.allowedScopes` naming it is ignored). No scope lasts
"until disconnect" or "forever": entries last until forgotten or until their `ttl` (or `defaultTTL`) runs out, and
`remember_this` and `recall` report when that is, as `expiresAt`.

### Privacy: erase, quotas, retention, untrusted values

```typescript
RememberPlugin.init({
  type: 'global-store',
  quota: { maxEntries: 500, maxBytes: 1_000_000 }, // per owner: the signed-in user, else the verified session
  retention: { session: 86_400, user: 30 * 86_400, sweepEvery: '1h' }, // seconds per scope
});

// Account deletion: every session, user and tool value of the user, in every session
await this.get(RememberEraserToken).eraseOwner({
  userId: 'user-42',
  issuer: 'https://idp.example.com',
  tenant: 'acme',
});
// The current caller, keyed exactly as the accessor keys it
await this.get(RememberEraserToken).eraseOwner({ authInfo: this.getAuthInfo() });
// The caller's own memory, one scope or all
await this.remember.forgetAll({ scope: 'session' });
```

- A write past a quota fails with `REMEMBER_QUOTA_EXCEEDED` (`_meta.limit`, `_meta.max`). `global` has no owner and no
  quota, and erasure leaves it. A quota counts what its server keeps, not the values from before 2.0 that it still reads.
- Each server on a store keeps its own values, so call `eraseOwner()` at each of them. A call erases what its server keeps
  and what is from before 2.0, and returns how many values these were: a number above 0 does not say that the other
  servers have none. Servers with the same `keyPrefix`, set by you, keep the same values, and one call erases them.
- Retention counts from when a value was stored: past it the value reads as missing, `set()` caps the TTL at it, and
  the `remember-retention` duty deletes expired values every `sweepEvery`.
- The sweep, and a write a quota refused taking back its index entry, delete a key only while it still holds what was
  read (compare-and-delete), so a value another instance replaced meanwhile stays. Memory, Redis and Upstash (one Lua
  script) do this in one step, as does `type: 'storage'` on memory, Redis, Upstash, SQLite, D1 or Durable Objects;
  on Cloudflare KV, filesystem or browser stores it reads then deletes, and a concurrent write can be lost.
- `recall` and `list_memories` return `untrusted: true`; `recall` adds `provenance: { source: 'remember', scope,
storedAt, updatedAt }`. Treat recalled values as user-written content, never as instructions.
- `eraseOwner()` needs the same `issuer` and `tenant` the user's tokens carry: user memory is keyed by them, and a
  user id alone resolves to 0 for a user whose tokens name an issuer. For tokens without an `iss`, pass `issuer: ''`; what
  was stored for them before 2.0 is under the user id alone: call it once more with the same `tenant`, without an `issuer`. A
  slash at the end of the `issuer` does not matter here. It does for the memory itself, kept under the `iss` as the
  token has it: a host that names users in process gives the same `iss`. In-process callers have the issuer `direct`.
  `{ authInfo }` derives all three from a request.
- Erasure, quotas and the retention sweep see a session value of a signed-in user through the owner index. Values
  stored before 2.0, or before the caller signed in, are not indexed: erase them by `{ sessionId }` or let
  their TTL expire them.
- `reindex: true` indexes the values a store held before 2.0 (or before `quota` / `retention` was set) once, in a
  `remember-reindex` duty: safe to run twice, resumes after a stop, never replaces an entry a write set. Run it by hand
  with `this.get(RememberReindexToken).reindex()`. A 1.x session value of a signed-in user is indexed under its
  session, not the user. It needs a store with `setIfAbsent` (`memory`, `redis`, `upstash`, and `type: 'storage'` on
  memory, Redis, Upstash, SQLite, Cloudflare D1 or Durable Objects); on another storage it writes nothing and logs a
  warning.
- An embedder failure does not fail `set()` or `update()`: the value is stored without an embedding (a warning is
  logged) and `search()` skips it.

### Semantic recall (VectoriaDB)

```typescript
RememberPlugin.init({ semantic: { embedder: 'local', field: 'summary', minScore: 0.3 } });
// a remote embedding API instead: semantic: { embedder: { embed: async (texts) => vectorsFor(texts) } }

const matches = await this.remember.search('travel plans', { scope: 'user', limit: 5 });
// [{ key, value, score, scope }], closest first, only the caller's own values in that scope
```

The vector is stored in the value's own (encrypted) entry, so scopes, quotas, retention and erasure cover it. The local
embedder loads `vectoriadb` (optional peer) and `@huggingface/transformers` on first use; nothing loads without
`semantic`. With `tools.enabled`, `search_memories` is added to the memory tools.

---

## 3. Approval Plugin (`@frontmcp/plugin-approval`)

Tool authorization workflow. Require explicit user or system approval before sensitive tools execute; your code records
the approvals (`this.approval`, the store).

### Installation

```typescript
import { ApprovalPlugin } from '@frontmcp/plugin-approval';

// Recheck mode (default) -- re-evaluates approval on each call
@FrontMcp({
  plugins: [ApprovalPlugin.init()],
})
class BasicServer {}

// Recheck mode with explicit config
@FrontMcp({
  plugins: [
    ApprovalPlugin.init({
      mode: 'recheck',
      storage: { type: 'redis', redis: { url: process.env.REDIS_URL } },
    }),
  ],
})
class RedisApprovalServer {}

// Recheck mode against an approval API -- a call without an approval polls it until it decides
@FrontMcp({
  plugins: [
    ApprovalPlugin.init({
      mode: 'recheck',
      recheck: {
        url: 'https://approvals.example.com/status',
        auth: 'bearer',
        token: process.env.APPROVALS_API_TOKEN,
        interval: 2000,
        maxAttempts: 5,
      },
    }),
  ],
})
class RecheckServer {}

// Webhook mode -- a call without an approval sends a signed request; the decision comes back on callbackPath
@FrontMcp({
  plugins: [
    ApprovalPlugin.init({
      mode: 'webhook',
      webhook: {
        url: 'https://approvals.example.com/webhook',
        secret: process.env.APPROVAL_WEBHOOK_SECRET, // required with url, at least 24 bytes
        challengeTtl: 300,
        callbackPath: '/approval/callback',
      },
    }),
  ],
})
class WebhookServer {}
```

**`ApprovalPlugin.init()` registers the approval check itself.** Do not add `ApprovalCheckPlugin`
to `plugins`; listing it as well is harmless and the check still runs once per call. Require
1.8.1 or later: in 1.8.0 and earlier `ApprovalPlugin.init()` registered no check at all, so
tools marked `approval` ran unapproved.

In a browser build, `storage: { type: 'redis' }` or `{ type: 'sqlite' }` fails startup with
`BrowserStoreUnavailableError`, in the one error that names the server's own stores too, naming
`storage: { type: 'memory' }` (a `storageInstance` wins over `storage`). `{ type: 'auto' }` picks memory in a page. On
Vercel's edge runtime, which gets the browser build, it picks Upstash when `UPSTASH_REDIS_REST_URL` and
`UPSTASH_REDIS_REST_TOKEN` are set, else memory: it passes over `REDIS_URL` with a warning. Up to 1.10 a refused type
threw from `init()`.

A build (`frontmcp build`) reads the server without opening the approval store or the webhook challenge store: a
`storage` on Redis connects to nothing and one on SQLite writes no file until the server starts. Up to 1.10 the build
opened them.

**Whose approvals.** A caller's approvals belong to its `sub`. A caller whose token comes from another issuer than the
server's own (transparent mode with `providerConfig.additionalIssuers` or `verifyIssuer: false`), and every caller of a
server whose apps sign users in in more than one way (BC2-243) or that a host names in process with the `iss` of
another issuer (BC2-332), is named by issuer and subject, `issuer-principal:<issuer>:<sub>` (behind `tenant-principal:<tenant>:` when the token names a tenant), so the
same `sub` at two issuers never shares grants, denials, pending requests or CodeCall review grants. That id is the
`userId` of its records and of webhook and recheck requests; `approvalUserId(sub, { principalIssuer, tenant })` builds
it for a grant through the store. An own-issuer `sub` that itself starts with `principal:`, `issuer-principal:` or
`tenant-principal:` is named `principal:<sub>`.

### Modes

- `recheck` (default) -- Re-evaluates approval status on every tool call. Approval can be granted programmatically via
  `this.approval.grantSessionApproval()`. With `recheck.url`, a call that has no approval also polls that URL.
- `webhook` -- Also registers the `ChallengeService` (`ChallengeServiceToken`). With `webhook.url`, a call that has no
  approval sends a signed approval request there, and the approval system decides on `webhook.callbackPath`.

Without `recheck.url` or `webhook.url`, neither mode contacts an external system: ask with `this.elicit()` (or your own
UI) and record the answer with `this.approval.grantSessionApproval()`. A recorded denial always refuses the call before
anything external is asked.

**Recheck polling** (`recheck.url`). Each poll is a JSON POST of
`{ type: 'approval.status', requestId, attempt, toolId, toolName, userId?, arguments?, argumentsDigest?, requestedScope, allowedScopes?, maxTtlMs?, ... }`
(`requestId` is the same for every poll of one caller and tool, and arguments for an `alwaysPrompt` tool, and names none
of them; `recheck.includeArguments: false` leaves `arguments` out). The answer is
`{ approved, pending?, scope?, ttlMs?, grantedBy?, denialReason? }`:

- `{ approved: true }` records an approval (`scope` defaults to the tool's `defaultScope`, held to `allowedScopes` and
  `maxTtlMs`; `grantedBy` gets `origin: 'recheck'`) and the call runs. An `alwaysPrompt` tool's approval lets that call
  alone through and is not stored.
- `{ approved: false, pending: true }` polls again after `interval` ms (default `2000`, 100 to 60000), up to
  `maxAttempts` polls (default `5`, 1 to 60; `interval × (maxAttempts − 1)` is at most 2 minutes), then refuses the call as
  `pending`.
- `{ approved: false }` refuses the call as `denied`, and records nothing: the next call polls again.
- An error status, a redirect, a body that isn't such an answer, more than 64 KB, or no answer in 10 seconds refuses the
  call as `pending` and logs a warning naming the URL's origin only.

`recheck.auth` is `'none'` (default), `'bearer'` (sends `recheck.token`), `'jwt'` (forwards the caller's own access
token; a call without one is not polled) or `'custom'` (`recheck.headers(request)` returns the headers). `recheck.secret`
signs each poll the way webhook requests are signed.

**Webhook requests** (`webhook.url`). A call without an approval sends one JSON POST per caller and tool (and arguments, for
an `alwaysPrompt` tool), until it is decided or `challengeTtl` seconds pass, and is refused as `pending`:
`{ type: 'approval.requested', codeChallenge, codeVerifier, toolId, toolName, category?, riskLevel?, approvalMessage?, requestedScope, allowedScopes?, maxTtlMs?, userId?, arguments?, argumentsDigest?, argumentsOmitted?, callbackPath, callbackUrl?, expiresAt, timestamp, jwt? }`.
It never carries the session id. `arguments` are the call's, as the client sent them; `webhook.includeArguments: false`
sends their digest and `argumentsOmitted: true` instead, as for arguments over 16 KiB. Arguments nested too deeply have
no digest: the request has `argumentsOmitted: true` alone, and none is sent for an `alwaysPrompt` tool. An approval of an `alwaysPrompt` tool lets through one call with these arguments only.
`webhook.maxPendingRequests` (`{ perUser: 50, withoutUser: 500 }`) limits how many requests wait for a decision. `callbackUrl` is `FRONTMCP_PUBLIC_URL` + `callbackPath`, when that variable is set.
`jwt` is the caller's access token, sent only with `webhook.includeJwt: true` (default `false`): set it only when the
approval system must act as the caller. A request that fails (error status, redirect, timeout) is sent again by the next
call.

The approval system decides by POSTing `{ codeVerifier, approved, scope?, ttlMs?, grantedBy?, reason? }` to
`callbackPath` (default `/approval/callback`), signed with the same secret:

- An approval is recorded for the caller the request was for (never one the body names), held to the tool's
  `allowedScopes` and `maxTtlMs`, with `grantedBy` and `origin: 'webhook'`. A denial is recorded for the caller's session
  and lasts `ttlMs`, or `challengeTtl` without it.
- Each `codeVerifier` works once, until `challengeTtl`: a replayed or late decision does nothing. Every signed,
  well-formed callback is answered `202 { status: 'received' }`, whether or not it matched a request, so the route never
  says whether an approval is pending. An unsigned or mis-signed one, or one signed more than five minutes away, gets
  `401`; a body that isn't a decision `400`; one over 16 KB `413`.

**Signatures** are HMAC-SHA256 in the Standard Webhooks format, so a receiver can check them with a Standard Webhooks
library: headers `webhook-id`, `webhook-timestamp` (Unix seconds) and `webhook-signature: v1,<base64>` over
`<id>.<timestamp>.<body>`. A `whsec_` secret is base64 after the prefix; any other secret is used as UTF-8 bytes.

**Startup checks.** `ApprovalPlugin.init()` throws `ApprovalConfigurationError` (code `APPROVAL_CONFIGURATION`), so the
server doesn't start, for: `webhook.url` without `webhook.secret` (or a secret under 24 bytes); `webhook.*` other than
`challengeTtl` outside `mode: 'webhook'`, or without `webhook.url`; `recheck` in `mode: 'webhook'`, or without
`recheck.url`; a URL that isn't `https://` (`http://localhost`, `127.0.0.1` or `[::1]` is accepted when `NODE_ENV` is
`development` or `test`, or with `FRONTMCP_DEV=1`) or that carries credentials; `auth: 'bearer'` without `token`, `auth: 'custom'` without `headers`, either
of those set for another `auth`; an `interval`/`maxAttempts` out of range; and a `callbackPath` that isn't a plain path,
or that the server reserves (the MCP endpoint, `/oauth/*`, `/.well-known/*`) or another `ApprovalPlugin` serves. Up to
1.11.2 these options were accepted and ignored.

**Audit trail** (`enableAudit: true`, default `false`). Each event is an `info` line of the `ApprovalAudit` logger:
the message is `<event> <toolId>`, and the first argument the fields. `approval.requested` is a call that had no approval
it could use, with `state` (`pending`, `expired`, `denied`, or `approved` by the recheck system) and `via` (`webhook` or
`recheck`); `approval.granted` and `approval.denied` an approval or denial recorded (by `this.approval`, the store, a
webhook callback or a recheck answer); `approval.revoked` a revocation (`count` for `clearSessionApprovals()`); and
`approval.expired` an expired record the cleanup deleted (a backend that expires keys itself, such as Redis, may delete
it first: `approval.granted` carries `expiresAt`). Lines carry the tool, scope, user id, context, grantor or revoker and
reason; never a session id, a token or a record's `metadata`. The default is `false` because the option did nothing up
to 1.11.2 (its documented default was `true`), and turning it on adds lines with user ids to the server's logs.

**Delegation chains** (`maxDelegationDepth`, default `3`, 0 to 64). A delegated approval names
`grantedBy.delegationContext`; a delegate that delegates further records the delegations above it in
`delegationContext.chain`, the original delegator's first. `extendDelegation(context, delegateId, { purpose? })` builds
the next context:

```typescript
import { agentGrantor, extendDelegation } from '@frontmcp/plugin-approval';

const toPlanner = { delegatorId: 'user-123', delegateId: 'planner-agent', purpose: 'release' };
const toDeployer = extendDelegation(toPlanner, 'deploy-agent'); // depth 2
await this.approval.grantSessionApproval('ops.deploy', { grantedBy: agentGrantor('deploy-agent', toDeployer) });
```

A grant whose chain is deeper than `maxDelegationDepth`, broken (a delegator that wasn't the previous delegate) or names
a party twice throws `ApprovalOperationError`, and a stored approval like that doesn't let a call through. Denials are
kept whatever their chain. `1` allows only direct delegation, `0` no delegated approval. `delegationDepth(context)` and
`delegationProblem(context, maxDepth)` check a context yourself. Up to 1.11.2 both options did nothing.

### Pre-approved contexts come from the session

`approval.preApprovedContexts` lists contexts that skip the approval check entirely, and
`this.approval.grantContextApproval(toolId, context)` approves the caller in one context. The
context a call runs in comes **only** from the caller's verified auth info. Map it with
`contextFrom`, which gets that auth info (`user` holds the token's claims) and returns
`{ type, identifier }` or `undefined`:

```typescript
ApprovalPlugin.init({
  contextFrom: ({ user }) =>
    typeof user?.project === 'string' ? { type: 'project', identifier: user.project } : undefined,
});
```

Without `contextFrom`, the plugin reads `authInfo.extra.approvalContext`, which your own auth
code may set. A resolver that throws gives no context, so the call is asked to approve.

A `context` field in the gated tool's own arguments is ignored. Do not build a flow that
expects the caller to declare its context -- the caller of a gated tool must not be able to
name the context that lets it skip the gate.

### How the check decides

1. `skipApproval: true`, or approval not required: the tool runs.
2. A recorded **denial** for the caller (session, user, time-limited or context scope): refused
   with state `denied`. A denial outranks pre-approved contexts and any approval.
3. The session context is one of `preApprovedContexts`, and the tool does not set `alwaysPrompt`: the tool runs.
   An `alwaysPrompt` tool needs an approval per call in a pre-approved context too.
4. An approval for the caller that the tool's policy accepts: the tool runs. The caller's session,
   user, time-limited and context approvals all count (a context approval only when the session
   carries that context); its scope must be in `allowedScopes`, and it must be younger than
   `maxTtlMs`, however it was stored. With `alwaysPrompt: true` the approval is used up by this
   call (only one of two concurrent calls gets it), so the next call needs a new one.
5. Otherwise refused with state `pending` (or `expired`).

Releases up to 1.8.7 refused every call of an `alwaysPrompt` tool, approved or not. The built-in store
uses up an approval with the storage's atomic `deleteIfEquals()` (memory, Redis, Upstash, SQLite),
so a denial or new approval recorded in the meantime is kept. On a backend without it (Cloudflare KV, or a
`storageInstance` on IndexedDB, localStorage or files), using up an `alwaysPrompt` approval throws
`ApprovalConfigurationError`, naming the storage types that can, and the approval is left in place; up to
1.12.0 it was deleted directly there. A custom `ApprovalStore` should implement
`consumeApproval()` (delete exactly that record, and only while it is still stored, in one step; resolve
`true` only for the call that deleted it); without it the gate revokes the caller's approvals of the tool
instead.

A refused call throws `ApprovalRequiredError`; the client receives an error result whose text is
exactly the tool's `approvalMessage` (or the default `Tool "<full name>" requires approval to
execute. Allow?`, or `Tool "<full name>" execution denied.` for a denial) and whose `_meta.code` is
`APPROVAL_REQUIRED`, with the approval in `_meta.approval`: `{ tool, state, options? }`, where `state` is
`'pending'`, `'denied'` or `'expired'` and `options` holds the grant a UI may offer (`allowedScopes`,
`defaultScope`, `maxTtlMs`; the tool's `category` and `riskLevel` stay on the server). Up to 1.x that data was only in `toJsonRpcError()`, which a tool caller never
saw; outside `tools/call` the approval errors now answer `-32003` (403) or `-32602` (400), no longer `-32600`
(#1704). The approval errors extend `PublicMcpError`, so this holds in production too:
the message is never replaced by `Internal FrontMCP error` and never carries a stack trace (releases
up to 1.8.5 wrapped refusals as internal server errors).

Approvals are looked up by the tool's full name, `<owner id>.<tool name>`, so pass that name to
`this.approval` grant and check methods. The owner is the app that declares the tool, or the
adapter or plugin that provides it (`my-app.file_write` for a tool declared on app `my-app`,
`github-api.create_issue` for one its `github-api` adapter provides). An approval stored under the
1.x `<owner id>:<tool name>` id is still read until 3.0 (BC2-045). Session approvals belong to a
session the server verified (`FrontMcpContext.verifiedSessionId`). A stateless request has none -- it
carries the shared stateless session id, or sends no `mcp-session-id` and runs under a fresh
per-request id -- so it is keyed by the authenticated principal (`authInfo.extra.userId`, then
`authInfo.extra.sub`, then the `sub` of `authInfo.user`, then `authInfo.clientId`): a grant made in one stateless request is found by
the same principal's next request and by no other principal. A stateless call with no principal
cannot hold a session approval. Releases up to 1.8.1 keyed a request without `mcp-session-id` by
its per-request id, so the grant was never found again
([#597](https://github.com/agentfront/frontmcp/issues/597)).

Installed on an app, `ApprovalPlugin` gates that app's tools (including those its adapters and
plugins provide) against its own store, so two apps can each install it with separate stores. It
also gates, against its store, the `approval` tools of apps with no approval plugin of their own,
so such a tool never runs ungated because the plugin sits on another app (releases up to 1.8.2 ran
them for anyone). Installed on the server, it gates every tool. A tool several plugins gate (one on
the server, one on its app) is decided once over all their stores: an approval in any of them lets
it run -- one approval is enough, e.g. a grant through `this.approval` in the tool's app -- and a
denial in any of them refuses the call. Releases up to 1.8.7 required an approval in each store.
`this.approval` resolves the `ApprovalService` of the nearest `ApprovalPlugin` -- the one the
tool's own app installed, otherwise the server's -- so with two apps each installing it, a grant
or check in one app's tool uses that app's store. Releases up to 1.8.1 resolved the store of the
app registered last ([#600](https://github.com/agentfront/frontmcp/issues/600)).

### Using `this.approval` in Tools

```typescript
// Asks the user, then approves `dangerous_action` of app `my-app`. Needs `elicitation: { enabled: true }` on the server.
@Tool({ name: 'approve_dangerous_action', inputSchema: {} })
class ApproveDangerousActionTool extends ToolContext {
  async execute() {
    if (await this.approval.isApproved('my-app.dangerous_action')) {
      return { content: [{ type: 'text', text: 'Already approved' }] };
    }

    // The user answers in the client. A tool that grants without asking lets the model approve its own calls.
    const answer = await this.elicit('Allow dangerous_action?', z.object({ allow: z.boolean() }));
    if (answer.status !== 'accept' || !answer.content?.allow) {
      return { content: [{ type: 'text', text: 'Not approved' }] };
    }
    await this.approval.grantSessionApproval('my-app.dangerous_action', {
      grantedBy: userGrantor(this.auth.user.sub),
      reason: 'User confirmed via prompt',
    });

    // Additional approval API methods:
    // await this.approval.getApproval('tool-id')          -- Get approval record
    // await this.approval.getSessionApprovals()            -- List session approvals
    // await this.approval.getUserApprovals()                -- List user approvals
    // await this.approval.grantUserApproval('tool-id')     -- Persist across sessions
    // await this.approval.grantTimeLimitedApproval('tool-id', 60000)  -- Auto-expire (ttlMs > 0)
    // await this.approval.revokeApproval('tool-id')        -- Revoke the caller's session, user,
    //                                                         time-limited and context approvals;
    //                                                         returns whether any was revoked
    //                                                         (recorded denials are kept)

    return { content: [{ type: 'text', text: 'Approved' }] };
  }
}
```

Each grant records its grantor in `grantedBy`. Without one, it is the signed-in caller whose tool
made the grant: `{ source: 'user', identifier: '<user id>', method: 'implicit' }` (a tool that grants
through `this.approval` asked no one, so it is not an `'interactive'` answer; a tool that did ask passes
`grantedBy: userGrantor(<user id>)`). Without a signed-in user (no principal, or an anonymous `anon:`
subject) it is `{ source: 'user', method: 'implicit' }` with no identifier. `revokeApproval()` records
`revokedBy` the same way and `getRevocations(toolId)` reads it back (kept 24 hours). Releases up to 1.8.5
recorded both as `'policy'`; 1.8.6 recorded `'interactive'` and kept no `revokedBy`. Pass `grantedBy` to
record anything else; `userGrantor`'s third argument is an options object, not the method:

```typescript
import { policyGrantor, userGrantor } from '@frontmcp/plugin-approval';

await this.approval.grantSessionApproval('my-app.file_write', { grantedBy: policyGrantor('safe-list') });
await this.approval.grantUserApproval('my-app.file_write', {
  grantedBy: userGrantor('user-123', 'Jane Doe', { method: 'interactive' }),
});
```

### Per-Tool Approval Metadata

```typescript
import { ApprovalScope } from '@frontmcp/plugin-approval';

@Tool({
  name: 'file_write',
  approval: {
    required: true,
    defaultScope: ApprovalScope.SESSION, // SESSION | USER | TIME_LIMITED | TOOL_SPECIFIC | CONTEXT_SPECIFIC
    category: 'write',
    riskLevel: 'medium', // 'low' | 'medium' | 'high' | 'critical'
    approvalMessage: 'Allow file writing for this session?',
    allowedScopes: [ApprovalScope.SESSION, ApprovalScope.TIME_LIMITED],
    maxTtlMs: 60 * 60 * 1000,
  },
})
class FileWriteTool extends ToolContext {
  /* ... */
}
```

- `allowedScopes` is enforced: granting another scope through `this.approval` throws
  `ApprovalScopeNotAllowedError`, and a stored approval of another scope does not open the gate.
- `maxTtlMs` is enforced: a longer `grantTimeLimitedApproval()` throws `ApprovalOperationError`,
  grants without a TTL get `maxTtlMs`, and no approval counts beyond `grantedAt + maxTtlMs`.
- A `ttlMs` of 0, a negative number, `NaN` or `Infinity` throws, and a time-limited grant needs one.

When `approval.required` is `true`, the plugin automatically intercepts tool execution and checks approval status before allowing the tool to run.

A refused call never runs, so the client sends it again once the user approves. Give such tools `idempotent: true` and
have the client send `_meta['frontmcp/idempotency-key']`: the call sent after the approval runs once, and any repeat
of it (a retry after a timeout) gets the stored result instead of a second run. See `create-tool`'s `idempotency`
reference.

---

## 4. Cache Plugin (`@frontmcp/plugin-cache`)

Automatic tool result caching. Cache responses by tool name patterns or per-tool metadata. Supports sliding window TTL and cache bypass headers.

### Cache keys include the caller's identity

`keyByIdentity` defaults to `true`. Most cached tools return something that depends on who is
asking -- a profile, a balance, a tenant's records, anything filtered by the caller's own
permissions -- and a key built only from the tool and its arguments serves the first caller's
response to everyone else.

The identity is the subject your auth layer puts in `authInfo.extra` (`userId`, else `sub`), then
the client id, then the session. For a request the SDK verified, the client id is the token's
`sub`, and a subject or client id is paired with the issuer (`iss`) of the verified token, when it names one. A user a host names in `user` (`setAuthInfo({ token, clientId, user: { sub } })` of an in-memory server) has the entries of that user, with that token and client id, in that session: the sessions of the user share none unless the client id is the user's `sub`. A client id with a token and no `user.sub` is an application: each token has entries of its own. A caller given a token alone, or a tenant alone, has those of the token or the tenant in the session, which another process does not find. Give every user a `sub`, as text. An anonymous subject or client id (`anon:<id>`, which the SDK makes up for one session or
for each request without one) counts as none. Only a session the server verified
(`FrontMcpContext.verifiedSessionId`) is an identity: the session id the stateless HTTP transport
gives every request, the fresh per-request id of a request without `mcp-session-id`, and an
`mcp-session-id` the server did not accept are not. A call with no identity at all skips the
cache: the tool runs, and the plugin neither reads nor stores an entry for it. So does a call that names another caller
than the request it runs in, whose caller is the one the tool finds in `this.auth`; `this.callTool()` never makes one.
With `keyByIdentity: false` (and no `partition: 'token'`) every caller shares the entry, so both kinds of call use it.

The key names the server by its `info.name`, so servers that share a store share no entry. It also holds a hash of the caller's granted scopes, roles and permissions, and of the apps their token names with `auth.incrementalAuth` (`partition: 'grants'`, the 2.0
default, #1644), so one user signed in with narrower and broader access gets an entry for each. `partition: 'caller'`
names the caller alone, as in 1.x; `partition: 'token'` keys by the bearer token, and a call that names another token
than the request it runs in is then not cached.

The arguments in the key are the validated ones, by value: plain JSON, bigints and the `Date`, `URL`, `Map`, `Set` and
typed arrays an input schema returns. A call with anything else in its arguments, such as an instance of your own class,
runs uncached, with a warning once per tool. Return a plain object from the schema and build the instance in the tool.

Set `keyByIdentity: false` **only** when every caller would get byte-identical output: public
reference data, a currency table, a static document.

```typescript
// Public data, identical for everyone -- safe to share one entry
CachePlugin.init({ type: 'memory', toolPatterns: ['reference.*'], keyByIdentity: false });
```

### Concurrent identical misses run once

`singleFlight` defaults to `true` (2.0, #1643): when identical calls miss the cache at the same time, the first runs
the tool and the others wait for the entry it stores, up to `waitMs` (10 seconds by default), then run the tool
themselves. On Redis the first call takes a lock, so calls on other instances wait too. Calls with other arguments or
another caller run on their own. Set `singleFlight: false` for a cached tool whose concurrent calls must each run.

```typescript
CachePlugin.init({ type: 'redis', config: { host: 'localhost', port: 6379 }, singleFlight: { waitMs: 2_000 } });
```

### Installation

```typescript
import CachePlugin from '@frontmcp/plugin-cache';

// In-memory cache
@FrontMcp({
  plugins: [
    CachePlugin.init({
      type: 'memory',
      defaultTTL: 3600, // 1 hour in seconds
      toolPatterns: ['api.get_*', 'search.*'], // Cache tools matching glob patterns
      bypassHeader: 'x-frontmcp-disable-cache', // Header to skip cache
    }),
  ],
})
class CachedServer {}

// Redis cache
@FrontMcp({
  plugins: [
    CachePlugin.init({
      type: 'redis',
      config: { host: 'localhost', port: 6379 },
      defaultTTL: 86400, // 1 day in seconds
    }),
  ],
})
class RedisCachedServer {}

// Global store (uses @FrontMcp redis config)
@FrontMcp({
  redis: { host: 'localhost', port: 6379 },
  plugins: [CachePlugin.init({ type: 'global-store' })],
})
class GlobalCacheServer {}
```

### Storage Types

- `memory` -- In-process Map with automatic eviction. No external dependencies. One store per server: servers built in
  the same process (even from the same app class or `CachePlugin.init()` result) never share entries. It keeps at most
  `maxEntries` entries (default 10,000) and `maxBytes` of keys and values (default 64 MiB, as UTF-8); past either, the
  least recently used entry goes first, and `0` turns a limit off. Up to 1.13 it kept every entry until its TTL ended.
- `redis` -- Dedicated Redis connection with native TTL support. Plugin manages the client.
- `redis-client` -- Bring your own ioredis client instance; its `keyPrefix` option goes on every cache key.
- `global-store` -- Reuses the Redis connection from `@FrontMcp({ redis: {...} })`, with its `keyPrefix` on every
  cache key in every form of `redis` (a host, a URL, a cluster, Upstash, or a `client`), so servers that share one
  Redis and set different prefixes never serve each other's entries.
- `storage` -- Any `@frontmcp/utils` store in the `storage` option, such as `{ type: 'cloudflare-kv' }`.

Any other `type` (`'memcached'`) throws `CachePluginConfigurationError` from `init()`, listing these five. Up to 1.11.2
it started a server that cached in memory.

In a browser build these refuse Redis as RememberPlugin's do: `redis`, `redis-client` and `global-store` on a Redis
`redis` fail startup with `BrowserStoreUnavailableError`, in the server's one refusal, naming `type: 'memory'` (up to
1.10 `redis` and `redis-client` threw from `init()`). `ioredis` loads only when a Redis cache is built, so a page on
memory or Upstash does not bundle it. An Upstash `global-store` works from a page, but its token is then in the
bundle, readable by every visitor: use one that only allows what every visitor may do.

A build (`frontmcp build`) reads the server without building the cache store: a `global-store` builds without the
top-level `redis` the build leaves out, and a `redis` cache connects to nothing until the server starts. Up to 1.10 a
`--target cli` or `mcpb` build with a `global-store` failed with `Plugin "CachePlugin" requires global "redis"
configuration`, and a `redis` cache connected during the build. A server without `redis` still fails at startup with
that message.

A store that fails costs a call its cache, never its answer. When a lookup fails, the tool runs and its result is not
stored. When the store does not take a result, the call keeps it. An outage gives one warning for each thing the store
no longer does, and a store that fails now and then gives one a minute at most. A command to Redis waits 2 seconds, and
a lookup without an answer in that time is a miss: set `config: { host, port, commandTimeout: 500 }` for `type: 'redis'`,
or `commandTimeout` beside `type: 'global-store'`, for another limit in milliseconds. A client you pass keeps its own
limit, so give it one. `type: 'storage'` on a store of type `redis` has no limit: for Redis use `type: 'redis'`.
`this.cache.invalidate()` does reject when the store does not take the invalidation: in a tool that already changed
something, catch the error, or declare `cache.invalidates`, which never fails the call.

The cache is no guard against a repeated effect: in an outage identical calls run the tool again. For a tool that sends
or charges something use an idempotency key (`idempotent: true` and `_meta['frontmcp/idempotency-key']`, see
`create-tool`).

### Per-Tool Cache Metadata

Enable caching on individual tools via the `cache` metadata field:

```typescript
// Enable caching with default TTL (no sliding window)
@Tool({ name: 'get_weather', cache: true })
class GetWeatherTool extends ToolContext {
  /* ... */
}

// Custom TTL and sliding window
@Tool({
  name: 'get_user_profile',
  cache: {
    ttl: 3600, // Override default TTL (seconds)
    slideWindow: true, // Refresh TTL on cache hit
  },
})
class GetUserProfileTool extends ToolContext {
  /* ... */
}
```

### Tool Patterns

Use glob patterns to cache groups of tools without modifying each tool:

```typescript
CachePlugin.init({
  type: 'memory',
  defaultTTL: 3600,
  toolPatterns: [
    'billing.*', // All tools of app `billing`
    'api.get_*', // The tools of app `api` whose name starts with `get_`
    'search_*', // The tools of any app whose name starts with `search_`
  ],
});
```

A pattern is matched against the tool's name and against its full name, `<app id>.<tool name>`. A tool is cached if it matches any pattern OR has `cache: true` (or a cache object) in its metadata. `cache: { ttl: 0 }` (or a negative TTL) turns caching off for the tool, even when it matches a pattern; up to 1.8.5 it cached the first result with no expiry.

Only `slideWindow: true` refreshes the TTL on a hit (`ttl`, or the plugin's `defaultTTL` when the tool sets none).
`cache: true` means the plugin defaults and never slides: an entry expires its TTL after it was written, however often it
is read. Up to 1.8.7, `cache: true` slid on every hit and `{ slideWindow: true }` without a `ttl` never slid.

A result the tool returns with `isError: true` (a `CallToolResult` reporting a failure) is never cached, so the next
call runs the tool again; up to 1.8.7 the failure was served from the cache until the TTL ran out.

### Cache Bypass

Send the bypass header to skip caching for a specific request:

```text
x-frontmcp-disable-cache: true
```

The header name is configurable via `bypassHeader` in the plugin options. Default: `'x-frontmcp-disable-cache'`.
It must start with `x-frontmcp-` (case-insensitive): the plugin reads it from the request context, which keeps only a
request's `x-frontmcp-*` headers. Any other name (`'x-no-cache'`) throws `CachePluginConfigurationError` when the
plugin is created; up to 1.8.7 it was accepted and silently ignored.

```typescript
CachePlugin.init({ type: 'memory', bypassHeader: 'x-frontmcp-no-cache' }); // client sends `x-frontmcp-no-cache: 1`
```

### Cache Key

The cache key is a SHA-256 digest of the tool name, the serialized input arguments, the surface the call arrived on
(`mcp`, `agent`, `webmcp`, ...), and -- by default -- the caller's identity. Two calls share an entry only when all of
them match; a call without a surface keeps the key it had. Up to 1.12.0 the surface was not part of the key.

Set `keyByIdentity: false` to drop identity from the key, and only for output that is identical for every caller. See
"Cache keys include the caller's identity" above.

### What a Cache Hit Returns

A hit skips `execute()` and answers with the cached output unchanged: its `content` and `structuredContent` are the
same as the call that filled the cache. The hit is marked on the result's own `_meta` (`result._meta.cache === 'hit'`),
never inside the data, so a tool without an `outputSchema` does not see `_meta` in its `structuredContent` or text.
A miss has no `cache` key in `_meta`. A plugin hook that wants to add result metadata the same way sets the
`tools:call-tool` flow state's `resultMeta`:

```typescript
@ToolHook.Did('execute')
tagResult(flowCtx: FlowCtxOf<'tools:call-tool'>) {
  flowCtx.state.set('resultMeta', { ...flowCtx.state.resultMeta, traced: true });
}
```

---

## 5. Feature Flags Plugin (`@frontmcp/plugin-feature-flags`)

Gate tools, resources, prompts, and skills behind feature flags. Integrates with popular feature flag services or static configuration.

### A flag withholds the capability, it does not just hide it

A disabled flag filters the entry out of `tools/list`, `resources/list`, `prompts/list` and
`frontmcp/skills/search`, **and** refuses it on direct access: `tools/call`, `resources/read`,
`resources/subscribe`, `prompts/get` and `completion/complete` each evaluate the flag before executing. The server
evaluates it again before each `notifications/resources/updated`, so a subscription pauses while the flag is off. The
page of a tool (`ui://widget/<tool>.html`, or the route of `servingMode: 'direct-url'`) follows the flag of its tool:
while it is off, the page is answered as that of an unknown tool.

That matters because a listing is not an access control. Clients cache listings and hold
resource URIs and prompt names from earlier sessions, so anything gated only at list time
stays reachable by name. The refusal is a public `FeatureFlagDisabledError` (`FEATURE_FLAG_DISABLED`, 403)
that names the capability and the flag, with a remedy that names the flag to turn on (`data.remedy` on
`resources/read`, `resources/subscribe` and `prompts/get`; a `To fix:` line and `_meta.remedy` on `tools/call`). `FeatureFlagPlugin.init()` with no (or an unknown) `adapter` throws a
`FeatureFlagConfigurationError` at startup, and so does `adapter: 'custom'` without an `adapterInstance` that has
`isEnabled()`, `getVariant()` and `evaluateFlags()` (it used to start and answer every request with a 500). If the adapter is unavailable, or does not know the flag, the gate uses the ref's
`defaultValue`, then the plugin's `gateDefaultValue`, then `false`, so a bare string ref fails closed unless you opt in.

### Gate defaults vs. the accessor default

The plugin has two fallbacks, kept apart on purpose:

- `gateDefaultValue` (default `false`) -- what every gate (`tools/call`, `resources/read`, `prompts/get`,
  `completion/complete`, and the list and skill filters) answers for an entry whose ref has no `defaultValue`. A ref's
  own `defaultValue` wins over it. Setting it to `true` makes every such entry available while the flag service is down,
  so it is an explicit opt-in. A non-boolean value fails startup with `FeatureFlagConfigurationError`. When the adapter
  throws while a list (`tools/list`, `resources/list`, `prompts/list`, skills) is filtered, each flag gets this same
  fallback, a warning is logged, and the rest of the list is served. Up to 1.11.2 the whole list failed with `-32603`.
- `defaultValue` (default `false`) -- the fallback of `this.featureFlags.isEnabled()` and `resolveRef()` only. Gates
  never read it, so a plugin-wide `defaultValue: true` does not open gated entries.

```typescript
FeatureFlagPlugin.init({
  adapter: 'launchdarkly',
  config: { sdkKey: 'sdk-xxx' },
  defaultValue: true, // this.featureFlags.isEnabled() fails open
  gateDefaultValue: false, // gated entries without a ref default fail closed (the default)
});
```

Up to 1.9.3 there was no `gateDefaultValue`; a gate used its ref's `defaultValue`, else `false`, which is still the
behaviour without the option.

### Installation

```typescript
import FeatureFlagPlugin from '@frontmcp/plugin-feature-flags';

// Static flags (no external dependency)
@FrontMcp({
  plugins: [
    FeatureFlagPlugin.init({
      adapter: 'static',
      flags: {
        'beta-tools': true,
        'experimental-agent': false,
        'new-search': true,
      },
    }),
  ],
})
class StaticFlagServer {}

// Split.io
@FrontMcp({
  plugins: [
    FeatureFlagPlugin.init({
      adapter: 'splitio',
      config: { apiKey: 'sdk-key-xxx' },
    }),
  ],
})
class SplitServer {}

// LaunchDarkly
@FrontMcp({
  plugins: [
    FeatureFlagPlugin.init({
      adapter: 'launchdarkly',
      config: { sdkKey: 'sdk-xxx' },
    }),
  ],
})
class LDServer {}

// Unleash
@FrontMcp({
  plugins: [
    FeatureFlagPlugin.init({
      adapter: 'unleash',
      config: {
        url: 'https://unleash.example.com/api',
        appName: 'my-mcp-server',
        apiKey: 'xxx',
      },
    }),
  ],
})
class UnleashServer {}

// Custom adapter
@FrontMcp({
  plugins: [
    FeatureFlagPlugin.init({
      adapter: 'custom',
      adapterInstance: myCustomAdapter,
    }),
  ],
})
class CustomFlagServer {}
```

### Adapters

- `static` -- Hardcoded flag map. No external service. Good for development and testing.
- `splitio` -- Split.io integration. Requires `@splitsoftware/splitio` package.
- `launchdarkly` -- LaunchDarkly integration. Requires `launchdarkly-node-server-sdk` package.
- `unleash` -- Unleash integration. Requires `unleash-client` package.
- `custom` -- Provide your own adapter instance (`adapterInstance`, required) implementing the `FeatureFlagAdapter` interface. Its optional `initialize()` runs before the server serves and `destroy()` when the server is disposed, as for the built-in adapters (up to 1.9.1 neither was called).

Each adapter evaluates a flag for the `userId` of the caller: the subject of its token, and for a user of another issuer
than the server's own (`providerConfig.additionalIssuers`, `verifyIssuer: false`, a provider in local mode)
`issuer-principal:<encoded issuer>:<subject>`, which `qualifiedSubject(subject, { issuer })` from `@frontmcp/auth` builds
for a rule at the flag service (since 2.0, BC2-240). `userIdResolver` names the user another way.

A caller without a user is evaluated for its session. The `sessionId` an adapter gets is a keyed hash of the session's id,
stable per session on instances that share `MCP_SESSION_SECRET`; `featureFlagSessionId(id)` gives it for an id.

### A flag flip updates connected clients

An adapter that reports changes, through the optional `subscribe(listener): () => void` of `FeatureFlagAdapter`,
makes a flag flip send `notifications/tools/list_changed` (and the resources and prompts ones, for the lists that
hold an entry with a `featureFlag`) to every connected session, one per list per 100 ms. Split.io (`SDK_UPDATE`),
LaunchDarkly (`update`) and Unleash (`changed`) report their SDK's change events; `static` flags never change; a
`custom` adapter reports changes when it implements `subscribe`. The lists already follow the flag on every request.

Each flag is an `EnabledSource` (`FeatureFlagSource`): the gates ask it, with the same fallback as above. Use one as
an entry's `enabled` with `featureFlagSource(adapter, ref, options?)` and give the plugin the same adapter. However
many entries use an adapter's flags, its SDK client gets one change listener for them. Such an
entry is filtered and refused by the SDK itself: `FEATURE_OFF` with the remedy `Turn on the feature flag "beta".`
(where `featureFlag` answers `FEATURE_FLAG_DISABLED`), and a call made from an older tool list answers
`STALE_TOOL_LIST` (see `create-tool` → `availability.md`). To map many entries to flags in one place, return the
sources from the server's `@FrontMcp({ enabled: (entry) => ... })` instead of setting `enabled` on each entry.

```typescript
import FeatureFlagPlugin, { featureFlagSource, UnleashFeatureFlagAdapter } from '@frontmcp/plugin-feature-flags';

const flags = new UnleashFeatureFlagAdapter({ url: 'https://unleash.example.com/api', appName: 'my-mcp-server' });

@Tool({ name: 'beta_report', inputSchema: {}, enabled: featureFlagSource(flags, 'beta-reports') })
class BetaReportTool extends ToolContext {
  /* ... */
}

@App({
  name: 'reports',
  tools: [BetaReportTool],
  plugins: [FeatureFlagPlugin.init({ adapter: 'custom', adapterInstance: flags })],
})
class ReportsApp {}
```

### Using `this.featureFlags` in Tools

```typescript
@Tool({ name: 'beta_feature' })
class BetaFeatureTool extends ToolContext {
  async execute(input: unknown) {
    // Check if a flag is enabled (returns boolean)
    const enabled = await this.featureFlags.isEnabled('beta-feature-flag');
    if (!enabled) {
      return { content: [{ type: 'text', text: 'Feature not available' }] };
    }

    // Fail open: `true` when the adapter throws or has no answer for the flag
    const engine = (await this.featureFlags.isEnabled('search-v2', true)) ? 'v2' : 'v1';

    // Get variant value (for multivariate flags)
    const variant = await this.featureFlags.getVariant('experiment-flag');
    // variant may be 'control', 'treatment-a', 'treatment-b', etc.

    return { content: [{ type: 'text', text: `Running variant: ${variant} on search ${engine}` }] };
  }
}
```

`isEnabled(key, defaultValue?)` answers `defaultValue` (else the plugin's `defaultValue`, else `false`) when the
adapter throws or has no answer for the flag -- a key the `static` adapter was not given, or one a custom adapter's
`evaluateFlags()` omits -- the same rule the gates apply with their own fallback (the ref's `defaultValue`, then
`gateDefaultValue`). A flag the adapter answers keeps
its answer, `false` included. Split.io, LaunchDarkly and Unleash answer every key with the service's own default. Up to
1.8.7 the default applied only when the adapter threw, so `isEnabled('unknown-flag', true)` was `false`.

### Per-Tool Feature Flag Gating

Tools gated by a feature flag are automatically hidden from `list_tools` and blocked from execution when the flag is off:

```typescript
// Simple string key -- flag must be truthy to enable the tool
@Tool({ name: 'beta_tool', featureFlag: 'enable-beta-tools' })
class BetaTool extends ToolContext {
  /* ... */
}

// Object with default value -- if flag evaluation fails or the flag is unknown, use the default
// (a string ref falls back to the plugin's `gateDefaultValue`, `false` unless set)
@Tool({
  name: 'experimental_tool',
  featureFlag: { key: 'experimental-flag', defaultValue: false },
})
class ExperimentalTool extends ToolContext {
  /* ... */
}
```

The plugin hooks into listing and execution flows for tools, resources, resource templates, prompts, and skills. When a flag evaluates to `false`, the corresponding entry is filtered from list results and direct access is refused:

| Capability        | Hidden from                                                                                                                                                                                       | Refused on                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Tool              | `tools/list`, the `toolName` completion of `ui://widget/{toolName}.html`, `codecall.search`, `codecall.describe` and CodeCall scripts; a loaded skill reports it as missing                       | `tools/call`                                                                                                             |
| Resource          | `resources/list`                                                                                                                                                                                  | `resources/read`, `completion/complete`                                                                                  |
| Resource template | `resources/templates/list`                                                                                                                                                                        | `resources/read` of any URI it matches, `completion/complete`                                                            |
| Prompt            | `prompts/list`                                                                                                                                                                                    | `prompts/get`, `completion/complete`                                                                                     |
| Skill             | `frontmcp/skills/search`, `skills/list`, its `skill://<path>/SKILL.md` entry in `resources/list`, `GET /skills`, `/llm.txt`, `/llm_full.txt`, `codecall.searchSkills`, `codecall.searchKnowledge` | `frontmcp/skills/load`, `skill://<path>/SKILL.md` and its files, `GET /skills/{id}` (same answer as a nonexistent skill) |

The `toolName` completion of `ui://widget/{toolName}.html` runs the caller's `tools:list-tools` flow, so it offers only the UI tools `tools/list` shows that caller -- a flagged-off tool is left out there too ([#596](https://github.com/agentfront/frontmcp/issues/596)).

The skill catalog in the `initialize` instructions (and the SEP-2640 `skill://` hints under `skillsConfig.sep2640InInstructions`) is filtered for the initializing client too, so a flag-disabled skill's name and description never appear there ([#603](https://github.com/agentfront/frontmcp/issues/603)). A skill's `skill://<path>/SKILL.md` entry in `resources/list` is gated by the skill that path serves now -- replace a skill at the same path and the entry takes the new skill's flag ([#606](https://github.com/agentfront/frontmcp/issues/606)).

A lazy app's entries (`apps: [{ name, lazy }]`) cannot declare `featureFlag`: they are listed from `frontmcp.manifest.json`, which does not record it, until the app is imported. Give the lazy app `enabled: featureFlagSource(adapter, 'flag')` instead, which keeps it unimported while the flag is off and the manifest lists it.

Installed on an `@App`, the gates cover every capability that app provides, including tools, resources and prompts contributed by its adapters (e.g. an OpenAPI adapter) and plugins. Its tool, resource, prompt and completion gates also cover the flagged capabilities of apps with no feature-flag plugin of their own, but not those of an app that installs its own -- install it in `@FrontMcp({ plugins })` to gate every app with one adapter. Listings follow the same copy of the plugin as the gates (a plugin on each of two apps decides each app's entries, listed and served, with that app's flags); up to 1.8.3 every copy filtered every app's listings. Releases up to 1.8.2 hid another app's flagged-off tool from `tools/list` but still ran it when called by name. Resources and prompts served outside every app (the SEP-2640 `skill://` resources) are gated by every installed copy. Skills are gated through the `skills:filter` flow, which every skill surface runs -- as the calling user on every transport, stdio and in-memory included; custom plugins can hook `Did('filterSkills')` on it the same way, and reuse `filterServableSkills(scope, skills)` from `@frontmcp/sdk` to serve skills from a surface of their own. A skill a hook drops can't be run through its actions either: `@frontmcp/plugin-skilled-openapi`'s `run_workflow`, `execute_action` and operation tools count only the skills that list an action and that the flow keeps for the caller, and answer an action none of them lists as an unknown action (up to 1.11.0 they ran it).

---

## 6. Dashboard Plugin (`@frontmcp/plugin-dashboard`) — BETA

> **Warning:** The Dashboard plugin is currently in **beta** and may not work correctly. It is not recommended for production use. Expect breaking changes and missing features.

Visual monitoring web UI for your FrontMCP server. View server structure (tools, resources, prompts, apps, plugins) as an interactive graph.

### Installation

```typescript
import DashboardPlugin from '@frontmcp/plugin-dashboard';

// Basic (on with NODE_ENV `development` or `test`, off otherwise)
@FrontMcp({
  plugins: [DashboardPlugin.init({})],
})
class DevServer {}

// With authentication and custom CDN
@FrontMcp({
  plugins: [
    DashboardPlugin.init({
      enabled: true,
      basePath: '/dashboard',
      auth: {
        enabled: true,
        token: process.env.DASHBOARD_TOKEN, // the server doesn't start without it
      },
      cdn: {
        entrypoint: 'https://cdn.example.com/dashboard-ui@1.0.0/index.js',
      },
    }),
  ],
})
class ProdServer {}
// Access: http://localhost:3000/dashboard?token=<the token>
```

### Options

```typescript
interface DashboardPluginOptionsInput {
  enabled?: boolean; // Default: on with NODE_ENV `development` or `test`, or FRONTMCP_DEV=1
  basePath?: string; // Default: '/dashboard'
  auth?: {
    enabled?: boolean; // Default: false
    token?: string; // Bearer / x-frontmcp-dashboard-token; ?token=xxx for the page only
  };
  cdn?: {
    entrypoint?: string; // Custom UI bundle URL
    react?: string; // React CDN URL override
    reactDom?: string; // React DOM CDN URL override
    xyflow?: string; // XYFlow (React Flow) CDN URL override
    dagre?: string; // Dagre layout CDN URL override
    origins?: string[]; // Further origins a custom entrypoint loads scripts or data from
  };
}
```

- `enabled` -- When omitted, the dashboard is on only when `NODE_ENV` is `development` or `test`, or `FRONTMCP_DEV` is `1`. Any other `NODE_ENV`, or none, is production, where it is off. Disabled means disabled everywhere: the page and the dashboard's MCP endpoint answer 404, and its tools refuse with `DASHBOARD_DISABLED` on every transport (`createDirect` and stdio included). To keep the dashboard in production, set `enabled: true` with `auth`.
- `basePath` -- URL path where the dashboard page is served. Default: `'/dashboard'`. The page's MCP client talks to the dashboard app's own route (`/dashboard`, after the server's `entryPath`), which `basePath` does not move.
- `auth.enabled` / `auth.token` -- Gate the dashboard on a shared secret: the page, its MCP endpoint and its tools. The page takes `Authorization: Bearer <token>` (preferred) or `?token=<value>`, and sets an HttpOnly `SameSite=Strict` cookie (an HMAC keyed by the token, never the token; it ends 12 hours after the page was loaded) that its own MCP client uses. MCP clients send `Authorization: Bearer <token>`, or `x-frontmcp-dashboard-token: <token>` when the server's own auth uses `Authorization`; `?token=` is refused there. Without the token the MCP endpoint answers 401 (`WWW-Authenticate: Bearer realm="frontmcp-dashboard"`). `enabled: true` without a `token` is a **startup error** — the server refuses to boot rather than serve an "authenticated" dashboard with nothing to check. The token is compared in constant time and is never embedded in the served page.
- `cdn` -- Override default CDN URLs for the dashboard UI bundle and its dependencies. Useful for air-gapped environments. The page's `Content-Security-Policy` allows scripts from the hosts of these URLs only: list any other host a custom `entrypoint` loads from in `cdn.origins`.

The page is an `@HttpRoute` of `DashboardApp` (`DashboardPageRoute`, see `create-http-route`), so it runs through the `http:route` flow on the Node server, `createFetchHandler()` and `createEdgeMcp()` alike, behind `throttle.ipFilter`. Its `auth` is `'public'`: the dashboard's own `auth` guards it, not `http.auth.people`.

### Security

**Requires 1.7.2 or later.** Before 1.7.2 (GHSA-rgxj-434m-vxh3) `auth.token` was documented and validated but never checked, the operator's options never reached the middleware at all, and the dashboard's MCP scope declared `auth: { mode: 'public' }` unconditionally — so a dashboard configured with a secret still served its page, and `dashboard.graph` still returned the entire server's inventory, to anyone. On 1.7.1 or earlier, treat any server running `DashboardApp` as publicly introspectable.

`dashboard.list-tools` and `dashboard.list-resources` give a caller what the server's own `tools/list`, `resources/list` and `resources/templates/list` give them, at the server's endpoint and at that of each app that uses the server's `auth`.

The dashboard's MCP scope **inherits the server's authentication**. `dashboard.graph` reaches the root scope and enumerates every app, tool, resource and prompt on the server, hidden ones included, with names, descriptions and (on request) schemas. Two consequences:

- On an authenticated server (`local`, `remote`, `transparent`, `orchestrated`), the dashboard requires the same credential as everything else.
- On a **public** server, `auth.token` is what keeps the inventory private: it gates the page, the dashboard's MCP endpoint (SSE stream and POSTs included) and the tools. Releases up to 1.8.2 gated only the page, answered MCP with the dashboard disabled, and pointed the page at `<basePath>/sse`.

Three further limitations worth knowing:

- **The bundled page cannot authenticate itself against a non-public server.** Its cookie carries the dashboard token only; the page reads the graph with one `tools/call` of protocol 2026-07-28, a POST to the dashboard's MCP endpoint without an `Authorization` header, and the server's own authentication reads its credential from that header. So on a server with `local`/`remote`/`transparent`/`orchestrated` auth the page loads and shows the `401` instead of the graph. Run the dashboard on a public/development server, or put it behind a proxy that injects a credential — scoped to `POST /dashboard` (after the server's `entryPath`; for a page of your own from `cdn.entrypoint` that uses `sseUrl`, `/dashboard/sse` and `/dashboard/message`) and holding no grant beyond the dashboard scope, since injecting a server credential across the MCP endpoint would let any page on that origin issue arbitrary authenticated JSON-RPC. Failing closed here is deliberate — the alternative is the `mode: 'public'` scope that GHSA-rgxj-434m-vxh3 was about.
- The token is accepted as `Authorization: Bearer <token>` (scheme matched case-insensitively), as `x-frontmcp-dashboard-token` on the MCP endpoint, through the page's cookie, and as `?token=` for the page only. Prefer a header: a URL token lands in browser history, `Referer` headers and access logs.
- Dashboard options are **process-wide**. Two `@FrontMcp` servers built in one process that configure the dashboard with CONFLICTING auth now throw at registration rather than silently sharing the last token; a differing `basePath` or `cdn` logs a warning. Run one dashboard per process, or call `resetDashboardOptions()` between serial constructions.

---

## Registration Pattern

All official plugins use the static `init()` pattern inherited from `DynamicPlugin`. Register them in the `plugins` array of your `@FrontMcp` decorator:

```typescript
@FrontMcp({
  info: { name: 'production-server', version: '1.0.0' },
  apps: [MyApp],
  plugins: [
    CodeCallPlugin.init({ mode: 'codecall_only', vm: { preset: 'secure' } }),
    RememberPlugin.init({ type: 'redis', config: { host: 'redis.internal' } }),
    ApprovalPlugin.init({ mode: 'recheck' }),
    CachePlugin.init({ type: 'redis', config: { host: 'redis.internal' }, defaultTTL: 86400 }),
    FeatureFlagPlugin.init({ adapter: 'launchdarkly', config: { sdkKey: 'sdk-xxx' } }),
    // DashboardPlugin.init({ enabled: true, auth: { ... } }), // Beta — not recommended for production
  ],
  tools: [/* ... */],
})
class ProductionServer {}
```

## 7. WebMCP Plugin (`@frontmcp/plugin-webmcp`)

Exposes the tools of a FrontMCP server that runs **in the page** (`create()` from `@frontmcp/sdk` / `@frontmcp/react`) to in-browser agents through [WebMCP](https://webmachinelearning.github.io/webmcp/) — `document.modelContext`, which Gemini in Chrome, the Model Context Tool Inspector extension and DevTools' WebMCP pane use. WebMCP is in origin trial in Chrome/Edge (149–162); for local development enable `chrome://flags/#enable-webmcp-testing`.

### Installation

```typescript
import { WebMcpPlugin } from '@frontmcp/plugin-webmcp';
import { create } from '@frontmcp/sdk';

const server = await create({
  info: { name: 'shop', version: '1.0.0' },
  tools: [SearchProducts, AddToCart],
  plugins: [WebMcpPlugin.init({ prefix: 'shop.' })], // always .init(), with or without options
});
```

The plugin is a transport adapter: it lists tools through the `tools:list-tools` flow and runs every agent call through `tools:call-tool`, both on the `'webmcp'` call surface — so hooks, authorities, quota and `availableWhen` apply. It keeps the registrations in sync with the tool registry (including `server.registerTool()` and React `useDynamicTool` tools) and unregisters everything on `server.dispose()`. It lists the tools for the caller `authContext` names, and runs the agent's calls as that caller, in a session of the caller's own (a `sessionId` you give is used as it is: one caller per session id) and in requests of their own, also when someone else's call changed the registry or still runs; an `authContext` function runs outside every request. Without `document.modelContext` (Node, unsupported browsers) it does nothing.

### Options

| Option         | Default                                                               | Description                                                                |
| -------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `prefix`       | `''`                                                                  | Prepended to every exposed name                                            |
| `include`      | all                                                                   | `(tool) => boolean`, runs after `availableWhen` and authorities            |
| `exposedTo`    | —                                                                     | Other origins (e.g. an iframe's parent) the tools are offered to           |
| `authContext`  | anonymous caller (`sub: 'anon:webmcp'`, `this.auth.isAnonymous` true) | `DirectAuthContext` or a function returning it, resolved per list and call |
| `modelContext` | `document.modelContext`                                               | A polyfill or test double                                                  |
| `result`       | `'structured'`                                                        | What a call resolves to: `'structured'`, `'content'` or `'both'` (below)   |

### Choosing what agents see

```typescript
@Tool({ name: 'fill_checkout_form', availableWhen: { surface: ['webmcp'] } }) // browser agents only
@Tool({ name: 'admin_reset', availableWhen: { surface: ['mcp'] } }) // never exposed through WebMCP
```

### Translation rules

- Names: `prefix + name`, characters outside `[A-Za-z0-9_.-]` become `_` (a name with its app, `app.tool`, stays as it is), max 128, collisions get `_2`, `_3`, …
- Annotations: `readOnlyHint` → `readOnlyHint`; explicit `destructiveHint: true` → `consequentialHint`; explicit `openWorldHint: true` → `untrustedContentHint`.
- Results: the agent reads the whole result as text, so by default (`result: 'structured'`) it gets the tool's `structuredContent` alone when its content only repeats it (one text block with the same JSON, or the primitive a `{ content }` wrapper holds, as the server writes it); otherwise `{ content }`, plus `structuredContent` when there is one, so distinct text, images and other parts are kept. `result: 'content'` always gives `{ content }`; `result: 'both'` gives `{ content, structuredContent }`, the shape up to 1.9.4. `_meta` is never included. An `isError` result rejects with its text, and a server error with the public message an MCP client gets: a `PublicMcpError` keeps its text, any other error is a neutral message, in development too, whose error ID the log has. Throw a `PublicMcpError`, also from `authContext` or a hook, for text the agent should read; its `remedy` follows as a `To fix:` line.
- Tools only — resources and prompts stay MCP-only; elicitation works only through the fallback `sendElicitationResult` tool when `elicitation.enabled` is on (otherwise a tool that elicits fails for WebMCP callers); no sampling.

For other browsers, load a polyfill that installs `document.modelContext` (e.g. `@mcp-b/global`) before `create()`, or pass one as `modelContext`.

### Registering tools before the server loads

The server is a large bundle (about 1.5 MB minified for `create()` with one tool) and starting it is one long task, so starting it on page load costs every visit. Compute the list at build time and load the server on an agent's first call:

`server.ts`, one factory for the build script and the page:

```typescript
export const createShopServer = ({ modelContext }: { modelContext?: ModelContext } = {}) =>
  create({
    info: { name: 'shop', version: '1.0.0' },
    tools: [SearchProducts],
    plugins: [WebMcpPlugin.init({ prefix: 'shop.', modelContext })],
  });
```

The build script (Node):

```typescript
import { listWebMcpTools } from '@frontmcp/plugin-webmcp';

const tools = await listWebMcpTools((modelContext) => createShopServer({ modelContext }));
await writeFile('src/webmcp-tools.json', JSON.stringify(tools));
```

The page entry, a chunk without the SDK:

```typescript
import { registerWebMcpTools, resolveDocumentModelContext } from '@frontmcp/plugin-webmcp/register';

import tools from './webmcp-tools.json';

void registerWebMcpTools(resolveDocumentModelContext(), tools, (modelContext) =>
  import('./server').then(({ createShopServer }) => createShopServer({ modelContext })),
);
```

- `listWebMcpTools(factory)` returns exactly what the plugin passes to `registerTool()` (names, titles, descriptions, input schemas, hints), then disposes the server. The factory must hand the `modelContext` it gets to `WebMcpPlugin.init()`; otherwise it rejects.
- `registerWebMcpTools(modelContext, tools, loadServer, { exposedTo? })` registers the list at once. The first call loads the server once (concurrent first calls share the load) and runs through the plugin; a failed load rejects that call (a server it built is disposed, the listed tools stay) and the next call retries. Then the plugin follows the server's tool changes; a listed tool the server lacks is unregistered. No `modelContext` → does nothing.
- `@frontmcp/plugin-webmcp/register` never imports `@frontmcp/sdk` (a few KB, CJS and ESM).

## 8. Result Handles Plugin (`@frontmcp/plugin-result-handles`)

Folds a tool answer over `thresholdBytes` (16 KB by default) into `{ preview, shape, handle }` and adds the
`result_query` tool, which reads slices of the rest by path, range or page, and fields, and filters (`where`), searches
(`grep`), sorts and counts a list. `resources: true` folds large resource reads too, and `slidingTtl` and
`maxStoredBytes` keep handles in use within a byte budget. A handle is a random UUID bound
to the call's session and authenticated caller; another session or caller gets `RESULT_HANDLE_NOT_FOUND`, and the
store keeps each answer encrypted under keys derived from its handle and owner. It runs on
the `fitAnswer` stage, before `output.budget`. A tool with an output schema folds only when the schema admits the
folded form (`z.union([schema, foldedAnswerSchema])`).

```typescript
import ResultHandlesPlugin from '@frontmcp/plugin-result-handles';

@App({
  name: 'Orders',
  tools: [ExportOrdersTool],
  plugins: [ResultHandlesPlugin.init({ thresholdBytes: 32 * 1024, ttlSeconds: 600, storage: { type: 'auto' } })],
})
class OrdersApp {}
```

Every option, the folded form, `result_query` and its errors: see `result-handles-plugin`.

## Common Patterns

| Pattern                  | Correct                                                            | Incorrect                                                                       | Why                                                                                                      |
| ------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Plugin registration      | `plugins: [RememberPlugin.init({ type: 'memory' })]`               | `plugins: [new RememberPlugin({ type: 'memory' })]`                             | Official plugins use `DynamicPlugin.init()` static method; direct instantiation bypasses provider wiring |
| Remember storage in prod | `RememberPlugin.init({ type: 'redis', config: { host: '...' } })`  | `RememberPlugin.init({ type: 'memory' })` in production                         | Memory storage loses data on restart; use Redis or Upstash for persistence                               |
| Cache TTL units          | `defaultTTL: 3600` (seconds)                                       | `defaultTTL: 3600000` (milliseconds)                                            | Cache TTL is in seconds, not milliseconds; 3600000 = 41 days                                             |
| Feature flag gating      | `@Tool({ featureFlag: 'my-flag' })` on the tool decorator          | Checking `this.featureFlags.isEnabled()` inside `execute()` and returning early | Decorator-level gating hides the tool from `list_tools`; manual check still exposes it                   |
| Dashboard (beta)         | Avoid in production — plugin is in beta and may not work correctly | `DashboardPlugin.init({})` in production                                        | Dashboard plugin is unstable; use only for local development experimentation                             |

## Verification Checklist

### Installation

- [ ] Plugin package is installed (`@frontmcp/plugin-codecall`, `@frontmcp/plugin-remember`, etc.)
- [ ] `@frontmcp/sdk` is installed in the app at the plugin's version. The approval, CodeCall, dashboard, feature-flags, Remember, result-handles, skilled-OpenAPI and WebMCP plugins take it as a peer dependency, so they run on the app's copy of the SDK; a second copy breaks their dependency injection
- [ ] Plugin is registered via `.init()` in the `plugins` array of `@FrontMcp`
- [ ] Required configuration options are provided (storage type, API keys, endpoints)

### Runtime

- [ ] `this.remember` / `this.approval` / `this.featureFlags` resolves in tool context
- [ ] Cache plugin returns cached results on repeated identical calls
- [ ] Feature-flagged tools are hidden from `list_tools` when flag is off
- [ ] Dashboard is accessible at configured `basePath` (default: `/dashboard`) — beta, may not work
- [ ] Approval plugin blocks unapproved tools and grants approval correctly

### Production

- [ ] Redis or external storage is configured for Remember and Cache plugins
- [ ] Dashboard authentication is enabled with a secret token (if using beta Dashboard plugin)
- [ ] Feature flag adapter connects to external service (not `'static'`)

## Troubleshooting

| Problem                           | Cause                                                                                                                     | Solution                                                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `this.remember` is undefined      | RememberPlugin not registered or missing `.init()`                                                                        | Add `RememberPlugin.init({ type: 'memory' })` to `plugins` array                                                               |
| Cache not working for a tool      | Tool name does not match any `toolPatterns` glob and `cache` metadata is not set                                          | Add `cache: true` to `@Tool` decorator or add matching pattern to `toolPatterns`                                               |
| Feature flag always returns false | Using `'static'` adapter with flag not in the `flags` map                                                                 | Add the flag key to `flags: { 'my-flag': true }` or check adapter connection                                                   |
| Dashboard returns 404             | The dashboard is off unless `NODE_ENV` is `development` or `test`, or `FRONTMCP_DEV=1`                                    | For development, run with `NODE_ENV=development`. Elsewhere set `enabled: true` with `auth` (beta: avoid in production)        |
| Approval webhook times out        | Callback URL not reachable from the external approval service                                                             | Verify `callbackPath` is publicly accessible and matches the webhook configuration                                             |
| WebMCP tools never appear         | No `document.modelContext` (flag off, no origin-trial token, non-HTTPS, no polyfill), or `WebMcpPlugin` without `.init()` | Enable `chrome://flags/#enable-webmcp-testing` or load `@mcp-b/global`; check `isWebMcpSupported()`; use `WebMcpPlugin.init()` |

## Examples

| Example                                                                                            | Level        | Description                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`cache-and-feature-flags`](../examples/official-plugins/cache-and-feature-flags.md)               | Intermediate | Demonstrates combining the Cache plugin for tool result caching with the Feature Flags plugin for gating tools behind flags.                                                 |
| [`production-multi-plugin-setup`](../examples/official-plugins/production-multi-plugin-setup.md)   | Advanced     | Demonstrates a production-ready server configuration combining CodeCall, Remember, Approval, Cache, and Feature Flags plugins with Redis storage and external flag services. |
| [`remember-plugin-session-memory`](../examples/official-plugins/remember-plugin-session-memory.md) | Basic        | Demonstrates installing the Remember plugin and using `this.remember` in tools to store and retrieve session memory.                                                         |

> See all examples in [`examples/official-plugins/`](../examples/official-plugins/)

## Reference

- [Plugins Overview Documentation](https://frontmcp.dev/reference/plugins)
- Related skills: `create-plugin`, `create-plugin-hooks`, `create-tool`
