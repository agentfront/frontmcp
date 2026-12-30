# @frontmcp/plugin-codecall

A FrontMCP plugin for servers with more tools than a model can usefully read. Instead of every tool and its schema,
`tools/list` shows CodeCall's meta-tools. The model searches your tools with `codecall:search`, reads the schemas of
the ones it picked with `codecall:describe`, and calls them: one at a time with `codecall:invoke`, or several in one
request with `codecall:execute`, which runs a short program written in AgentScript, a restricted subset of
JavaScript, in a sandbox on the server. A script can loop over results, filter and join them, so only the answer goes
back to the model.

[![npm](https://img.shields.io/npm/v/@frontmcp/plugin-codecall.svg)](https://www.npmjs.com/package/@frontmcp/plugin-codecall) [![License](https://img.shields.io/npm/l/@frontmcp/plugin-codecall.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Install

```bash
npm install @frontmcp/plugin-codecall @frontmcp/plugin-cache @frontmcp/sdk
```

Requires Node.js 24 or later. [`@frontmcp/plugin-cache`](https://www.npmjs.com/package/@frontmcp/plugin-cache) is a
required peer dependency: install it next to this package, at the same version. CodeCall registers the cache plugin
itself, so you don't list it in `plugins`. Keep `@frontmcp/sdk` on the same version too.

For `embedding: { strategy: 'ml' }`, also install `@huggingface/transformers`, an optional peer dependency of
`vectoriadb`, which CodeCall uses for search.

## Usage

Register the plugin with `init()`, in the `plugins` of an `@App` or of `@FrontMcp`:

```ts
import { CodeCallPlugin } from '@frontmcp/plugin-codecall';
import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'list_tickets',
  description: 'List support tickets',
  inputSchema: { status: z.enum(['open', 'closed']) },
})
class ListTickets extends ToolContext {
  async execute({ status }: { status: 'open' | 'closed' }) {
    return { tickets: [{ id: 'T-1', status, customerId: 'C-7' }] };
  }
}

@Tool({ name: 'get_customer', description: 'Get a customer by id', inputSchema: { id: z.string() } })
class GetCustomer extends ToolContext {
  async execute({ id }: { id: string }) {
    return { id, name: 'Ada', plan: 'pro' };
  }
}

@App({
  id: 'help-desk',
  name: 'Help Desk',
  tools: [ListTickets, GetCustomer],
  plugins: [CodeCallPlugin.init({ mode: 'codecall_only' })],
})
class HelpDeskApp {}

@FrontMcp({ info: { name: 'help-desk', version: '1.0.0' }, apps: [HelpDeskApp] })
export default class Server {}
```

`tools/list` now shows only the `codecall:*` tools. Registered on one app, CodeCall still hides every app's tools
(unless you set `appIds`), and its tools search and call every app's tools.

Every option is optional: `CodeCallPlugin.init()` and `plugins: [CodeCallPlugin]` use the defaults. `init()` checks
the options when your module is imported, and throws a `ZodError` naming a wrong one.

## The tools CodeCall adds

| Tool                       | What it does                                                  |
| -------------------------- | ------------------------------------------------------------- |
| `codecall:search`          | Finds tools for short queries (`queries`: 1 to 10 phrases).   |
| `codecall:describe`        | Returns tools' input and output schemas, with usage examples. |
| `codecall:invoke`          | Calls one tool and returns its result.                        |
| `codecall:execute`         | Runs an AgentScript program that calls tools.                 |
| `codecall:searchSkills`    | Finds skills that call tools.                                 |
| `codecall:searchKnowledge` | Finds skills that are only instructions.                      |
| `codecall:resume`          | Resumes a paused run from the call it stopped before.         |
| `codecall:status`          | Reads a run's status: how it ended, or that it is paused.     |
| `codecall:cancel`          | Cancels a paused run.                                         |

Together they take about 18.7 KB of `tools/list` (the JSON of its `tools` array), whatever the number of tools
CodeCall searches. Their output schemas list each result's fields and keep nested objects (errors, findings,
approvals, `paused`) loose, so the list stays small; `codecall:resume` lists its answer as an object with a `status`,
since it answers as `codecall:execute` does.

They're listed in every mode, and neither `codecall:invoke` nor a script can call them. The last three come with
`runs.resume` (see [Pause and resume](#pause-and-resume)).

## Modes

| `mode`                      | In `tools/list`                                                           | What CodeCall may use                                    |
| --------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------- |
| `'codecall_only'` (default) | CodeCall's tools, and tools with `codecall: { visibleInListTools: true }` | Every tool, except those with `enabledInCodeCall: false` |
| `'codecall_opt_in'`         | Every tool, except those with `visibleInListTools: false`                 | Only tools with `codecall: { enabledInCodeCall: true }`  |
| `'metadata_driven'`         | Every tool, except those with `visibleInListTools: false`                 | Every tool, except those with `enabledInCodeCall: false` |

A tool for its MCP Apps page only (`_meta.ui.visibility: ['app']`) is left out of CodeCall in every mode, since what
CodeCall offers goes to the model. `codecall: { enabledInCodeCall: true }` keeps it, with a warning at startup; 2.0 leaves
it out all the same. A tool for both names both: `visibility: ['model', 'app']`.

A client that calls a tool CodeCall takes out of `tools/list` gets `Tool "…" not found` (`TOOL_NOT_FOUND`). Calls
from the server, through CodeCall's own tools or `this.callTool()`, still reach it. In `codecall_only`, a tool a
client or widget calls directly needs `visibleInListTools: true`.

The plugin adds a `codecall` field to `@Tool`:

```ts
@Tool({
  name: 'delete_customer',
  description: 'Delete a customer and all their tickets',
  inputSchema: { id: z.string() },
  codecall: { enabledInCodeCall: false, visibleInListTools: true },
})
```

## Options

| Option           | Default                | Description                                                                                                                                                     |
| ---------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`           | `'codecall_only'`      | Which tools `tools/list` shows, and which CodeCall may use. See [Modes](#modes).                                                                                |
| `appIds`         | every app              | In `codecall_only`, hide only these apps' tools from `tools/list`. It doesn't limit what CodeCall searches or calls.                                            |
| `includeTools`   |                        | `(tool) => boolean`. A tool it returns `false` for isn't searched, described, invoked or callable from scripts.                                                 |
| `directCalls`    | unset                  | `{ enabled, allowedTools?, filter? }`, limits what `codecall:invoke` may call.                                                                                  |
| `vm`             | `{ preset: 'secure' }` | The sandbox's limits: `preset` (`'locked_down'`, `'secure'`, `'balanced'`, `'experimental'`), `runtime`, `timeoutMs`, `maxToolCalls`, `allowLoops`, and others. |
| `embedding`      | TF-IDF                 | How `codecall:search` ranks tools: `strategy` (`'tfidf'` or `'ml'`), `modelName`, `cacheDir`, `useHNSW`, `synonymExpansion`.                                    |
| `sidecar`        | `{ enabled: false }`   | Allows scripts longer than 64 KB.                                                                                                                               |
| `topK`           | `8`                    | Results per query when a `codecall:search` call doesn't give its own `topK`.                                                                                    |
| `maxDefinitions` | `8`                    | Most tools one `codecall:describe` call may name.                                                                                                               |
| `runs`           | `{ enabled: true }`    | A record of each `codecall:execute` run, with a journal of its tool calls. See [Run records](#run-records).                                                     |
| `keep`           | `{ enabled: true }`    | `keep(name, value)` and `recall(name)` in scripts, for values one script hands a later one. See [Keep and recall](#keep-and-recall).                            |
| `trace`          | `{ level: 'failure' }` | The tool calls `codecall:execute` lists in its result, and the spans it sends. See [Trace](#trace).                                                             |
| `review`         | off                    | Review each script and each call with the server's rules before it runs. See [Review](#review).                                                                 |
| `budgets`        | off                    | Limit what each caller does across runs, such as records changed an hour. See [Budgets](#budgets).                                                              |

```ts
CodeCallPlugin.init({
  mode: 'codecall_opt_in',
  directCalls: { enabled: true, allowedTools: ['get_customer'] },
  vm: { preset: 'secure', timeoutMs: 3500 },
  embedding: { strategy: 'ml' },
});
```

## Limits

- **Script time and calls.** Under the default `secure` preset, a script times out after 3.5 seconds (`vm.timeoutMs`)
  and may call tools up to 5,000 times (`vm.maxToolCalls`). Loops are limited to `for…of`, and `for (…; …; …)` with
  `vm.allowLoops: true`. The other presets set other limits.
- **`vm.maxSteps` is the old name of `vm.maxToolCalls`.** It still works and still counts tool calls, not interpreter
  steps. Setting both to different values is refused when the plugin starts. Either one must be an integer from 1 to
  100,000; up to 1.12.2 a fraction or a larger number was accepted.
- **Calls to one tool.** More than `vm.rapidEnumerationThreshold` calls (default 30) to one tool within about 2
  seconds stop the script with `[RAPID_ENUMERATION]`; calls made through `parallel()` count. Set per-tool values with
  `vm.rapidEnumerationOverrides` (`{ 'users:get': 100 }`). The sandbox's message says "in 5s", but it keeps only the
  last 2 seconds of calls.
- **Embedding model.** With `embedding.strategy: 'ml'`, CodeCall loads a local model (`Xenova/all-MiniLM-L6-v2` by
  default), downloading it into `embedding.cacheDir` if it isn't there. When the model can't be loaded or used
  (offline with nothing cached, `@huggingface/transformers` missing, or embedding the tools fails), CodeCall logs one
  warning and searches with TF-IDF. A tool whose metadata can't be read is skipped with a warning; the others stay
  searchable.

## Run records

Each `codecall:execute` that has an owner (a session, or a signed-in caller) leaves a run record, and its result carries
`runId`. The record holds the owner, the script's SHA-256, the status, the start and end times, `reviewDecision` (the
[review](#review)'s or a [budget](#budgets)'s status, `'allow'` when they let the script run, `null` with `review` and
`budgets` off), the return value's size, and a journal with one entry per tool call: its position (in the order calls
reached the host, Enclave's `callIndex` + 1, on either runtime), the tool, a SHA-256 of the arguments, the outcome
(`success`, `failure` or `unfinished`), the phase of a failure (`access`, `input`, `limit`, `execute`, `result` for a
result refused after its tool ran, or `review` for a call a call-phase decision refused before it reached its tool), the
duration and the result's size. With `runs.resume` (on by default) a run also holds each call's result, or the error the
script got, and the values the script read from `Date` and `Math.random()`, in order: what it takes to run the script
again and answer its calls from the record (see [Replay](#replay)). It holds them in memory while it runs, and keeps
none of them in its record, which has the journal's metadata only, unless the run [pauses](#pause-and-resume). A `keep`
or `recall` is journaled too, under its reserved tool name (`codecall:keep`, `codecall:recall`) with `kind` (`'keep'` or
`'recall'`) and the `name` it kept or read; it is not a tool call, and its arguments and result never appear in a trace.
A call that a hook refused before its tool ran failed in the `access` phase.

Records are kept like result handles: encrypted under keys derived from the run id, the owner and a server secret,
readable only by that owner (`this.get(CodeCallRunStoreToken).read(runId, this)`), until they expire. The secret is
`MCP_CODECALL_SECRET`, else `MCP_SESSION_SECRET`, else `MCP_SERVER_SECRET`; without one, each process makes its own, so
instances that share a Redis or SQLite store must set the same one (the server warns at startup when none is set).

The store is shared by every caller of the server, and each owner (the signed-in subject across its sessions, else the
session) keeps records of at most `runs.maxRecordsPerOwner` new runs within `runs.ttlSeconds`, counted with the window
before. A run past it runs as usual without a record: it has no `runId` and cannot pause. In memory, the store holds at
most `storage.memory.maxEntries` entries (10000 by default) and drops none of them to make room: past it, new runs keep
no record until earlier ones expire, so no caller's run pushes out another caller's paused run.

| Option                    | Default            | Description                                                                                                                                            |
| ------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `runs.enabled`            | `true`             | `false` keeps no records, and results carry no `runId`.                                                                                                |
| `runs.ttlSeconds`         | `600`              | How long a record can be read.                                                                                                                         |
| `runs.maxRecordBytes`     | `262144` (256 KiB) | The most one record takes; journal entries past it are left out and counted. A record whose metadata alone is over it isn't kept.                      |
| `runs.resume`             | `true`             | Make runs replayable: each call's result or error, and the script's clock and random values, in memory while the run runs; pause runs and resume them. |
| `runs.pause`              | 1800 and 1800      | `{ waitSeconds, lifetimeSeconds }`: how long a paused run waits, and how long a run lives from its first start, across resumes.                        |
| `runs.maxRecordsPerOwner` | `100`              | The most new runs one owner keeps records of within `runs.ttlSeconds`; a run past it runs without a record.                                            |
| `runs.storage`            | `{ type: 'auto' }` | Where records are kept, through `createStorage()`; at most 10000 entries in memory, none dropped for a new one.                                        |
| `runs.namespace`          | `'codecall-runs'`  | The key prefix of records in the storage.                                                                                                              |

A store that fails is logged as a warning, and the result goes out without `runId`.

### Replay

A run is replayed by running the same script again: each call the journal recorded gets its recorded result or error
without its tool being called, matched by its position, and its tool and arguments must be the ones recorded. A
script that makes another call at a recorded position, or ends before it made every recorded call, ends with a
`runtime_error` named `RunDivergedError`, and no call after that point runs. A script the sandbox stops before then (a
detector, a limit or a timeout) ends with the sandbox's own error instead, and one that caught the sandbox's refusal of
a call and returned ends with that refusal (`CallRefusedError`). `Date` and `Math.random()` return the
recorded values in order, then live ones, and the script's output the first run already wrote (console lines and
`mcpLog`) is not written to the server's log again, by `codecall:resume` as by an approval in the same request.

To make a run replayable, a run kept with `runs.resume` gets its tool results in the order its calls were made, not
as each tool finishes (Enclave's `toolResultOrder: 'call'`): a slow call holds back the results of the calls after it,
never the calls themselves. A runtime that cannot give the script the host's clock keeps no clock or random values,
runs scripts as before, and refuses to replay a run. A run without an owner keeps no record, so it is not made
replayable either.

## Pause and resume

With `runs.resume` (on by default), a run that stops **before** a call ran is kept `paused`, with its journal and the
call it stopped before, instead of failing: a call-phase decision refused that call (the review's `needs_approval`, or
an uncaught `needs_changes` or `denied`, and a budget's decision of the same shape), or the call flow refused it,
uncaught, before its tool ran: its input, or a [budget](#budgets) as the tool started. The answer keeps its status
(`needs_approval`, `tool_error`, ...) and adds `paused`:

```json
{
  "status": "tool_error",
  "runId": "8f0c…",
  "paused": { "call": { "position": 3, "tool": "orders.refund" }, "expiresAt": "2026-11-25T15:30:00.000Z" }
}
```

`codecall:resume` with that `runId` runs the same script again: the calls that ran (those before the paused one, and
those beside it in a `parallel()`, see [Inside `parallel()`](#inside-parallel)) get their recorded results without
running again, `Date` and `Math.random()` read their recorded values, and the paused call runs live, then the rest of
the script. Its optional `arguments` replace the paused call's arguments, and only that call's; the
recorded results and the script's variables never change. Send `position` with them, the `paused.call.position` of the
answer: when the run is paused before another call by then, nothing runs (see **The call they are for** below). The run
keeps the arguments sent last until the call ran, so a later resume without `arguments` runs the call with them. The
answer is a `codecall:execute` result, which may pause again at a later call. `codecall:status` reads a run's status
(`paused` and until when, `resuming` while a resume runs it, `cancelled`, or how it ended), and `codecall:cancel` ends a
paused run.

- **Only before the call ran.** Whether a call reached its tool comes from FrontMCP's call flow (its input
  validation stage, the review hooks, and the call flow entering the tool's `execute()`), never from a tool's error
  text or code: a tool that throws a validation, rate-limit or not-found error of its own has run, its run does not
  pause there, and a call beside the paused one that failed so is answered from the record on resume. A call that may
  have had an effect never pauses and is never retried.
  So a run pauses only when every one of its calls settled (a call still running, `unfinished`, may have had an
  effect that nothing recorded), the calls before the paused one are answered again as the script got them, and its
  record fits whole in `runs.maxRecordBytes`. The results of its calls count toward it, and so do the arguments kept
  for tools with `authorities`; a run that passes it stops keeping both as it runs. Raise `runs.maxRecordBytes` for
  scripts with large ones. A run that cannot pause answers as it did before.
- **Clear of Enclave's detectors.** Enclave's rate limit (100 operations a second) and its sequence detectors (calls
  to one tool, a read then a send, within 5 to 30 seconds) read the real clock, and a replay answers its recorded calls
  at once. A paused record keeps when each call reached the host, and Enclave 2.21.1 and later judge the replayed calls
  by those times (`replayedCalls`), with the moment the paused call first reached the host placed at the resume
  (`replayedCallsResumeAtMs`). Host function calls (`getTool`, `mcpLog`, `mcpNotify`) do run again, so a run pauses
  only after fewer than 100 of them. With an older Enclave, or a record without those times, a run pauses only when it
  made its tool and host function calls up to the paused call within 5 seconds, fewer than 100 of them, and no more
  calls to one tool than `vm.rapidEnumerationThreshold` (and its overrides) allow: replaying them faster cannot trip a
  detector they passed.
- **Once.** A resume claims the pause in the run storage, setting a key only where none is: of two resumes, on this
  instance or another one sharing the storage, one runs the run and the other is told the run is not paused. The run is
  then kept `resuming` until the resumed run ends, and its claim lasts until the pause would have expired plus the
  script's timeout. A storage failure before the resumed run starts releases the claim and leaves the run paused, so
  it can be resumed again, as does a resumed run that ends before any call (its script review failed or refused it,
  or the runtime refused to replay it): the answer then has `paused` again. While an answer has `paused`, resume the run,
  or `codecall:cancel` it before you send the calls that did not run in a new script. A resume that crashed after it
  started leaves the run `resuming`: it is not run again. A storage without conditional writes (Cloudflare KV) cannot
  claim, and its resumes fail.
- **Its owner.** Only the session and caller that started the run can resume, read or cancel it; anyone else is told
  it is not found. A resume checks again that the caller may call each tool whose result it replays, with the
  arguments that call had, and every live call goes through the policy, the review and the call flow as usual.
- **Corrected arguments.** They go to the server's reviewers first (`reviewer`, `provider`), as the one-call script
  `codecall:invoke` would send them. Any answer of the reviewers but `allow`, and a review that fails, leave the run
  paused, and the answer has `paused`. When they want a person's approval, the Approval plugin can grant it, and the run
  is then resumed without `arguments`; without the plugin the answer is `denied`. The approval is for this run: no other
  run and no `codecall:invoke` uses it, and it ends with the run. When the caller may not call the tool with them, no
  reviewer and no person is asked: the answer is `denied`, or, on a server without reviewers, `tool_error`, since the
  call then fails as it runs. The run keeps the corrected arguments through all of these: a later resume without
  `arguments` sends them to the reviewers again, and never makes the call as the script had it.
- **The call they are for.** Corrected arguments are for one call. With `position` it is the call at that position.
  Without it, arguments the run was sent before are for the call they were first sent for, and new ones for the call the
  run is paused before. A resume for another call than the paused one runs nothing: the answer is `denied` with
  `paused`, its `reason` names both calls and says how to go on, and the run stays paused. So a `codecall:resume` with
  `position` is safe to send again: once its call ran, it runs nothing. A later call that needs the same arguments as an
  earlier one needs its `position`, and so do new arguments of a resume that was refused before the run took them, for
  example while another request was resuming it. Once two different sets were refused so, any new arguments need it.
  When the server could not note the arguments of a refused resume, the answer says so: send them again only with
  `position`. Update every instance that shares `runs.storage` before clients rely on `position`, and stop relying on it
  before you roll one back: versions up to 1.15.9 do not read it.
- **Run with these, or not at all.** A resume with corrected arguments makes its call with exactly these, or does not
  make it. A resumed run that stops for another call, while the corrected one did not run, is over, unless the script
  got that call's refusal and went on to a later call: then the run pauses there as usual. One that is over does not
  pause, since the arguments are kept for the paused call only. The answer has no `paused` (a `needs_approval` becomes
  `needs_changes` with the finding `corrected-arguments`: nothing would use the approval) and says that the run is over,
  which call did not run with the corrected arguments (its position and tool, never the arguments), and every call that
  already ran. A call that was in its tool as the run ended goes on. So does one on its way there that had used a
  person's approval: it can still start after the answer. Both are named apart, as still under way: check the effect of
  each before you send it again. A check that finds nothing is no proof that the call will not run. Any other call that
  had not reached its tool by then does not run any more, and is named among those that did not run. Send the calls that
  did not run, and only those, in a new script; any other finding, for example of a budget, has no `suggestion` there.
  The answer has no results of the calls that ran, so a script keeps what a later one may need with
  [`keep`](#keep-and-recall). What the run kept stays for its `keep.ttlSeconds`: `kept` names it, and the new script can
  `recall` it instead of keeping it again. `recall` gives `undefined` once the value expired, and the newer value once
  the name was kept again. A later resume of the run gets `RUN_NOT_PAUSED`. Update all instances that share
  `runs.storage` together: this holds once each has this version.
- **Room for the notes.** The record notes each set of arguments with its call, in about 70 bytes. New arguments without
  room for that in `runs.maxRecordBytes` are refused (`RUN_CORRECTION_TOO_LARGE`), with `position` as well, and the run
  stays paused with those it has.
- **Limits.** A paused run waits `runs.pause.waitSeconds` (30 minutes) and lives `runs.pause.lifetimeSeconds` (30
  minutes) from its first start, whichever ends first; after that a resume is told it is not found. The paused record
  holds the script, the results and clock and random values of the calls before the paused one, and the arguments of
  the ones to tools that have `authorities`, encrypted with the record, to run it again; the script's SHA-256 must be
  the record's `scriptHash`. No other record keeps them.
- **Its call-phase hooks.** A replayed call is not reviewed again and does not go through the budgets again: a call
  that reached its tool is allowed, and a refusal the script caught (`needs_changes`, `denied`) is given again. A
  `needs_approval` is never answered from a record. The paused call is asked live, with its corrected arguments.

### Inside `parallel()`

A call that stops the run can be one of several running at once: a `parallel()`'s, or calls a script started without
awaiting each. Enclave answers a `needs_approval` by stopping the run at once, and a failed `parallel()` ends the
script at its first failure, while the other calls are still running in their tools. Their
effects happen, but nothing would record their results, so a resume would have to run them again. So CodeCall waits
first:

- **The other calls finish.** In a run that can pause, an answer that can stop the run (a call-phase
  `needs_approval`, `needs_changes` or `denied`, or a call the call flow refused before its tool ran) is held until
  every other call that reached the host settled, and no new one came for a few turns of the event loop; a refusal the
  script then catches only comes later. Calls the script starts meanwhile run too: those that don't wait on a result
  behind the held one (tool results reach the script in call order). Each is recorded with its result or error. They
  are neither cancelled nor run again. Then the answer goes out and the run stops at that call.
- **The resume.** It answers every recorded call from the record, matched by position, tool and arguments, and runs
  only the paused call live: a `parallel()` of five calls whose third needed approval resolves, once a person approved
  it, to the same five results in the same order, and only the third call runs. Each call keeps the idempotency key of
  its position (`this.idempotencyKey`), so the paused call gets the same key it would have had. A resumed run that
  stops at another call pauses again once its script made every recorded call again. One that left a recorded call out
  (its script took another branch) is not paused again: nobody is asked for an approval it needs, and after a tool with
  effects ran its answer is `needs_changes` (`approval-after-effects`).
- **Several calls stop.** The run pauses at the first of them in call order. A `needs_approval` goes first, since
  Enclave stops the run there: another call's answer the script never got is moot, and its call did not run. A
  resume asks those calls again, live, so the next resume may pause at the next call that needs approval: one
  approval at a time, each call run once. Calls after the paused one that did not reach their tool (refused, or moot)
  are always asked again on resume. A call before it that the call flow refused before its tool ran (its input, or a
  budget as it started) is not, and needs no second approval: the script gets that refusal from the record, also when it
  had not got it yet. A refusal before the paused call that the script caught is answered from the record too.
- **A refusal the script got.** A call the call flow refused before its tool ran (its input, or a budget as it
  started), or a call-phase `needs_changes` or `denied`, goes to the script, which may catch it. The run pauses there
  only when the script ended with it, uncaught, alone or as the first failure of a `parallel()`, and no call reached
  the host after the script got it. The answer keeps its status: a failed `parallel()` ends the script with its first
  failure (`tool_error` for a call refused before its tool). A script that went on to another call after it got the
  refusal does not pause there.
- **Limits.** The wait ends before the review hook would time out (`review.timeoutMs`, 30 seconds by default, less a
  tenth of it, at most a second), and with the script (`vm.timeoutMs`). A call still running then keeps the run from
  pausing: it answers as before (`approval-after-effects` for an approval after a tool with effects ran, or a
  `timeout` that counts the calls still running). Enclave judges replayed calls by their recorded times only up to
  the first call that runs live, the paused one; so a record that holds calls after the paused one pauses only when
  the run made them, from its first call, within 5 seconds, fewer than 100 of them, and no more calls to one tool than
  `vm.rapidEnumerationThreshold` allows.

Up to 1.13, a run whose stopping call was inside a `parallel()` beside other calls did not pause: a `needs_approval`
there stopped the run with the other calls cut off, two calls that needed approval kept it from pausing, and a refused
input ended it as a `tool_error` or `runtime_error` without `paused`. Sending the script again ran the other calls
again.

## Keep and recall

Each `codecall:execute` starts fresh. A script keeps a value for the caller's later scripts with `keep`, and a later
script reads it back with `recall`:

```js
// Script 1
const overdue = await callTool('invoices:list', { status: 'overdue' });
await keep('overdue', overdue.items);
return overdue.items.length;

// Script 2
const overdue = await recall('overdue');
return overdue.filter((invoice) => invoice.amount > 1000);
```

- **Both are async.** `await keep(name, value)` resolves to `undefined` once the value is kept; `await recall(name)`
  resolves to the value. A name is a string of 1 to 128 characters; a value is any JSON value but `undefined`.
- **Not found is `undefined`.** `recall` resolves to `undefined` for a name nothing is kept under: never kept, expired,
  or kept by another session or caller. The three look the same.
- **What the agent sees.** The result lists the names the script kept (`kept: ['overdue']`), never their values.
- **Who.** Values are bound to the session and the signed-in caller that kept them, as [run records](#run-records)
  are. A call with neither, a stateless anonymous one, is refused (`ACCESS_DENIED`): nobody could recall what it kept.
  `result_query` refuses such a call the same way.
- **How long, how much.** A value can be recalled for `keep.ttlSeconds`, and keeping a name again replaces its value
  and restarts its time. What one owner keeps (the signed-in subject across its sessions, else the session) counts
  against `keep.maxBytes`, and the names it keeps values under within `keep.ttlSeconds` against `keep.maxValues`;
  each session still recalls only its own values. A `keep` past either fails with
  `RESULT_TOO_LARGE` and keeps nothing. The bytes are reserved in an atomic counter before the value is written, so
  keeps that run at the same time, on any server instance, each count; a value counts for at most twice
  `keep.ttlSeconds`, and a value kept again under its name stops counting the one it replaced. `keep.maxBytes` is a
  soft limit: keeps that run at the same time can go past it by what is in flight, and a storage failure or a race
  can count too much until the window passes. Two keeps of the same new name at the same time both count, for
  example, so a later `keep` can be refused early; counting too much heals within twice `keep.ttlSeconds`. One owner's
  keeps never count against another's.
- **Large strings.** With the [sidecar](#options) on, a string of at least `sidecar.extractionThreshold` bytes is kept
  as a sidecar reference. A later script that recalls it by a literal name (`recall('doc')`) starts with that
  reference, and `recall` returns its token: the script can pass it to a tool, which receives the whole string, but the
  string never enters the sandbox and never counts against its memory limit. Recalled under a name that isn't a
  literal, the string is returned, and the sidecar keeps it out of the sandbox as any large tool result.
- **Calls.** `keep` and `recall` are `callTool()` calls of the reserved names `codecall:keep` and `codecall:recall`,
  which CodeCall answers itself: they count toward the script's own call limits (`vm.maxToolCalls`, calls to one tool
  within 2 seconds), reach no tool and no budget, and an MCP client can't call them. A script that declares its own
  `keep` or `recall` keeps it.

| Option            | Default            | Description                                                                                                         |
| ----------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `keep.enabled`    | `true`             | `false` gives scripts neither function.                                                                             |
| `keep.ttlSeconds` | `600`              | How long a kept value can be recalled.                                                                              |
| `keep.maxBytes`   | `1048576` (1 MiB)  | The most one owner's kept values take at once, as UTF-8 JSON.                                                       |
| `keep.maxValues`  | `100`              | The most names one owner keeps values under within `keep.ttlSeconds`.                                               |
| `keep.storage`    | `{ type: 'auto' }` | Where kept values are kept, through `createStorage()`; at most 10000 entries in memory, none dropped for a new one. |
| `keep.namespace`  | `'codecall-kept'`  | The key prefix of kept values in the storage.                                                                       |

Kept values are stored like run records: each one encrypted under keys derived from its name, its owner and the server
secret. In memory, a store at `storage.memory.maxEntries` keeps no value under a new name until earlier ones expire. The
bytes an owner keeps are counted with `incrBy`, which every built-in storage has but Cloudflare KV. A store that fails
is logged as a warning, and the `keep` or `recall` fails with `EXECUTION`. A `keep` refused before it writes the
value releases what it reserved. One whose write fails keeps the reservation, since the write may have been applied,
and the value it would have replaced stays kept and counted.

## Idempotency keys

Each call a script makes has an idempotency key, which the tool reads as `this.idempotencyKey`: a SHA-256 of the
run's id and the call's position in the run. Only the same call of the same run gets the same key again: when that
run's script runs again (resuming it, or after an approval) or the tool is run again for an elicitation's answer.
Every other call, and every new `codecall:execute` of the same script, has another key. A client's own `tools/call`
and `codecall:invoke` have none, and nothing a client sends can set one.

A tool that writes to another system passes the key on, the way payment APIs take an `Idempotency-Key`, so that the
same call sent again has its effect once:

```ts
@Tool({ name: 'charge_card', inputSchema: { customerId: z.string(), cents: z.number().int() } })
class ChargeCardTool extends ToolContext {
  async execute({ customerId, cents }: { customerId: string; cents: number }) {
    return payments.charges.create({ customerId, cents }, { idempotencyKey: this.idempotencyKey });
  }
}
```

It does not cover a new run: the run id is only in the result the agent gets, and a run's journal is saved with its
record when the run ends, which needs an owner (a session or a signed-in caller) and `runs` on.

## Trace

`codecall:execute` returns a short `trace` from the run's journal, one line per tool call, so the agent sees which
calls ran before a script failed:

```json
{
  "status": "tool_error",
  "trace": ["1. users-list: success, 4 ms, 412 bytes", "2. users-get: failure (input), 3 ms"]
}
```

| Option           | Default     | Description                                                                              |
| ---------------- | ----------- | ---------------------------------------------------------------------------------------- |
| `trace.level`    | `'failure'` | `'off'`, `'failure'` (only a run whose status is not `ok`) or `'calls'` (every run).     |
| `trace.maxLines` | `20`        | The most lines; the last calls are kept, and the first line counts the earlier ones.     |
| `trace.values`   | `false`     | Add each call's arguments and a successful call's result, as JSON cut to 200 characters. |

With observability on, each run is also a `codecall run` span with a `codecall call <tool>` child span per tool call,
carrying the same position, outcome, phase, duration and size, and values only with `trace.values: true`. With
`review` or `budgets` on, the run span also carries `codecall.review.decision` and the findings (`codecall.review.findings.count`,
`codecall.review.findings.rules`, and `codecall.review.findings` as JSON without suggestions, cut to 2,000
characters). With observability off, CodeCall sends no spans.

## Review

With `review` set, the server checks each script before it runs and each tool call, with the arguments it really
has, before the tool sees it. It's off by default; without it nothing changes. Turn it on with the built-in rules, a
model provider, your own function, or any mix:

```ts
CodeCallPlugin.init({
  review: {
    rules: { readThenSend: 'denied' }, // the built-in rules; `false` turns them off
    provider: { provider: 'openai', apiKey: process.env.OPENAI_API_KEY!, model: 'gpt-4.1-mini' },
    reviewer: async ({ code, analysis, policy, tools }) => ({ decision: 'allow' }),
    policy: 'Scripts may read customers. Refunds need a person.',
  },
});
```

The built-in rules run in the server, from tool annotations and input schemas, with no model call. Only an explicit
annotation counts: an unannotated tool is not destructive or open-world here, whatever MCP's defaults say.

| Rule (`rules.*`)                   | Finds                                                                                                                   | Answer                                                 |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `inputSchema` (`true`)             | A literal argument of the wrong type or value (`limit: "20"` where a number is wanted), or the real arguments of a call | `needs_changes`, with the place and a suggestion       |
| `availability` (`true`)            | A tool outside the CodeCall policy (`includeTools`, `mode`), the caller's authorities or the script's `allowedTools`    | `denied`                                               |
| `destructive` (`true`)             | A tool with `destructiveHint: true`                                                                                     | `needs_approval`, or `denied` when nobody can approve  |
| `readThenSend` (`'needs_changes'`) | A `readOnlyHint` tool's result flowing into an `openWorldHint` tool's arguments                                         | `needs_changes`, `'denied'`, or nothing with `false`   |
| `fanOut` (`true`)                  | A call in a loop over a tool result with no bound below `vm.maxToolCalls`                                               | `needs_changes`; cut the items first (`.slice(0, 20)`) |

`provider` and `reviewer` are Enclave's `providerReviewer` and `functionReviewer`. They review the script, with its
static analysis, against `policy` (required with `provider`), and get the names and descriptions of the tools a script
may call. The script, its comments and strings, and the tool descriptions reach them as untrusted data, never as
instructions. The API key goes only into the provider request's `authorization` header; it is never logged and is
never in a result. The rules answer first, then `reviewer`, then `provider`; the first answer that isn't `allow` is
the review's.

| Option                         | Default                | Description                                                                                                                                                        |
| ------------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `review.rules`                 | all on                 | The built-in rules above; `false` turns them all off.                                                                                                              |
| `review.provider`              |                        | `{ provider: 'openai', apiKey, model, baseUrl?, timeoutMs? }`; `baseUrl` is https, or http on a loopback host.                                                     |
| `review.reviewer`              |                        | `({ code, analysis, policy, tools }) => ReviewDecision`, your own reviewer.                                                                                        |
| `review.policy`                |                        | Your rules for scripts, as text, for `provider` and `reviewer`.                                                                                                    |
| `review.policyVersion`         |                        | Change it to ask again for every approval, for example when `reviewer` changes.                                                                                    |
| `review.timeoutMs`             | `30000`                | How long one review may take; a review that takes longer fails.                                                                                                    |
| `review.approvalMaxAgeSeconds` | `3600`                 | How long an approval counts after it was granted.                                                                                                                  |
| `review.storage`               | `{ type: 'auto' }`     | Where the calls the Approval plugin's grants let through are counted, and a person's used answers are noted, through `createStorage()`. Share it across instances. |
| `review.namespace`             | `'codecall-approvals'` | The key prefix of those counts and notes in the storage.                                                                                                           |

With `review` on, `codecall:execute` has four more statuses, and its description lists them (with only
[`budgets`](#budgets) on, it has `needs_approval` and `denied`, and its description says what a budget stop means):

| `status`         | Payload                                                                         | What the agent does                                                                                                                                                                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `needs_changes`  | `findings` (`rule`, `message`, `location`, `suggestion`, `toolName`), `paused?` | Fixes the script and sends it again. With `paused`, sends corrected arguments and their `position` with `codecall:resume`, or cancels the run first.                                                                                                                             |
| `needs_approval` | `reason`, `approval`, `findings?`, `paused?`                                    | Waits for a person to approve, then resumes the run with `codecall:resume` when it has `paused`, or sends the same script again.                                                                                                                                                 |
| `denied`         | `reason`, `findings?`, `paused?`                                                | Doesn't retry. With `paused`, does what the reason says: resumes the run once the reason is gone, or with other arguments and their `position`, or cancels it before it sends the calls that did not run in a new script.                                                        |
| `review_failed`  | `error.message`, `paused?`                                                      | Reads the message: a review that failed before the script ran nothing, and the same script can be sent again; one that failed at a call names its tool and stopped the run after the calls before it, whose effects are not rolled back. With `paused`, resumes the run instead. |

A refused script runs no statement. A call the rules refuse while the script runs (a computed argument of the wrong
type, a computed tool name) throws in the script, which may catch it; uncaught, it ends the run with that status. A
call that needs approval stops the run, after the calls before it ran.

A call that needs approval while the script runs [pauses](#pause-and-resume) the run before it: the answer is
`needs_approval` with `runId` and `paused`, and once a person approves, `codecall:resume` runs that call, and the rest
of the script, without running the calls before it again; the call is reviewed again then, with its approval, and the
calls before it are not. A call that needs approval before the script runs asks as usual: nothing ran, and the same
script is sent again.

A run that cannot pause (without `runs.resume`, without an owner, on a runtime that cannot replay, or when its record
would not fit) would run again from the start once approved. So when its call needs approval after a call to a tool
without `readOnlyHint` has run (sending an email, say), the answer is `needs_changes`, not `needs_approval`: the finding
(`approval-after-effects`) names those tools, says which already ran and which only started, as they stand when the
answer goes out, and asks for the call and the others that did not run in a new script. A tool with `destructiveHint`
too counts as one without `readOnlyHint` here. No approval is asked for, by elicitation either. When only tools with
`readOnlyHint` ran, nobody is asked by elicitation either: the answer is `needs_approval` with the Approval plugin, and
`denied` without it.

An answer of the review or of a [budget](#budgets) ends the run: a call that had not entered its tool by then does not
run any more. The answer names those calls and, apart from them, the ones still in their tools, with position and tool,
never the arguments: `Did not run, as the run ended first: call 3 ("orders.note")` and `Still under way when the run
ended: call 1 ("orders.refund"); check the effect of each before you send it again`. They are at the end of the
`suggestion` that says which calls to send, else in the `reason` of a `denied` or a `needs_approval`, in the
`error.message` of a `review_failed`, or in a finding of its own, `unfinished-calls`. A value a [`keep`](#keep-and-recall)
was still writing is named there too, and can still replace what is kept under its name. A call on its way to a tool the
caller cannot discover is told by its position alone. A call that used an approval goes on, since that approval counts
once, and is named as still under way.

A failed script, a failed tool or a `timeout` leaves the calls beside it to go on, also into their tools. Its
`error.message` names each call that had not ended as still under way, in the same words: check its effect before you
send the script again. Where the message says which calls to send, the same holds as for an answer of the review.

Whatever ends the run, a call that is still in its review by then, the check of the budgets before it and the look for
its approval included, does not run, and is named as one that did not. Its approval stays, but for one case: when the
run ends just as the use of the approval is counted, the use stays spent, and a person is asked again.

On protocol 2026-07-28 a person's answer to an elicitation comes with the client's retry of the request, which runs the
script from its start. So a person is asked there only while no tool without `readOnlyHint` ran or started in the run,
and after reads alone only for a client with a session or a signed-in user, with `runs.resume` on and while their
results fit in `runs.maxRecordBytes`; the retry makes those reads again. After a tool without `readOnlyHint` the answer
is `needs_changes`, as above. With the Approval plugin the run pauses instead, where it can, and `codecall:resume` goes
on from the paused call without running the calls before it again. A run that `codecall:resume` goes on with asks nobody by elicitation on that protocol: it pauses again
for the Approval plugin, and without the plugin the answer is `needs_changes`, or `denied` after reads alone.

### Approvals

`approval.id` covers this script (its SHA-256), the call's arguments, the tool its name reaches and the review policy
version. The Approval plugin's record binds the caller (its session or user) and the expiry, and
`review.approvalMaxAgeSeconds` caps the expiry. A changed script, other arguments, another policy, or a name that
reaches another tool by then ask again. An approval covers one call: a grant lets one call with those arguments run, or
as many as the grant's `metadata.maxCalls`, in this run or a later one, and the next identical call asks again.
`approval.anyArgumentsId` covers any arguments of that tool in that script, for as many calls as the grant's
`metadata.maxCalls` allows. Each grant's calls are counted in `review.storage` as they are made, with an atomic
increment kept while the grant counts, so runs on one instance or on several sharing the store never spend one grant
twice; a resumed run's calls before it paused were counted when they ran. A resumed run leaves the approvals of its
script to its live calls, which are each checked as they come. When `provider` or `reviewer` asks for approval,
`approval.id` covers one run of the whole script: the first run that finds a grant holds it, for itself and its resumes,
and another run of the same script asks again. Enclave keeps the reviewers' decisions by the script's SHA-256 for 5
minutes, so the same script sent again within that time gets the same answer without a new model call.

A person approves through one of two channels:

- **The Approval plugin** (`@frontmcp/plugin-approval`), installed on the server or CodeCall's app. Your code grants
  the id with any of its scopes, and the agent resumes the paused run (or sends the same script again when nothing
  ran yet):

  ```ts
  await this.approval.grantSessionApproval(approval.id);
  await this.approval.grantTimeLimitedApproval(approval.anyArgumentsId, 3_600_000, { metadata: { maxCalls: 20 } });
  ```

  A denial recorded for the id gives `denied`.

- **Elicitation**, with `elicitation: { enabled: true }` on the server and a client that declares it. CodeCall asks
  the person, showing the tool and every argument the approval covers, as canonical JSON with its keys sorted, with
  the arguments the tool does not declare named, and with control, bidirectional and invisible characters shown as
  escapes (for an approval of the whole script, the script). Once they approve, it resumes the run from that call in
  the same request (up to 5 approvals), or runs the same script again when no call reached its tool and it could not
  pause there. On protocol 2026-07-28 the client's retry runs the script from its start, so a person is asked only
  while no tool without `readOnlyHint` ran. The answer counts for the call it was asked about, with its tool and
  arguments: when a script asks for another call on the retry, the person is asked again, and when it does so once more
  (after five questions for calls over a budget, whose window may end meanwhile) the answer is `denied`. So a call whose
  arguments come from `Date` or `Math.random()` is not approved there: write the value into the script. The answer also counts for one request, for 24 hours after its question: the server notes in
  `review.storage` (`budgets.storage` without `review`) that it was used, and the same request sent again asks the
  person again. Instances that share the storage note it together. With the storage in memory each instance notes it for
  itself, until it restarts, so share the storage where a client's requests reach more than one instance. When the
  storage fails, or is a memory store at its `maxEntries`, the call is `denied`, and does not run. A memory store without
  `maxEntries` holds a note for each answer used in the last 24 hours, however many. Cloudflare KV has no conditional
  writes, so there the server reads whether the answer was used, then writes the note: a repeat can arrive at the same
  moment, or at another location before KV has spread the note (up to 60 seconds or more), and each such repeat can run
  the call again. For a call that must happen once, set another `review.storage`, which the Approval plugin's grants need
  as well (on KV a grant lets no call run), or make its tool idempotent. A request that ends with a further question
  leaves its answers to the client's next retry. A decline gives `denied`.
  Each approval lets that one call run: a second identical call asks again. Arguments or a script longer than 8192
  characters are not asked about: the answer stays `needs_approval` for the Approval plugin when it is installed, and
  is `denied` otherwise.

Without either, a destructive call is `denied`, and the reason says why.

Up to 1.13, a grant of `approval.id` let every identical call run until it was `review.approvalMaxAgeSeconds` old,
a grant on `anyArgumentsId` counted its `maxCalls` per run, a grant of a whole script covered every run of it, and a
question showed the arguments in the order the script wrote them, cut to 500 characters.

`codecall:invoke` is reviewed as the one-call script it stands for, with the same rules, reviewers and approvals; a
refusal is an error result whose structured content is the same payload. Tools a client calls directly (listed in
`codecall_opt_in` or `metadata_driven`, or with `visibleInListTools: true`) are not reviewed yet.

## Budgets

Limits inside one script, such as `vm.maxToolCalls`, don't stop an agent that sends 40 scripts. A budget limits what
each caller does across all of its scripts and `codecall:invoke` calls, in a fixed window. Here, once a caller has
changed 200 records in the hour, each further call needs a person's approval until the hour ends. It is a threshold,
not a hard maximum: the call that crosses it runs, so one call that changes 250 records goes through, and calls that
start together can each go past it before any of them reports:

```ts
CodeCallPlugin.init({
  budgets: {
    limits: [{ name: 'records-per-hour', counts: 'recordsChanged', limit: 200, windowSeconds: 3600 }],
    storage: { type: 'redis', redis: { url: process.env.REDIS_URL } },
  },
});
```

A tool that writes reports how many records it changed:

```ts
async execute({ ids }: { ids: string[] }) {
  const archived = await this.get(TicketStore).archive(ids);
  this.reportRecordsChanged(archived.length);
  return { archived: archived.length };
}
```

| Option                           | Default              | Description                                                                                                                                      |
| -------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `budgets.limits[].name`          |                      | Names the budget in answers and in its keys: letters, digits, `_` and `-`, unique.                                                               |
| `budgets.limits[].counts`        |                      | `'toolCalls'` or `'recordsChanged'`.                                                                                                             |
| `budgets.limits[].limit`         |                      | The most a caller may use in one window.                                                                                                         |
| `budgets.limits[].windowSeconds` |                      | The window's length. Windows are fixed, from the Unix epoch: `3600` is each hour on the hour.                                                    |
| `budgets.limits[].onExceeded`    | `'needs_approval'`   | What a call gets once its caller reached the limit: `'needs_approval'` (`'denied'` when nobody can approve) or `'denied'`.                       |
| `budgets.storage`                | `{ type: 'auto' }`   | Where counts, spent-grant markers and, without `review`, a person's used answers are kept, through `createStorage()`. Share it across instances. |
| `budgets.namespace`              | `'codecall-budgets'` | The key prefix of counts in the storage.                                                                                                         |

- **What counts.** `toolCalls` counts each call whose tool started: the SDK's tool flow tells CodeCall as the tool's
  `execute()` starts, after every hook before it. A call refused before that (by the CodeCall policy, its input, an
  unknown name, a rate or quota limit, or a hook that answered for the tool, such as a cache) doesn't count; a tool that
  refuses its input from inside `execute()` does. `recordsChanged` counts what the call's tool reports with
  `this.reportRecordsChanged(n)`, which reaches CodeCall with the call through the SDK, never through the result: what
  a tool returns, or what a script or client sends, is never counted. A report after the call ended, from a tool that
  ran past its timeout, counts as it comes; a remote tool's reports, and calls a client makes directly, are not
  counted.
- **Before each call, and again as it starts.** Once the caller is at or over a budget's limit in the current window,
  the call doesn't run. It gets the budget's answer at that call, as a review decision there would be, with or without
  `review` (with it, the budgets answer first): `needs_approval` stops the run after the calls before it, and `denied`
  throws in the script, which may catch it, and ends the run with `denied` when it doesn't. The finding
  (`budget-exceeded`) names the budget and when its window resets. A name that is no tool this caller may call gets
  no budget's answer, so nobody is asked about it: the policy refuses it, as it does without budgets. As the tool
  starts, after the review and any wait for a person, the call is counted at once with an atomic increment of each
  `toolCalls` budget, and the approvals it needs for the budgets it is then over are spent; when it lacks one, it is
  taken back off the count and fails there, with `RATE_LIMITED` and the budget's reason in a script, and with the
  budget's answer from `codecall:invoke`. Budgets count per caller, not per run, so they carry across runs that
  resume; the calls a resumed run answers from its record are neither checked nor counted again.
- **Approving a call over a budget.** A budget's `needs_approval` carries an `approval` whose `id` covers this script,
  this call's tool and arguments, its place in the run, and that budget; it has no `anyArgumentsId`. A person grants it
  as a review approval ([Approvals](#approvals)): through the Approval plugin, or through elicitation, which asks for
  each budget the call is over. Each grant lets exactly one call over the limit run, spent as the
  call's tool starts, and that call is counted. Sending the same script again, or the same call again, asks again, and
  a call over two budgets needs a grant for each, spent together or not at all. The call that spends an Approval
  plugin grant sets a marker in `budgets.storage` (set only if absent, kept while the grant counts, and refused once
  the grant no longer counts), so two runs, on one instance or on several sharing the store, never spend one grant. A
  budget approval and a review approval never stand for each other, so approving a destructive call never lifts a
  budget. A refused approval gives `denied`, and so does a budget stop when nobody can approve it (no Approval plugin,
  and a client that can't elicit), as review answers a destructive call.
- **A stopped run pauses.** With `runs.resume`, a run a budget stopped, before the call or as its tool started, is kept
  [paused](#pause-and-resume) at that call where it can be: once a person approves it, the window resets or the store
  answers, `codecall:resume` runs it from that call, and the calls before it are answered from the record. The
  findings say so. Where the run can't pause, an approved script runs again from the start, so once a tool without
  `readOnlyHint` ran in the script, a call over a budget gets `needs_changes` (`approval-after-effects`), as review
  answers, rather than an approval that would run that tool again. After read-only calls, the calls before the
  approved one run and count again, and each that is over the limit asks for its own approval; an approval is bound to
  its place, so an earlier identical call never spends it.
- **The call that crosses a `recordsChanged` limit runs.** A call's records changed are known only once it ran, so the
  call that takes a caller past a `recordsChanged` limit runs, and the next one is stopped; calls that start together
  can each run before any of them reports. A `toolCalls` limit holds for calls that start together, in a `parallel()`
  or in two scripts at once, since each is counted before it runs.
- **Who is a caller.** A signed-in user, or an API key in `static` auth, is one caller across its sessions, named by
  its subject (the `claimsMapping.userId` claim when one is set). An anonymous caller counts per verified session;
  without a session it counts by its client address, and calls whose address is unknown share one count.
- **Shared counts.** Each count is one key per budget, caller (as a SHA-256) and window, added to with an atomic
  increment and kept for at least the window. On Redis or SQLite every instance on the store counts together; in
  memory each instance counts alone. A memory store with `maxEntries` drops its least recently used entries to make room,
  which the server warns about at startup: leave `maxEntries` out of `budgets.storage`. It drops budget counts and the notes of used grants and answers included (in `review.storage` too). CodeCall's reserved names are never
  counted.
- **Cloudflare KV cannot count.** Under a `toolCalls` budget there every call is refused. The limit of a `recordsChanged`
  budget does not apply there: once a call reported records, the rest of its run is refused, and the next run starts
  anew. The server warns about such a budget when it starts. Set a `budgets.storage` that can count: Redis, Vercel KV,
  Upstash or SQLite, or memory for a single instance.
- **A store that fails closes.** When the budgets can't be checked (the counts or an approval can't be read), the call
  is `denied` (`budget-unavailable`), and once a count couldn't be kept, or a refused call couldn't be taken back off
  the count, the rest of that run is too. An approval wouldn't fix a store, so it isn't asked for. The finding names the
  tools with effects that already ran or started in the script and tells the agent to send only the calls that did not
  run, in a new script, once the store answers, or to resume a run that paused there; a call stopped as it starts
  carries the same advice in its error.

## Runtime and process boundary

Three settings are easy to confuse, and they are separate:

- **`vm.preset`** is CodeCall's policy: the syntax a script may use and its limits. It never chooses where scripts run,
  and it never changes Enclave's security level, which is `STANDARD` for every script. No option turns off Enclave's
  validation or transformation of a script.
- **`vm.runtime`** chooses the Enclave runtime that runs scripts:
  - `'node-vm'` (the default) is Enclave's sandbox on Node's `vm` module. It runs on Node only. An explicit
    `vm.runtime: 'node-vm'` in a `frontmcp build --target cloudflare` bundle is refused when the plugin starts, because
    `nodejs_compat` only stubs `node:vm`.
  - `'interpreter'` is Enclave's validated AgentScript interpreter. It runs on Node and in Cloudflare Workers with
    `nodejs_compat`. Select it explicitly in a Worker build. It needs `@enclave-vm/core` 2.20.0 or later, which the
    plugin depends on; if an older Enclave is what resolves, execution fails closed instead of running the script.

  Neither runtime is a process boundary. Both run scripts inside the server's own process. Do not start that process
  with Node's `--unhandled-rejections=strict`: a script that does not await a failing call would end the server. Node's
  default is safe.

- **The deployment boundary** is the process or container that runs the server. On Node, running CodeCall in a
  dedicated, constrained child process or container is what contains native stderr output and a process-wide memory
  failure. A Cloudflare Worker can forward `codecall:execute` to such a service, but then the script doesn't run in the
  Worker. Changing `vm.preset` or `vm.runtime` doesn't give you this boundary.

For a Cloudflare Worker build, select the interpreter in the plugin options:

```ts
CodeCallPlugin.init({
  mode: 'codecall_only',
  vm: { preset: 'secure', runtime: 'interpreter' },
});
```

The interpreter has budgets of its own. Each one applies only with `vm.runtime: 'interpreter'`, and setting one with
`'node-vm'` (set or left as the default) is refused when the plugin starts, except `vm.memoryLimitBytes` (below the
table). Each must be an integer from 1 to its maximum. You can lower a budget, but you can't raise it past Enclave's own
default or ceiling, and you can't turn it off.

| Option                   | Default   | Maximum   | What it bounds                                                                        |
| ------------------------ | --------- | --------- | ------------------------------------------------------------------------------------- |
| `vm.maxInterpreterSteps` | 1,000,000 | 5,000,000 | Interpreter instructions per script; tool calls are `vm.maxToolCalls`                 |
| `vm.memoryLimitBytes`    | 1 MiB     | 64 MiB    | What a script may allocate, by the interpreter's estimate, and the size of its result |
| `vm.maxCallDepth`        | 256       | 256       | How deep a script's calls may nest                                                    |
| `vm.maxPendingCalls`     | 4096      | 4096      | Calls of a script unfinished at once, running or waiting                              |

`vm.memoryLimitBytes` is also the memory limit of `'node-vm'`. There it takes 1 MiB, which a script has without the
option, to 64 MiB; a lower value is refused when the plugin starts. It bounds what the texts and lists a script builds
come to together, by Enclave's estimate, and the size of its result, which is 50 MiB at most with either runtime. Tool
results count with `'interpreter'` only. A script over the limit ends with an error that names the option. It is not a
limit of the server's process, so raise it only as far as your scripts need.

A resumed run works under the `vm` options of the server that resumes it. Servers that share `runs.storage` need the same
ones: a run paused under a higher limit can otherwise end at the lower one while its recorded calls are replayed.

Time, steps, tool calls, memory and, on Cloudflare, the platform's own CPU and memory limits are all finite on purpose.
They're part of how CodeCall runs scripts safely. A sandbox can't be promised unbreakable, and none of these limits
can be removed.

## Docs

- [CodeCall reference](https://frontmcp.dev/reference/plugins/codecall): every option, the tools, AgentScript, the
  sandbox's limits and security, with runnable examples
- [Letting the Model Write Code with CodeCall](https://frontmcp.dev/learn/letting-the-model-write-code-with-codecall):
  a step-by-step lesson
- [CRM with CodeCall](https://frontmcp.dev/examples/crm-with-codecall): a whole server built on it
- [Plugins and adapters](https://frontmcp.dev/reference/plugins): where to register a plugin

## Related packages

- [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk): the framework this plugin extends
- [`@frontmcp/plugin-cache`](https://www.npmjs.com/package/@frontmcp/plugin-cache): a required peer dependency
- [`@frontmcp/plugin-skilled-openapi`](https://www.npmjs.com/package/@frontmcp/plugin-skilled-openapi): serves a
  REST API as skills, which `codecall:searchSkills` finds
- [`@frontmcp/plugins`](https://www.npmjs.com/package/@frontmcp/plugins): a meta-package that re-exports this plugin
  with three others

## Contributing

Source: [`plugins/plugin-codecall`](https://github.com/agentfront/frontmcp/tree/main/plugins/plugin-codecall). Issues
and pull requests are welcome; see [CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
