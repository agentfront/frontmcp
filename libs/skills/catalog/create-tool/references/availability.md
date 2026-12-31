---
name: availability
description: availableWhen axes (os / runtime / deployment / provider / target / surface / env), missingAxes, isPlatform, and enabled (fileSignal, the server's enabled map, onError, FEATURE_OFF, list_changed, the surface hash, STALE_TOOL_LIST).
---

# `availableWhen` — registry-level availability constraints

`availableWhen` is a **hard registry-level constraint** evaluated at server boot. Tools that don't match are filtered out of `tools/list` AND blocked from execution. Different from authorization (per-request) and from rule-based filtering (dynamic).

## Quick example

```typescript
@Tool({
  name: 'apple_notes_search',
  description: 'Search Apple Notes',
  inputSchema,
  outputSchema,
  availableWhen: { os: ['darwin'] }, // macOS-only
})
class AppleNotesSearchTool extends ToolContext {
  /* … */
}
```

On Linux / Windows servers, this tool simply doesn't exist — it's not in `tools/list`, and calling it returns `EntryUnavailableError`.

## Axes

| Axis         | Values                                                                                                                          | Source                                                                                                                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `os`         | `'darwin'`, `'linux'`, `'win32'`                                                                                                | `process.platform`; the old name `platform` is removed in 2.0 (BC2-182)                                                                                                                       |
| `runtime`    | `'node'`, `'browser'`, `'edge'`, `'bun'`, `'deno'`                                                                              | Detected at boot                                                                                                                                                                              |
| `deployment` | `'serverless'`, `'standalone'`, `'distributed'`, `'browser'`                                                                    | Detected from `frontmcp.config` / env                                                                                                                                                         |
| `provider`   | `'bare'`, `'docker'`, `'vercel'`, `'lambda'`, `'cloudflare'`, `'netlify'`, `'azure'`, `'gcp'`, `'fly'`, `'render'`, `'railway'` | Auto-detected: by the platform's environment variables, a Cloudflare Worker by its `navigator.userAgent` (BC2-358); override with `FRONTMCP_PROVIDER=<name>`                                  |
| `target`     | `'cli'`, `'node'`, `'vercel'`, `'lambda'`, `'cloudflare'`, `'browser'`, `'sdk'`, `'mcpb'`, `'distributed'`                      | Set by `frontmcp build --target <x>` in every artifact (`globalThis.FRONTMCP_BUILD_TARGET`; first to run wins, so a `cli` binary loading its server bundle stays `'cli'`); `'unknown'` in dev |
| `surface`    | `'mcp'`, `'cli'`, `'agent'`, `'job'`, `'http-trigger'`, `'webmcp'`                                                              | Per-call axis — which entry point is invoking the tool                                                                                                                                        |
| `env`        | `'production'`, `'development'`, `'test'`                                                                                       | `NODE_ENV`, read live (a Worker's `[vars]` beats a bundler's inlined constant)                                                                                                                |

## Semantics

- **Multiple axes** are AND-ed. `{ os: ['darwin'], env: ['production'] }` means macOS in production.
- **Multiple values within an axis** are OR-ed. `os: ['darwin', 'linux']` means macOS OR Linux (not Windows).
- **Omitted axes** are wildcard. No `env` field → matches every env.
- **Unknown values** fail startup. A value FrontMCP never reports for its axis (`runtime: ['nodejs']`, `os: ['macos']`) would never match, so startup fails with `EntryValidationError`, naming the entry and its values (BC2-014). `env` takes any `NODE_ENV` value and is not checked.
- **Versions under one name.** Two tools (or prompts) of one app may share a name when their `availableWhen` keeps them apart (by runtime, or by `surface`). Two that are both available fail startup with `EntryValidationError`, naming them (BC2-015).

```typescript
@Tool({
  name: 'deploy_service',
  // Node.js production-only:
  availableWhen: { runtime: ['node'], env: ['production'] },
})
```

## Error shape on mismatch

When the constraint fails at call time, FrontMCP throws `EntryUnavailableError` (string code `'ENTRY_UNAVAILABLE'`, HTTP 403; JSON-RPC `-32003` FORBIDDEN outside `tools/call`). Its `data` carries `missingAxes: string[]` (since #417) so clients can surface a specific reason without parsing prose, and a `remedy` naming the environment the entry needs (none when an axis allows no value, such as `env: []`):

```json
{
  "code": -32003,
  "message": "Prompt \"deploy_notes\" is not available in the current environment (requires: {\"env\":[\"production\"]}) ...",
  "data": {
    "entryType": "Prompt",
    "entry": "deploy_notes",
    "missingAxes": ["env"],
    "constraint": { "env": ["production"] },
    "context": { "env": "development", "...": "..." },
    "remedy": { "say": "Run the server where env is production to use this prompt." },
    "errorId": "err_..."
  }
}
```

`resources/read` and `prompts/get` answer with that JSON-RPC error. A client's `tools/call` does not: a tool `availableWhen` keeps from this environment is never listed to it, so the call is answered as for an unknown tool, JSON-RPC `-32602` with `data.code: 'TOOL_NOT_FOUND'` and `data.tool`, before any flow or hook runs, and the client cannot tell it from a tool that does not exist (2.0, BC2-030). An in-process `this.callTool()` still gets `EntryUnavailableError` with the axes.

That is the answer outside production. With `NODE_ENV=production` a client reads only the entry, the axes that didn't match and the remedy: the message is `Prompt "deploy_notes" is not available in the current environment (missing axes: env)`, and `data` has no `constraint` or `context`, since the server's OS, runtime, deployment, provider and target (and the constraint's axes that did match) are about the host. The error's own `message`, which the server logs, keeps them.

## Imperative checks

You can also check the platform inside `execute()` for branches that aren't hard constraints:

```typescript
async execute(input: Input) {
  if (this.isPlatform('darwin')) {
    return this.useNativeNotes(input);
  }
  return this.useCrossPlatformFallback(input);
}
```

| Method                | Returns                                        |
| --------------------- | ---------------------------------------------- |
| `this.isPlatform(os)` | `boolean`: whether `runtimeContext.os` is `os` |
| `this.isRuntime(rt)`  | `boolean`                                      |
| `this.isEnv(env)`     | `boolean`                                      |

These are fine for ergonomic branching. For tools that **shouldn't exist at all** on certain platforms, prefer the declarative `availableWhen` — it removes the tool from `tools/list` (clients won't even propose it).

## `surface` — the per-call axis

`surface` is the only axis that varies per-call. Use it when a tool should be reachable by some entry points but not others:

```typescript
@Tool({
  name: 'rotate_secrets',
  availableWhen: { surface: ['agent', 'job'] }, // not callable from MCP clients or CLI directly
})
```

This is the safest way to expose internal-only tools that you want an agent / job to call but don't want a user to invoke from a chat UI.

An MCP client (and the in-process client of a CLI build, surface `'cli'`) never sees such a tool: it is absent from `tools/list`, and `tools/call` answers `Tool "rotate_secrets" not found`, exactly as for a tool that doesn't exist. Resources, resource templates, prompts, agents and skills (including the skills HTTP endpoints, which count as `'mcp'`) follow the same rule, and CodeCall applies its caller's surface to the tools it reaches. An agent's model calls its tools on `'agent'` (and is only offered those its `surface` allows), a job's or workflow step's `this.callTool()` on `'job'`, a `@Channel` handling a webhook on `'http-trigger'`, and an in-browser agent calling through WebMCP (`@frontmcp/plugin-webmcp`) on `'webmcp'`. A tool, resource or prompt calling `this.callTool()` is in-process dispatch: that call carries no surface and is not restricted. Code reads its call's surface with `getCallSurface()`. The process-wide axes (`os`, `runtime`, ...) answer `EntryUnavailableError` instead.

## `enabled` — turned on and off while sessions are live

`availableWhen` is decided at boot. `enabled` is the switch that changes while the server runs, such as a feature a person turns on in a settings page or a flag in a flag service. It is a boolean, or an `EnabledSource`: `get(ctx?)` answers for a request, `subscribe(listener)` calls the listener whenever the answer may have changed (and returns the function that stops it), and an optional `remedy` says how to turn the entry back on. `fileSignal(path, key)` is the built-in source: the boolean under `key` in a JSON file, followed as the file changes.

```typescript
import { fileSignal, Tool, ToolContext } from '@frontmcp/sdk';

const reviews = fileSignal('./features.json', 'reviews', {
  remedy: { say: 'Turn on Reviews in Settings', tool: 'settings_set', args: { feature: 'reviews', on: true } },
});

@Tool({ name: 'review_list', inputSchema: {}, enabled: reviews })
class ReviewListTool extends ToolContext {
  /* … */
}
```

- `@Resource`, `@ResourceTemplate` and `@Prompt` take the same `enabled`. Any other value fails at the decorator: `` `enabled` must be a boolean or an EnabledSource ``.
- An entry that is off is left out of its list (`tools/list`, `resources/list`, `resources/templates/list`, `prompts/list`), and its completers complete nothing. `tools/call` (including `this.callTool()` and a call by an alias), `resources/read`, `resources/subscribe` and `prompts/get` refuse it with `FeatureOffError`: `FEATURE_OFF`, JSON-RPC -32003, `data.status` 403, and the source's remedy (without one, `Ask the server's operator to turn on tool "review_list".`).
- The same holds for an `@Agent`'s model: an agent's own tools, resources and prompts are refused while they are off, also with `execution.useToolFlow: false`, and its `list_resources` and `list_prompts` leave them out. The model is not given the definition of a tool that is off when the run starts.
- What describes a tool follows `tools/list`: a tool that is off is left out of `codecall.search`, reported in `notFound` by `codecall.describe` and not returned by a script's `getTool()`; `frontmcp/skills/load`, a skill's HTTP page and `/llm_full.txt` report it as missing, without its schema; its widget page (`ui://widget/<tool>.html`) is answered as an unknown resource, and its `'direct-url'` route as an unknown path. `/llm_full.txt` is not cached while a tool's `enabled` has a source.
- A source whose `get` throws counts as off (fail closed), and the failure is logged. Set `onError: 'on'` on the source to keep its entries listed and callable while it fails (fail open); `'off'` is the default.
- The lists are filtered in each list flow's `filterByEnabled` stage and the refusal is the `checkEnabled` stage, so hooks can wrap both.
- When a source's listener fires, every connected session gets `notifications/tools/list_changed` (or the resources or prompts one): one per list per 100 ms, however many entries or changes.
- `fileSignal(path, key, { defaultValue?, pollIntervalMs?, remedy?, logger? })` watches the file's directory and reads the file again every `pollIntervalMs` (default 2000), which is the only check where watching fails. A missing file, or no boolean under `key`, means `defaultValue` (default `false`); content that is not JSON, as a write in progress leaves it, keeps the last value read (`defaultValue` before one was read). Each problem is logged once. A relative `path` is read against the process's working directory. Its default remedy is `Turn on the "reviews" feature, then try again.` Node only.
- A source of your own answers per caller from the request context:

```typescript
import { type EnabledSource } from '@frontmcp/sdk';

const proOnly: EnabledSource = {
  get: (ctx) => plans.isPro(ctx?.authInfo?.extra?.['sub']),
  subscribe: (listener) => plans.onChange(listener),
  remedy: { say: 'Upgrade to Pro to use the billing tools.' },
};
```

A lazy app (`apps: [{ name, lazy: () => import('./billing.app'), enabled }]`) takes the same `enabled` for all its entries: while it is off they are refused with `FEATURE_OFF`, and a server that lists the app from `frontmcp.manifest.json` does not import it (see `frontmcp-setup` → `multi-app-composition`, which says when development imports it anyway). Its own entries cannot have a source of their own, nor a `featureFlag`: give the lazy app `enabled: featureFlagSource(adapter, 'beta')` instead.

With `@frontmcp/plugin-feature-flags`, `featureFlagSource(adapter, 'beta')` is the `EnabledSource` of a flag. Code that changes what a list shows some other way announces it the same coalesced way with `scope.surface?.listChanged('tools')`.

### One map for the server: `@FrontMcp({ enabled })`

A server whose features are kept in config maps its entries to their switch in one place, instead of on each decorator. The server's `enabled` is a function of the entry that returns its switch (a boolean or an `EnabledSource`), or `undefined` to leave the entry to its own `enabled`:

```typescript
import { fileSignal, FrontMcp, type EnabledEntryRef } from '@frontmcp/sdk';

const cards = { billing: fileSignal('./features.json', 'billing'), reports: fileSignal('./features.json', 'reports') };

@FrontMcp({
  info: { name: 'desk', version: '1.0.0' },
  apps: [BillingApp, ReportsApp],
  enabled: (entry: EnabledEntryRef) => {
    if (entry.kind === 'tool' && entry.name.startsWith('invoice_')) return cards.billing;
    if (entry.uri?.startsWith('reports://') || entry.uriTemplate?.startsWith('reports://')) return cards.reports;
    return undefined;
  },
})
class Server {}
```

- The entry it is given (`EnabledEntryRef`): `kind` (`'tool'`, `'resource'`, `'resourceTemplate'` or `'prompt'`), `name`, `fullName` (its app's id first), `uri` (a resource), `uriTemplate` (a template), `owner` (`{ kind, id }` of its app, plugin, adapter or agent) and its `metadata` (`tags`, `annotations`, ...).
- It is asked once per entry, when the server starts or the entry is added, so it should only pick a switch: what the switch answers can change, the mapping cannot.
- An entry is on only when its own `enabled` and the server's answer are both on. A refusal carries the remedy of the first switch that is off, the entry's own first. Each source it returns is followed like an entry's own: a change sends `list_changed`.
- The entries an `@Agent` declares are mapped too, with `owner.kind: 'agent'`, so one answer turns a tool off for clients and for the agents that declare it.
- An answer that throws, or that is neither a boolean, an `EnabledSource` nor `undefined`, turns the entry off and is logged with the entry's kind and name. A value that is not a function fails at `@FrontMcp`: ``The server's `enabled` must be a function``.
- With `splitByApp`, each app's server uses it. A lazy app's entries are mapped by name from the manifest, so the server keeps the app unimported while their switch is off, as with the lazy app's own `enabled`.
- Under 2026-07-28, a list or read that holds an entry the server maps to a source is shaped per caller, so it is answered with `cacheScope: 'private'`, as for an entry's own source.

### The surface hash and stale tool lists

`tools/list`, `resources/list`, `resources/templates/list` and `prompts/list` carry `_meta['frontmcp/surface']` (`SURFACE_META_KEY`): a 16-character hash of the names (URIs for resources, URI templates for templates) the list shows, the same on every page of a paginated list.

The server keys the hash with `MCP_SESSION_SECRET` (since 2.0, BC2-323): a client reads it from the list it was given, and sends it back. Instances with the same secret give a list the same hash. Without the secret each process has a key of its own: the hash another process gave is one it does not know, so set `MCP_SESSION_SECRET` on every instance behind a load balancer.

A `tools/call` to a tool that the caller's older list named and that is not in its current list (gone, hidden or off) is answered with `StaleToolListError`, an `isError: true` result (`STALE_TOOL_LIST`, `To fix: Call tools/list again, then call a tool from the new list.`), so the model can recover, and a session connected to the process is sent `notifications/tools/list_changed`. A name the older list did not show is answered as an unknown tool (JSON-RPC `-32602`, `TOOL_NOT_FOUND`) when this process knows that list: FrontMCP remembers what each session was listed here (one copy per distinct list, the last 256 lists, and the last 8 lists each session was given), so this costs a few hashes per session. For a session this process has listed, only the lists it was given here count: a gone or hidden name its latest list omits gets `TOOL_NOT_FOUND`, unless the call names a list the session was given (one of its last 8) that showed the name, which gets `STALE_TOOL_LIST`; a list hash another session was given, or one this process does not know, changes nothing. For a session this process has no list for (it listed on another process, its lists were evicted, or a 2026-07-28 or stateless request), a call naming a list hash this process does not know gets `STALE_TOOL_LIST` for any name, a name that never existed included. The task runner's run of a task-augmented call and in-process `this.callTool()` are never answered `STALE_TOOL_LIST`. A call is from an older list in either of two ways:

- **It sends the list's hash back.** A call whose `params._meta['frontmcp/surface']` is the surface hash of the `tools/list` it was made from is from an older list when the caller's list has another hash now. Any server process with the same `MCP_SESSION_SECRET` can tell that the list changed, so this works behind a load balancer, for a session that listed on another process, and for 2026-07-28 and stateless requests, which have no session. A call that sends the current hash gets the usual answer (`FEATURE_OFF`, or `-32602` `TOOL_NOT_FOUND`), and a value that is not a 16-character hex hash is ignored. A client sending the hash back gets `STALE_TOOL_LIST` until it calls from the new list.
- **The process remembers the session.** Without a hash, FrontMCP remembers, for each session connected to this process that listed tools there (the last 10 000), whether the tool list changed since. Such a session's next call gets the usual answer, so a client that never lists again is not stuck. A session that never listed on this process, and a 2026-07-28 or stateless request, are never found stale this way.

```json
{
  "method": "tools/call",
  "params": { "name": "review_list", "arguments": {}, "_meta": { "frontmcp/surface": "3fa9c2d41b07e5a1" } }
}
```

### New in 1.14

- `@FrontMcp({ enabled })` maps the server's entries to their switch in one place (see above), the entries of agents included. An entry's own `enabled` works as before.
- An agent with `execution.useToolFlow: false` refuses its tool that is off, and CodeCall's discovery, skill loads and widget pages leave out a tool that is off (BC-066). Up to 1.13 they ran or described it.
- `onError: 'on'` on an `EnabledSource` keeps its entries on while its `get` throws. Without it a failing source counts as off, as before.
- A `tools/call` that sends back `_meta['frontmcp/surface']` is checked for a stale list on any process. A call without it is checked as before.

## See also

- [`21-tool-with-availability-constraints`](../examples/21-tool-with-availability-constraints.md)
- [`decorator-options.md`](./decorator-options.md)
