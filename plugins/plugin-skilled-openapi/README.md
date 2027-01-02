# @frontmcp/plugin-skilled-openapi

Serves a REST API to the model as a few named **skills** instead of one tool per endpoint. You describe the API in a
**bundle**: its services, credentials, operations, and skills that each group some operations with instructions. The
model sees four tools: `search_skill` finds a skill, `load_skill` reads its instructions and the operations it offers,
`execute_action` runs one of those operations, and `run_workflow` runs a short script that chains several. Each call is
checked, authorized and sent with credentials the model never sees. Use it for an API with too many operations to list as tools. For a small API, where
the model should see every operation, use the OpenAPI adapter in
[`@frontmcp/adapter-openapi`](https://www.npmjs.com/package/@frontmcp/adapter-openapi); the two work side by side.

[![npm](https://img.shields.io/npm/v/@frontmcp/plugin-skilled-openapi.svg)](https://www.npmjs.com/package/@frontmcp/plugin-skilled-openapi) [![License](https://img.shields.io/npm/l/@frontmcp/plugin-skilled-openapi.svg)](https://github.com/agentfront/frontmcp/blob/main/LICENSE)

## Install

```bash
npm install @frontmcp/plugin-skilled-openapi @enclave-vm/core @enclave-vm/ast
```

The plugin runs inside a FrontMCP server, so your app needs `@frontmcp/sdk`, at the same version as this package, and
Node.js 24 or later, or a web page (see [Browser](#browser)). Its peer dependency `@frontmcp/lazy-zod` comes with the
SDK. The other peers are optional:

| Package                                  | Enables                                                                                                                                                                                                                      |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@enclave-vm/core`, `@enclave-vm/ast`    | `run_workflow`. Without them, `search_skill`, `load_skill` and `execute_action` still work, and `run_workflow` answers `workflow execution unavailable: the @enclave-vm sandbox is not installed`.                           |
| `undici`                                 | `outbound.egressProxy` on Node.js. The plugin loads it only when that option is set.                                                                                                                                         |
| `@enclave-vm/browser`, `@enclave-vm/ast` | `run_workflow` in a web page. Without them, `run_workflow` there answers `workflow execution unavailable: the @enclave-vm sandbox is not installed. Install @enclave-vm/browser and @enclave-vm/ast to enable run_workflow.` |

## Usage

Register the plugin with `SkilledOpenApiPlugin.init()` (also the package's default export) in the `plugins` of
`@FrontMcp` or of an `@App`, and point it at a bundle:

```ts
import { SkilledOpenApiPlugin } from '@frontmcp/plugin-skilled-openapi';
import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'billing', version: '1.0.0' },
  apps: [],
  plugins: [
    SkilledOpenApiPlugin.init({
      source: { type: 'static', path: './billing.bundle.json', watch: true },
      requireSignature: false,
      credentials: { 'billing-token': process.env.BILLING_API_TOKEN! },
    }),
  ],
})
export default class Server {}
```

[`examples/basic`](https://github.com/agentfront/frontmcp/tree/main/plugins/plugin-skilled-openapi/examples/basic) is a
small server you can run, with an API of its own, a rule on an operation, and a test.

`requireSignature: false` lets an unsigned bundle load while you develop. In production, sign the bundle in CI, list the
public key in `trustedKeys`, and set `unprotectedOps: 'deny'`; see [Security](#security). For the credentials, see
[Credentials](#credentials).

A server runs one Skilled OpenAPI plugin. One bundle can describe several services, each with its own base URL and auth
binding, so put them in one bundle. A second instance, in the same `plugins` list or in another one (the server's and an
app's, or two apps'), makes the server fail at startup with a `DuplicatePluginError` that says so. To serve separate
bundles, give each its own app with `splitByApp: true`: each app is then a server of its own. Up to 1.11.0 a second
instance started without an error, and only one of the bundles was served.

`tools/list` then returns `search_skill`, `load_skill`, `execute_action` and `run_workflow`, and none of the bundle's
operations. After loading a skill, the model runs one of its operations with `execute_action`, or several with a
script:

```jsonc
// execute_action arguments
{ "actionId": "getInvoice", "input": { "id": "INV-1" } }
// result: the operation's data, as structuredContent
{ "id": "INV-1", "status": "paid" }

// run_workflow arguments
{ "script": "const invoice = await callTool('getInvoice', { id: 'INV-1' }); return invoice.status;" }
// result
{ "success": true, "value": "paid", "stats": { "durationMs": 12, "toolCalls": 1, "steps": 3 } }
```

## The four tools

| Tool             | Input                                                | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search_skill`   | `query`, `limit?` (default 20), `tags?`, `notQuery?` | Searches the skills and returns `{ skills: [{ skillId, name, description, score, bundleVersion }] }`, where `bundleVersion` is the version of the bundle the skill comes from. Its description lists the skills the caller may use, so the model sees what the server can do, and loads a skill it names with `load_skill` directly, without searching.                                                                                                                          |
| `load_skill`     | `skillId`, or `skillIds` (up to 10)                  | Returns the skill's markdown instructions and its `actions`, with their input and output JSON Schemas: the `actionId`s a script calls. `skillId` takes the name the catalog shows, or an id; `skillIds` loads several, under `skills`. Its description tells the model to load each skill once per conversation, and again only when its `bundleVersion` changes. Its `outputSchema` describes a loaded skill once, under `$defs`, and refers to it with `$ref` from both forms. |
| `execute_action` | `actionId`, `input?`                                 | Runs one action, with no script and no sandbox, and answers with its data. A failure is an error result (`isError: true`) whose text says why, and whose structured content is `{ ok: false, status, data?, error? }`.                                                                                                                                                                                                                                                           |
| `run_workflow`   | `script`                                             | Runs an AgentScript program (a subset of JavaScript) in the `@enclave-vm` sandbox. Each `await callTool(actionId, input)` calls an operation, and `callTool(actionId, input, { throwOnError: false })` returns `{ ok, status, data }` instead of throwing; the script's `return` value is the result.                                                                                                                                                                            |

For each `callTool`, and for each `execute_action` call, the plugin checks the caller against the operation's and
skill's `requiredAuthorities`, validates the input against the operation's `inputSchema`, asks the user when
[`confirm`](#asking-the-user-before-an-action) names the action, sends the request with the credential from the
bundle's auth binding, checks a JSON answer against `outputSchema`, and writes the audit records.
A failed call throws, which ends the script with `success: false`. A script may make up to 25 calls, run for up to
8 seconds, and return up to 8 MiB of JSON (8,388,608 characters); one that returns more fails with an error that says so.

**What a schema checks.** Every limit in `inputSchema` and `outputSchema` holds, also in a part without a `type`,
beside a `$ref`, `enum` or `const`, and in combined schemas. A few keywords can't be checked: `not` (other than
`not: {}`), `if` with `then` and `else`, a `$ref` that names nothing in the schema, a pattern JavaScript can't read, a
`type` that no value of the `enum` or `const` beside it has (of `type: string` with `enum: [1, 2]` only the `enum` is
checked), `unevaluatedProperties` or `unevaluatedItems` beside a combined schema, and `additionalProperties: false` for
the properties a combined schema adds. Each is left out by itself, and the rest of the schema is checked. When a bundle
is applied, the server logs a warning that names them:

```text
[bundle-sync] operation "createRefund" is not checked against inputSchema /properties/invoice/not; the rest of its schemas is checked
```

A call whose texts would take too long to match with the patterns of the operation is refused, and no request goes out: all
of them together can take 200,000,000 steps, about a second. Another warning names the patterns it finds to be too slow for
1,000 characters, such as `^([^,]+,?)+$`. `^[^,]+(,[^,]+)*,?$` takes the same lists, of any length. An answer with such a
text is not refused, as its request has been made: it is checked without the slow patterns of its output schema and what
depends on them, which is the schema for the names that one matches and the `additionalProperties` beside it, `maxContains`
where the `contains` has one, and that no second branch of a `oneOf` takes the answer. A debug line names the pattern.

`compileSkilledBundleFromOpenApi` leaves a mistake in the OpenAPI document (`type: int`, a pattern JavaScript can't read)
out of the bundle, so no warning names it. It throws for an operation a skill names that makes no tool, and, without a
`baseUrl`, for a first server whose URL has a query or a fragment or no host.

**Defaults.** The input is filled in with the schema's defaults before anything reads it, defaults inside an object that
is itself a default included. The operation's rule, the question `confirm` asks, the audit log and the request all use
those same values. A default is checked like a value the caller gave, and counts as present for `dependentRequired` and
`dependentSchemas`. `default: null` where the schema takes no `null` means that there is no default.

**Queries.** A query sends each value under the name of its own parameter, by the rules of the
[OpenAPI adapter](https://github.com/agentfront/frontmcp/blob/main/adapters/adapter-openapi/README.md#4-request-building).
A call that breaks one sends nothing and fails with `request build failed: …`.

A script can use `callTool`, `Math` and `JSON`, and no other global. One that names another, such as `fetch`,
`process` or `console`, is refused before it runs, with a message that names it as the script wrote it:

```text
AgentScript rejected: `fetch` isn't available in run_workflow. A script reaches the API only through `callTool(actionId, input)`, and can use `Math` and `JSON`.
```

Up to 1.11.1 such a script ran, and failed on Node.js with the sandbox's internal name for the global
(`'__safe_fetch' is not defined`).

When your API answers with an error status, the error includes its error body, so the model can correct the call. A
JSON body is compacted, a text body is kept as it is, and a body over 2 KB is cut and ends with `…`. The credential the
request was sent with is replaced with `[REDACTED]` wherever the body repeats it, percent-encoded or escaped too. So are
the value of each part of a credential such as `sid=…; theme=dark`, `id=…&secret=…` or `Token token="…"`, a `Bearer`
value, a JWT and the field the operation's credential is sent in. Any value of 4 characters or more counts, an ordinary
word too: with that cookie, `dark mode` in an error reads `[REDACTED] mode`:

```text
action "refundInvoice" failed with status 422: {"error":"refund_too_large","message":"Refund 500 exceeds the paid amount 120.","maxRefund":120}
```

Set `outbound.errorBodies: 'status-only'` for an API whose error bodies hold internal details: the error then names the
status alone, as up to 1.11.0.

To branch on a failure instead, call `callTool(actionId, input, { throwOnError: false })`. It returns
`{ ok, status, data }`: on success, `ok: true` and the data; on an error status, `ok: false`, the status and the error
body as `data` (a body over 2 KB as its cut text). A failure with no answer (authorization, input validation, timeout,
abort, an unknown action) has `status: 0` and an `error` string. AgentScript has no `try`/`catch`. The call is checked
and audited the same way: a failure is still audited as one.

A request that could not be made fails with its reason in development. In production the error names only what failed
and an error ID, and the server's log has the reason under that ID, as a warning: `auth resolution failed` (the
credential could not be read), `ssrf check rejected request` (the service's address is not allowed, or its name does
not resolve), `egress proxy unavailable`, or `request to the service failed` (no connection, or one that broke off):

```text
request to the service failed (error ID: err_5b0f6c1d2e3a4b59)
```

The audit record of the call has the reason too. A [credential resolver](#credentials) that has something to tell the
caller throws a `PublicMcpError`: its message is passed on, as `auth resolution failed: <message>`.

```js
const invoice = await callTool('getInvoice', { id: 'INV-1' }, { throwOnError: false });
if (invoice.status === 404) return { invoice: null };
return { invoice: invoice.data };
```

A workflow that fails (`success: false`) is an error result: `isError: true`, with the same `structuredContent`, so
an MCP client sees a failed tool call and the generated CLI's `run_workflow` exits 1. Up to 1.11.0 the result had no
`isError`, and the CLI exited 0.

When a script ends, whatever ends it, the plugin aborts the requests it still has in flight and sends none after, so a
request can't reach your API once the model has been told the workflow failed. A cancelled `run_workflow` call does
the same. An aborted request fails with `request aborted: <reason>`, such as `request aborted: the workflow ended before
the request finished`, and the audit log records it as a failed call. An operation's `timeoutMs` still applies within
the script's time limit.

An operation that several skills list runs when the caller satisfies the operation's rule and the rule of any one of
those skills, whatever the order of the skills in the bundle. `load_skill` judges each skill the same way, so the call
and the listing agree. A rule that depends on the action's input can't be judged until the call, though: `load_skill`
still lists such an action, and the call can be refused once its input is known.

Only the skills the caller may see count. The `skills:filter` flow decides which those are, as it does for
`search_skill` and `load_skill`: it hides a skill whose own `requiredAuthorities` refuse the caller, and any skill a
hook of the server's drops (a feature flag, a tenant's plan). An action that no skill the caller may see lists is
answered as an unknown action, the answer for an action that doesn't exist, as `load_skill` answers its skill as not
found; the audit log records it as a failed authority check. A workflow asks the flow once, when it starts, about the
bundle it runs on. Up to 1.11.0 such an action still ran when named, and one whose skill's rule refused the caller
answered `authority denied`.

`search_skill` and the skill catalog in its description list the skills that `skills/list` shows the caller. A list has
no arguments, so a skill whose `@Skill({ authorities })` rule leaves out a value of them (`input.env` with `neq`,
`notIn` or `not`) is listed. `load_skill` has no value for it either, so it answers such a skill as not found: write the
rule of a skill on the caller, not on `input.*`. With `auth.incrementalAuth`, a skill of an app the caller's token does not
name is in neither, and `load_skill` answers it as not found. The skills of the bundle belong to the app the plugin is
installed on; installed on the server, they need no grant.

### One action with `execute_action`

`execute_action` takes the `actionId` of an action `load_skill` listed and its `input`, and runs it without a script,
so it works without `@enclave-vm/core`. It runs the same checks as a script's `callTool`. On success its structured
content is the operation's data: a JSON object as it is, anything else under `value`; a bodyless answer, such as a 204,
has no structured content and a text that names the status. A failure is an error result, so an MCP client sees a
failed call and the generated CLI's `execute` exits 1:

```jsonc
// execute_action { "actionId": "refundInvoice", "input": { "id": "INV-1", "amount": 500 } }
{
  "isError": true,
  "content": [
    { "type": "text", "text": "action \"refundInvoice\" failed with status 422: {\"error\":\"refund_too_large\"}" },
  ],
  "structuredContent": { "ok": false, "status": 422, "data": { "error": "refund_too_large" } },
}
```

The text is the error a script's `callTool` throws: an authority denial, a failed input or output check, a timeout, an
unknown action, or the API's status and error body (as `outbound.errorBodies` allows). The structured content is what
`callTool(actionId, input, { throwOnError: false })` returns. Its annotations are `run_workflow`'s
(`destructiveHint: true`, `openWorldHint: true`), as it runs any action.

`execute_action` runs the action through its operation tool (below), with the caller's auth, so the `tools:call-tool`
hooks run for the operation's own call too. With `exposeOperationsAsInternalTools: false` there is no operation tool:
it runs the same checks itself, and the hooks run for the `execute_action` call only.

### Operation tools

With `exposeOperationsAsInternalTools` (the default), each operation is also an internal tool named
`<bundleId>.<operationId>`, which your own tools can call with `this.callTool()`. Clients can't list or call it. It
runs the checks a `run_workflow` call runs, authorization, the input and output schemas and the audit records, and
aborts its request when the tool call is cancelled or times out. It answers, without `isError`, with structured
content `{ ok, status, data?, contentType?, error? }`: on an HTTP failure, `data` is the API's error body, redacted and
cut to 2 KB, or left out with `outbound.errorBodies: 'status-only'`.

Up to 1.11.0 an operation tool skipped the output schema check and the audit log, so an answer that didn't match the
schema came back as `ok: true`, and its `data` on an HTTP failure was the API's whole error body, whatever
`errorBodies` said.

### Asking the user before an action

To have the user say yes before an action's request is sent, name the action in `confirm`. An action matches when any
rule names it: its HTTP method, a tag of its operation or of a skill that lists it, or its operationId. Without
`confirm`, nothing asks, as up to 1.11.0, so destructive actions keep running unasked until you configure it.

```ts
@FrontMcp({
  info: { name: 'billing', version: '1.0.0' },
  apps: [],
  elicitation: { enabled: true },
  plugins: [
    SkilledOpenApiPlugin.init({
      source: { type: 'static', path: './bundle.json' },
      confirm: { methods: ['DELETE'], tags: ['destructive'], operations: ['refundInvoice'] },
    }),
  ],
})
export default class Server {}
```

The question is an MCP elicitation, so the server needs `elicitation: { enabled: true }`, and the client shows it as a
yes/no form:

- **One action**, through `execute_action` or an operation tool, asks after the call is authorized and its input
  checked, and before its request: `Run voidInvoice: Void an invoice (DELETE /invoices/{id}) with {"id":"inv_1"}?`.
  A call that is refused or has invalid input doesn't ask. The question shows the whole input, defaults included, and
  writes characters that don't show, such as line breaks, zero-width and bidirectional ones, and spaces other than the
  ordinary one as escapes (`\u202e`).
- **A workflow** asks once, before its script starts, about the matching actions the script names as strings, such as
  `callTool('voidInvoice', …)`, and the caller may run. A yes covers every call of those actions in that run, so a
  script that voids twelve invoices asks once. It asks before the script because the wait would count against the
  script's 8-second limit. A matching action the question didn't name, such as one whose id the script computes, fails
  with an error that tells the model to write the id as a string.
- **A decline** sends nothing. The call fails with `the user declined: voidInvoice` (`isError: true`), and a declined
  workflow runs none of its script, reads included. The audit log records a declined call as `http-call-failure` with
  status 0 and that error.
- **A client that can't show the question**, because it declared no elicitation capability or the server has
  elicitation disabled, is refused: `the user's confirmation is needed for voidInvoice, and this client can't ask for
it: it doesn't support elicitation; nothing was sent`. With `whenUnsupported: 'allow'` the action runs unasked
  there instead. The plugin doesn't use the SDK's elicitation fallback, in which the model would answer for the user.
- **A question over 8,192 characters** isn't asked, with `whenUnsupported: 'allow'` too: nothing is sent, and the call
  fails with
  `the user's confirmation is needed for refundInvoice, and the question can't be shown in full; nothing was sent`.
- **`load_skill`** marks each action that asks with `asksForConfirmation: true`, so the model knows the user will be
  asked before it calls it.

The audit records of a call say what the confirmation came to, in a `confirmation` field. It is set on the call's
`http-call-success` or `http-call-failure` once its input passed the schema check. The `authority-check-*` records,
and the failure of an input that fails the schema, come before the confirmation and have none:

| `confirmation` | When                                                                                                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not_required` | No `confirm` rule names the action, so nobody was asked                                                                                                          |
| `confirmed`    | The user said yes. The CLI's `--yes` says yes for the user, so the server records it the same                                                                    |
| `skipped`      | The client can't ask, and `whenUnsupported: 'allow'` sent the request without asking                                                                             |
| `declined`     | The user said no, or cancelled. Nothing was sent                                                                                                                 |
| `unanswered`   | No answer came, so nothing was sent: the client can't ask, the question is too long to show or timed out, or a script reached the action by an id it didn't name |

A workflow's action calls carry the workflow's answer: `confirmed` (or `skipped`) for the actions it asked about, and
`not_required` for the others. A workflow the user declines runs no action, so it writes no records. Up to 1.11.0 the
records had no `confirmation`, so a confirmed call's records were those of a call no rule names.

The generated CLI (`frontmcp build --target cli`) asks the question in the terminal, in-process and through its daemon:
it reads `y/N` when standard input is a terminal, and `--yes` answers yes without asking. With no terminal and no
`--yes` it declines, so `execute` and `run_workflow` exit 1 with `the user declined: voidInvoice`. Up to 1.11.0 the
CLI couldn't ask, and the action was refused.

Operation tags come from the bundle: `compileSkilledBundleFromOpenApi()` keeps each operation's OpenAPI `tags` and its
`x-frontmcp.tags`. Skill tags are the bundle skill's `tags`.

### Through the generated CLI

The generated CLI has a command for each tool (`search_skill`, `load_skill`, `execute`, `run_workflow`), and
`<bin> install -p claude` or `-p codex` teaches a coding agent the bundle's skills: it reads them from the running
server as the logged-in caller, through `load_skill`, and writes each as a `SKILL.md` with its instructions and a ready
`<bin> execute <actionId> --input '<json>'` line per action the caller may run. Its frontmatter `metadata` names the
bundle version, and `<bin> install --refresh-skills` rewrites these skills after the bundle changes, leaving the
server's own `@Skill`s as installed. The skills catalog's `frontmcp-deployment` skill (`build-for-cli`) has the
details.

## Credentials

For each request, the plugin asks a credential resolver for the secret of the operation's auth binding, by its
`vaultRef`. The built-in resolver reads the `credentials` option. To read a vault instead, provide a
`SkilledOpenApiCredentialResolver` in `@FrontMcp({ providers })`, in the `@App` that installs the plugin, or in
`init({ providers })`. The nearest one replaces the built-in resolver:

```ts
import {
  SkilledOpenApiCredentialResolver,
  SkilledOpenApiPlugin,
  type CredentialResolveOptions,
} from '@frontmcp/plugin-skilled-openapi';
import { FrontMcp } from '@frontmcp/sdk';

class VaultCredentialResolver extends SkilledOpenApiCredentialResolver {
  async resolve(ref: string, { bundleId, authInfo }: CredentialResolveOptions): Promise<string | undefined> {
    return vault.read(`${bundleId}/${authInfo.user?.['tenant']}/${ref}`);
  }
}

@FrontMcp({
  info: { name: 'billing', version: '1.0.0' },
  apps: [],
  plugins: [SkilledOpenApiPlugin.init({ source: { type: 'static', path: './billing.bundle.json' } })],
  providers: [{ provide: SkilledOpenApiCredentialResolver, useValue: new VaultCredentialResolver() }],
})
export default class Server {}
```

The resolver is asked on every request, so a rotated secret is sent from the next request on, without a restart. A
request whose secret doesn't resolve fails, and isn't sent. `authInfo` is the caller the request is for (its token,
`user` claims and `sessionId`), so a resolver that serves several tenants can pick each one's credential, as above. A
resolver that caches credentials must key its cache by the caller too.

`run_workflow`, `execute_action` and the operation tools your own tools call with `this.callTool()` all use the same
resolver, wherever it is declared.

Up to 1.11.0 a resolver declared in `@FrontMcp({ providers })` or `@App({ providers })` was ignored, and the built-in
one kept answering: only `init({ providers })` replaced it. It was told only `bundleId`, not the caller.

### Each caller's own credential

When each caller has an account of their own with the API, map the binding's `vaultRef` to the auth provider the
caller connects it as, with `authProviders`. Each request then sends the credential the caller connected, read from
the same vaults `@Tool({ authProviders })` reads: the auth providers vault (`this.authProviders`), else the session
credential vault (`this.credentials`), where `local` and `remote` modes keep what `authenticate()` returns.

```ts
SkilledOpenApiPlugin.init({
  source: { type: 'static', path: './billing.bundle.json' },
  authProviders: { 'billing-token': 'billing' },
});
```

In `local` mode a caller connects it at sign-in when `authenticate()` returns
`credentials: [{ key: 'billing', secret }]`, or later through the connect link below. The bundle stays portable: it
names only the `vaultRef`, and the server decides where its credential comes from.

- A caller who hasn't connected the provider gets `ToolCredentialsRequiredError`, as a tool whose `authProviders` the
  caller hasn't connected does: a client that declared URL-mode elicitation is asked to open the session vault's
  `/oauth/connect` page, and any other gets an `isError` result whose text names the page for the model to pass on,
  with `_meta: { code: 'TOOL_CREDENTIALS_REQUIRED', tool, providers, authUrl }`. The error's own message, which
  reaches workflow errors and the audit log, never holds the link. A caller who isn't signed in gets
  `signInRequired: true` and no `authUrl`, since no link works before sign-in.
  Where the page asks for a confirmation code (`auth.connect.requireSignedInBrowser: false`), the client shows the user
  the code: with the page it is asked to open, or in a form before the model gets the link. A client that shows neither
  gets no link, and the text says so. Set `elicitation: { enabled: true }`.
  Nothing is sent to the API.
- A mapped `vaultRef` never falls back to `credentials`, to a resolver, or to another caller's credential. A
  `vaultRef` listed in both `credentials` and `authProviders` is refused at startup with `VaultRefListedTwiceError`,
  and `skilledOpenApiPluginOptionsSchema` refuses it too: keep each one in one of the two.
- The error ends a `run_workflow` run even when the script passes `{ throwOnError: false }`, since the script can't
  fix it. From `this.callTool()`, the operation tool throws it, so your tool's call fails with it unless you catch it.
  `execute_action` raises it as it comes from the operation tool, whose name is its `tool` (`execute_action` with
  `exposeOperationsAsInternalTools: false`).
- A provider that lists `origins` in `authProvidersVault` sends its credential only to a service on one of them. The
  bundle says where a service is, so list them unless you write the bundle yourself. The call to another service fails
  with `auth resolution failed`, before the credential is read, and nothing is sent. A provider without `origins` sends
  its credential to every service whose binding is mapped to it.
- The credential is read on each request and kept only for that request. An auth provider with `global` scope is
  shared by every caller: map a provider with `user` or `session` scope.
- An auth providers credential of type `oauth`, `oauth_pkce` or `bearer` sends its token, and `api_key` its key; other
  types fail the request.

## Options

`init()` checks the options with a Zod schema, exported as `skilledOpenApiPluginOptionsSchema`, and throws a `ZodError`
for a bad one.

| Option                            | Type                                                     | Default                             | Description                                                                                                                                                    |
| --------------------------------- | -------------------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`                          | `{ type: 'inline' \| 'static' \| 'npm' \| 'saas', ... }` | required                            | Where the bundle comes from. See [Sources](#sources).                                                                                                          |
| `requireSignature`                | `boolean`                                                | `true`, or `false` with `dev: true` | Apply only bundles signed by one of `trustedKeys`. An explicit value wins over `dev`.                                                                          |
| `trustedKeys`                     | `{ keyId, alg: 'RS256' \| 'EdDSA', publicKeyPem }[]`     | `[]`                                | Public keys a bundle may be signed with, matched by `keyId`.                                                                                                   |
| `credentials`                     | `Record<string, string>`                                 |                                     | Secrets for the bundle's auth bindings, keyed by `vaultRef`. To read them from a vault instead, declare a resolver as [Credentials](#credentials) shows.       |
| `authProviders`                   | `Record<string, string>`                                 |                                     | Bindings that send each caller's own credential: the auth provider name for each `vaultRef`. See [Each caller's own credential](#each-callers-own-credential). |
| `unprotectedOps`                  | `'allow' \| 'deny'`                                      | `'allow'`                           | Whether an operation with no `requiredAuthorities`, on itself or its skill, may be called. `'deny'` blocks it unless it's marked `public: true`.               |
| `outbound`                        | `OutboundOptions`                                        | see below                           | Limits on the requests to your API.                                                                                                                            |
| `dev`                             | `boolean`                                                | `false`                             | For development only: turns off signature checks (unless `requireSignature` is set) and allows `http:` URLs. Logs a warning.                                   |
| `bundleCacheDir`                  | `string`                                                 | `'.frontmcp/skilled-openapi/'`      | Where the `saas` source keeps the last bundle the plugin applied, served at startup when the pull fails, or brings an older or refused bundle.                 |
| `exposeOperationsAsInternalTools` | `boolean`                                                | `true`                              | Register each operation as an internal tool for `this.callTool()`, which `execute_action` runs an action through.                                              |
| `maxCheckSteps`                   | `number`                                                 | `800000`                            | The most work that the check of an action's input can take, and that of its answer: at most 10,000,000. See [Limits](#limits).                                 |
| `confirm`                         | `{ methods?, tags?, operations?, whenUnsupported? }`     |                                     | Actions that ask the user before their request; `whenUnsupported` is `'refuse'` or `'allow'`. See [Asking the user](#asking-the-user-before-an-action).        |
| `maxSchemaParts`                  | `number`                                                 | `250000`                            | The most parts that the schemas of a bundle's operations may have together, up to 1,000,000. See [The bundle](#the-bundle).                                    |
| `sourceConflictPolicy`            | `'static-wins' \| 'last-wins' \| 'reject'`               | `'static-wins'`                     | Accepted and currently unused: the plugin has one source.                                                                                                      |

`outbound`:

| Field                     | Default              | Description                                                                                                                            |
| ------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `allowHttp`               | `false`              | Allow `http:` services. `dev: true` turns it on.                                                                                       |
| `allowPrivateNetworks`    | `false`              | Allow services on private and loopback addresses. Link-local and cloud metadata addresses stay blocked. Logs a warning.                |
| `defaultTimeoutMs`        | `30000`              | How long a request may take, in milliseconds. An operation's `timeoutMs` overrides it.                                                 |
| `defaultMaxResponseBytes` | `262144`             | The largest response read (256 KB). An operation's `maxResponseBytes` overrides it.                                                    |
| `maxConcurrencyPerHost`   | `10`                 | Requests in flight to one host; more wait for a free place.                                                                            |
| `egressProxy`             |                      | A proxy URL every request to your API goes through. Needs `undici` on Node.js.                                                         |
| `egressProxyConnectTo`    | `'approved-address'` | `'approved-address'` asks the proxy for an address the outbound check approved; `'hostname'` for the hostname (warns; SOCKS needs it). |
| `errorBodies`             | `'include'`          | `'include'` adds your API's error body, redacted and cut to 2 KB, to a failed call's error; `'status-only'` names the status alone.    |
| `allowPathSlashes`        | `false`              | Accept a `/` in a path parameter's value and send it as `%2F`, for an API whose ids contain one. See below.                            |

A path parameter's value can't be empty, `.` or `..`, can't start with `;`, `.;` or `..;`, and can't contain `/` or `\`: the call fails and nothing is sent. The error names the parameter and the reason, such as `request build failed: Path parameter 'id' of operation 'getProject' cannot contain '/' or '\'`, or `… cannot start with ';', '.;' or '..;'`. For an API whose ids contain a slash, such as `group/project`, set `outbound: { allowPathSlashes: true }`. A `\` stays refused, and so does a segment that is empty, `.` or `..`, or starts with `;`, `.;` or `..;`. It's a plugin option: nothing in a bundle turns it on.

### Sources

| `type`   | Fields                                                                                                                                                                          | What it does                                                                                                                                                                                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inline` | `content`                                                                                                                                                                       | The bundle object itself. For tests, bundles built in code, and runtimes without a file system.                                                                                                                                                                                                                                    |
| `static` | `path`, `watch?`                                                                                                                                                                | A JSON or YAML bundle file, resolved from the working directory. With `watch: true`, the plugin reloads it when it changes.                                                                                                                                                                                                        |
| `npm`    | `packageName`, `exportName?`, `verifyProvenance?`                                                                                                                               | Imports a package and uses one of its exports. Provenance checks aren't implemented yet, so the default `verifyProvenance: true` refuses to load it; set `false` only for a package you pin and trust.                                                                                                                             |
| `saas`   | `endpoint`, `authToken`, `expectedAudience`, `jwksUrl`, `expectedIssuer`, `pollIntervalMs?`, `enableWebhook?`, `requirePushBodyDigest?`, `pushReplayStorage?`, `allowRollback?` | Pulls the bundle over HTTPS at startup and every `pollIntervalMs` (default 5 minutes), after checking `authToken` against `jwksUrl`, `expectedIssuer` and `expectedAudience`. With `enableWebhook: true`, also takes pushed bundles (below). Applies no bundle older than the one it serves, unless `allowRollback: true` (below). |

A new bundle from `static` (with `watch`) or `saas` is checked like the first, then replaces the skills and operations
at once. A bundle that fails its checks isn't applied, and the reason is logged, with the first issues a schema check
found; the bundle already loaded stays. A `run_workflow` already running when a new bundle is applied finishes on the
operations of the bundle it started on.

Connected clients are told once the new bundle is in place, with one notification per list it changed, however many
skills and operations it has:

- `notifications/resources/list_changed` for the skills and their `skill://` resources.
- No `notifications/tools/list_changed`: the operation tools are internal, and `tools/list` never shows them.
- A poll that pulls the bundle being served again leaves it registered and sends nothing. So does a refused bundle.
- A bundle that fails part-way is rolled back to the bundle served, and sends nothing. If the rollback can't put a
  skill back, it sends one notification for each list it left changed.
- The first bundle that loads sends `notifications/resources/list_changed` even when it has no skills, since the skill
  surfaces stop answering that no bundle is loaded.

Up to 1.11.0 a new bundle sent one notification per skill, operation tool and resource it registered or removed (about
25 for a modest bundle), a rolled-back bundle sent them too, and every poll registered the bundle being served again,
which sent them again.

The log has one line for each new bundle, at info level. It counts the skills and operations added, removed and changed,
and names each service with another address, by origin and path, and each auth binding that changed:

```text
[bundle-sync] applied acme:billing@1.5.0 (+0/-0/~2 skills, +1/-0/~0 ops, service billing: https://api.example.com/ -> https://api2.example.com/)
```

A bundle from the `saas` source, pulled or pushed, is applied only when it isn't older than the bundle being served, so
a validly signed old bundle, replayed or served by mistake, can't roll the server back:

- Two semver versions compare by semver precedence, whatever their `generatedAt`.
- The same version (a bundle re-signed under it), or versions that aren't both semver, compare by `generatedAt`, which
  the signature covers. The same version and `generatedAt` is the same bundle, and a poll that pulls it again keeps
  serving it.
- An older bundle is not applied and not kept, and the log says why:
  `[bundle-sync] bundle acme:billing@1.4.0 not applied: older than the served bundle acme:billing@1.5.0 (generatedAt ...)`.
- To roll back, publish the earlier content under a newer version, or set `allowRollback: true` on the source, which
  then applies any bundle that passes its other checks, as the `inline`, `static` and `npm` sources do.

The `saas` source keeps the last bundle the plugin applied, pulled or pushed, in `bundleCacheDir` (on a Worker, in the
injected cache). A bundle that fails its signature or its other checks is never kept. A server that starts has no
bundle served yet, so the cached bundle stands in for it:

- The pull fails (an outage, a schema error): the server serves the cached bundle.
- The pulled bundle is older than the cached one: the server serves the cached bundle, and logs
  `[bundle-sync] bundle acme:billing@1.4.0 not applied: older than the cached bundle acme:billing@1.5.0 (generatedAt ...); serving the cached bundle acme:billing@1.5.0`.
  With `allowRollback: true` it serves the pulled bundle. A stale CDN or a rolled-back origin can't take a restarted
  server back.
- The pulled bundle is refused (its signature, a bundle that fails part-way): the server serves the cached bundle.
- The cached bundle is refused too (its signature no longer checks out): the server serves the pulled bundle when it
  passes, or none.
- Serving the cached bundle never writes it back to the cache. Only a bundle the server applies from a pull or a push is
  written.

`/readyz` says which (below). Up to 1.11.0 a start served whatever it pulled, an older bundle too, served nothing when
the pulled bundle was refused, and wrote the cached bundle back when it served it.

A `static` file that fails to load at startup is still watched (with `watch: true`), and a `saas` source keeps polling
after a failed first pull, so the next good bundle loads without a restart.

### Pushed bundles

With `enableWebhook: true` on a `saas` source, the server takes bundles the SaaS pushes at
`POST /__skilled_openapi/push`, through the hookable `skilled-openapi:bundle-push` flow, on Node and on a Worker:

- The `Authorization: Bearer` token is checked as `authToken` is, and must also carry a `jti` of 8 or more characters
  that no push used and an `iat` within five minutes. With a `body_sha256` claim, it is good only for the body it was
  issued for (below). A missing or refused token answers `401 invalid_token`, a used `jti` answers
  `409 push_replayed`, and a JWKS that can't be read, or a `jti` that can't be recorded, answers
  `503 temporarily_unavailable`.
- The body is the bundle as JSON, checked as a pulled bundle is: `400 invalid_bundle` when it is not a bundle,
  `409 bundle_outdated` when it is older than the bundle being served, `422 bundle_not_applied` when its signature or
  its other checks fail. The served bundle stays.
- An applied bundle answers `200 { applied: true, bundleId, bundleVersion }` and is kept as the last good bundle. Pushes
  and pulls apply one at a time, in the order they arrive.

By default the used `jti`s are kept in the process's memory, which is enough for a single process. With several
replicas, a push replayed to another replica would be accepted again, so give them a store they share with
`pushReplayStorage`, a config for `createStorage()` from `@frontmcp/utils`:

```ts
SkilledOpenApiPlugin.init({
  source: {
    type: 'saas',
    // endpoint, authToken, expectedAudience, jwksUrl, expectedIssuer ...
    enableWebhook: true,
    pushReplayStorage: { type: 'redis', redis: { url: process.env.REDIS_URL } },
  },
});
```

- Its `type` is `redis`, `upstash`, or `sqlite` for processes on one machine. `memory`, `auto` and
  `cloudflare-kv` are refused, and so is `fallback: 'memory'`: each replica would keep its own `jti`s. Cloudflare KV is
  eventually consistent, so two isolates could both read a `jti` as unused.
- Each `jti` is kept under `frontmcp:skilled-openapi:push-jti:<expectedAudience>:` until its token's `iat` is five
  minutes old.
- The store is connected on the first push. While it can't be reached, every push answers
  `503 temporarily_unavailable` and the log says why: a push is never accepted unchecked.
- On a Cloudflare Worker, `@frontmcp/edge` keeps the `jti`s in a Durable Object instead (`managed.pushReplay`).

#### A push token bound to its body

A push token's `body_sha256` claim binds it to the body it is sent with: the base64url SHA-256, without padding, of the
exact bytes of the request body. Without it, a token captured within its five minutes, before its `jti` is used (from a
proxy log, or a middlebox that ends TLS), could carry any other bundle the SaaS signed for this server, such as one for
another channel.

- The server hashes the bytes it received, not a re-serialization of the JSON. Any other body, even the same bundle
  with other whitespace, answers `401 invalid_token`, and the log says
  `[saas-source] push refused (body_mismatch): ...`. The refused token's `jti` isn't used, so the push it was issued
  for still applies.
- This is not the bundle's own `integrity.digest`, a hex SHA-256 of the bundle's canonical form: hash the body as sent.
- A token without the claim is accepted, so a SaaS that doesn't set it yet keeps working, and the source logs one
  warning. Set `requirePushBodyDigest: true` on the `saas` source to refuse such a token (`401`, logged as
  `missing_claim`).

The sender hashes the string it sends, with the helpers `@frontmcp/skill-bundles` exports:

```ts
import { PUSH_BODY_DIGEST_CLAIM, pushBodyDigest } from '@frontmcp/skill-bundles';

const body = JSON.stringify(signedBundle);
const pushToken = await new SignJWT({ jti: randomUUID(), [PUSH_BODY_DIGEST_CLAIM]: pushBodyDigest(body) })
  .setProtectedHeader({ alg: 'ES256', kid })
  .setIssuer(issuer)
  .setAudience(audience)
  .setIssuedAt()
  .setExpirationTime('5m')
  .sign(privateKey);
await fetch(`${serverUrl}/__skilled_openapi/push`, {
  method: 'POST',
  headers: { authorization: `Bearer ${pushToken}`, 'content-type': 'application/json' },
  body,
});
```

### When no bundle loads

If the bundle fails to load (a bad signature, a schema error, an unreachable source) and no bundle was loaded before,
the server keeps running, and:

- `search_skill`, `load_skill`, `execute_action` and `run_workflow` answer an error, code `SKILL_BUNDLE_NOT_LOADED`:
  `No skill bundle is loaded: <reason>`, for example
  `No skill bundle is loaded: bundle acme:billing@1.4.0 was not applied: unknown signing keyId "ci-2026" — not in trustedKeys allowlist`.
  The reason is the first line of the error, with each URL cut to its scheme, host and path, and tokens removed. The
  log has the full reason. The error's `_meta` has `retryable: true`.
- The SDK's skill surfaces answer the same reason and code, as a JSON-RPC error with
  `data: { code: 'SKILL_BUNDLE_NOT_LOADED', retryable: true }`: `skills/list` and `skills/search`,
  and `skills/load` or a `skill://<path>/SKILL.md` read of a skill not found. A stateless request, which skips
  `initialize`, gets it too. Up to 1.11.0 they answered as if the server had no skills.
- `initialize` says in its instructions, in place of the skills count, that the skills have not loaded yet and why.
- `/readyz` answers 503: its `skilled-openapi` check is `unhealthy`, with the same reason in `error`, and the sync that
  failed in `details.lastSync`.

The same holds while the first load is still running, with the reason `the first bundle has not loaded yet`.

While no bundle is loaded, each request that needs the skills applies the bundle the source gave again, so a first
apply that failed for a reason that has passed doesn't leave the server without skills until the next poll.

Once a bundle loads (a watched file is fixed, a poll succeeds), the tools work again, the skill surfaces list the
bundle's skills, connected clients get `notifications/resources/list_changed`, and the check is
`healthy`, with `details: { state: 'loaded', bundleId, bundleVersion }`.

### When a newer bundle is refused

A bundle that was loaded keeps serving when a later sync doesn't replace it: a pulled or pushed bundle is refused (its
signature, its other checks, or it is older than the one served), or a pull fails. The `skilled-openapi` check is then
`degraded`, which keeps `/readyz` at 200, and says the bundle served is stale:

```json
{
  "status": "degraded",
  "details": {
    "state": "stale",
    "bundleId": "acme:billing",
    "bundleVersion": "1.4.0",
    "lastSync": {
      "status": "refused",
      "bundleId": "acme:billing",
      "bundleVersion": "1.5.0",
      "reason": "digest mismatch (envelope=e9ec8b853572.. computed=d9f4ec7292dd..)",
      "at": "2026-11-05T08:00:00.000Z"
    }
  }
}
```

- `lastSync.status` is `refused`, with the refused bundle's id and version, or `failed`, for a pull that failed.
  `cacheFallback: true` says the server started on its cached bundle because of it: the pull failed, or the pulled
  bundle was refused or older than the cached one (`reason: "older than the cached bundle acme:billing@1.5.0 ..."`).
- The reason is cut as the tools' reasons are: its first line, URLs cut to scheme, host and path, no tokens.
- The next sync that applies a bundle, or pulls the one served again, makes the check `healthy`.
- `/readyz` shows the checks' details outside production, or with `health: { includeDetails: true }`.
- On a Worker (`@frontmcp/edge`), a Cron run whose sync is refused or fails throws, so Cloudflare records it as failed.

Up to 1.11.0, the check stayed `healthy`, and a Cron run that pulled a refused bundle reported success.

### When a pull or push token is refused

The `saas` source checks `authToken` against `jwksUrl` before every pull, and the token of each push the same way. When
a check fails, the log and `/readyz` name it as `tokenFailure`:

| `tokenFailure`          | The token                                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `expired`               | Its `exp` has passed: issue a new one.                                                                    |
| `not_yet_valid`         | Its `nbf` is in the future: check the issuer's clock and the server's.                                    |
| `wrong_issuer`          | Its `iss` is not `expectedIssuer`, or it has none.                                                        |
| `wrong_audience`        | Its `aud`, or its `resource`, does not name `expectedAudience`.                                           |
| `unknown_key`           | Its `kid` is not in the JWKS: the issuer may have retired the key.                                        |
| `bad_signature`         | The key in the JWKS under its `kid` does not verify it.                                                   |
| `unsupported_algorithm` | It is not signed with an asymmetric algorithm (`HS256`, for example).                                     |
| `missing_claim`         | It has no `exp`; a push token also needs `iat` and `jti`, and `body_sha256` with `requirePushBodyDigest`. |
| `body_mismatch`         | A push token's `body_sha256` is not the SHA-256 of the body it came with.                                 |
| `malformed`             | It is not a JWT, or a claim has the wrong type.                                                           |
| `jwks_unavailable`      | Not checked: `jwksUrl` could not be read, or has no usable signing key. An outage.                        |

- A pull logs, at warn level, `[saas-source] saas:<endpoint>: pull token check failed (expired)`. The log never has
  the token.
- `/readyz` has it in the check's `details.lastSync.tokenFailure`: the check is `degraded` while an earlier bundle
  serves, and `unhealthy` when none loaded. A refused pull token never falls back to the cached bundle;
  `jwks_unavailable` does, at a start.
- A push logs `[saas-source] push refused (wrong_issuer): ...`, or `bundle push not checked (jwks_unavailable): ...`.
  `body_mismatch` comes only from a push.
- On a Worker, a failed Cron run's error says it too: `the bundle pull failed (token check: expired): ...`.

Callers learn nothing more than before: the tools' `SKILL_BUNDLE_NOT_LOADED` reason is unchanged, a refused push token
answers `401 invalid_token` with `the push token was refused` whatever check failed, and a push while the JWKS can't be
read answers `503 temporarily_unavailable`, as a server-side problem the SaaS should retry.

### The bundle

A bundle is a JSON or YAML object with `schemaVersion`, `bundleId`, `version`, `services`, `authBindings`, `skills`,
`operations` and, when signed, `integrity`. YAML is read with the YAML 1.2 core schema, so it means what the same JSON
would: an unquoted timestamp such as `generatedAt: 2026-05-04T12:00:00.000Z`, as `yaml.stringify` writes it, stays
the string that was signed, and merge keys (`<<`) and tags such as `!!binary` aren't supported. Aliases (`*name`) are:
what they repeat may come to 50,000 values or 2,000,000 characters in one schema of an operation when it is written out,
and to 500,000 values or 50,000,000 characters in the bundle, where a text or a name counts from the second place it
stands in, in JSON too. `compileSkilledBundleFromOpenApi()` writes each schema of the document out where it is used, and
throws for a bundle over these limits. A bundle can also be
wrapped in an OpenAPI Overlay document, under `info["x-frontmcp-bundle"]`, so it can live next to the spec it
describes. `compileSkilledBundleFromOpenApi()` from
`@frontmcp/skill-bundles` builds the services and operations from an OpenAPI spec, and the same entry point exports
`canonicalize()`, `bundleDigest()` and `verifyBundleSignature()` for signing in CI. See
[The bundle](https://frontmcp.dev/reference/plugins/skilled-openapi#the-bundle) for every field.

The schemas of the operations that skills list may have 250,000 parts together: the checks for their types, limits,
properties and listed values, where equal parts of one schema count once, and what a schema repeats for its `$ref`s. What is
written counts at least half of its parts, equal or not, before it is read, so a bundle that writes more than 500,000 is
refused by default. 200
operations of an ordinary API have 25,000 to 60,000. A bundle with more is not applied, and the bundle served stays in
place; `maxSchemaParts` allows up to 1,000,000. While the plugin reads the schemas the server answers nothing, so a higher
limit allows a longer pause. The branches of a union that has more than a
hundredth of `maxCheckSteps` (8,000 by default), and the schemas that refer to it, count once more, as they are read to
find whether it is too large for that limit. The checks of one operation may have 40,000 parts. The plugin keeps those that were used last,
about 150 MB at most, and compiles the others again for their next call. Two operations with more than 40,000 parts
together that are called in turn are compiled for each call, which can take some hundred milliseconds: make the schemas of
such operations smaller.

Each skill's `name` follows the Agent Skills rules: lowercase letters, digits and single hyphens, up to 64 characters,
with a description of 1 to 1024 characters. A bundle with a skill that breaks them is not applied, and the bundle
served stays in place. Up to 1.15 such a skill was published under a name derived from its id.

An operation it compiles checks a JSON answer against the schema of the operation's responses. A 2xx response (or a
`2XX` range) the spec documents with a description only, or with a media type that names no schema, accepts any answer;
a 204, a 205 and a `HEAD` operation stay bodyless. Several status codes give an `anyOf`, so an answer that fits more
than one passes. Its inputs leave out `readOnly` properties and the headers the HTTP client, a credential or a proxy
sets (`Accept`, `Authorization`, `X-Forwarded-*`, `X-Real-IP`, `X-HTTP-Method-Override`, ...; `isReservedHeader()` of
`@frontmcp/adapter-openapi` knows them all). A bundle whose `mapper` has an entry for such a header is not applied. A body
that takes properties it doesn't name (`additionalProperties` other than `false`), or whose media type names no schema,
is one `body` input, sent as the request body. Up to 1.12.2 those properties and headers were inputs, and such a body was split into the properties it names. Each parameter's `style`, `explode` and media type are kept in
the operation's `mapper`, and its requests follow them: by default an array in a query repeats its key (`ids=1&ids=2`),
and `explode: false` joins it with commas. A body is sent in the media type its operation declares: JSON,
`application/x-www-form-urlencoded`, `multipart/form-data` or a text, through `outbound.egressProxy` too. Up to 1.15
every body was sent as JSON, and only a query took lists and objects. Up to 1.11.0 a description-only response compiled
to `{ "type": "null" }`, which every JSON answer failed, and every array was sent comma-joined.

## Several callers

The bundle is the same for every caller, and the plugin keeps no answers. Each caller sees and runs only what the rules
of the skills and operations allow it. What the API sees of the caller depends on the auth binding:

| The binding's credential                           | The account the API sees                                                                     | A caller without one                                                    |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `credentials`                                      | One account for all callers, so your rules are the only thing that tells callers apart       | Uses it too, where the rules allow it                                   |
| A `SkilledOpenApiCredentialResolver`               | The one your resolver returns for this caller                                                | Is what your resolver decides. When it returns nothing, nothing is sent |
| [`authProviders`](#each-callers-own-credential)    | The caller's own                                                                             | Is asked to connect the provider, or to sign in. Nothing is sent        |
| `passthroughCallerToken: true` on a bearer binding | The caller's own: the token it sent to this server, if its `aud` or `resource` names the API | The call fails, and nothing is sent                                     |

A caller without an identity can run every operation without a rule. With `unprotectedOps: 'deny'` it can run only
those marked `public: true`.

The requests to one host share `outbound.maxConcurrencyPerHost`, whoever calls.

## Browser

The plugin also runs in a web page, in a server the SDK's browser `create()` builds, so an agent in the page can use
your API:

```ts
import { SkilledOpenApiPlugin } from '@frontmcp/plugin-skilled-openapi';
import { create } from '@frontmcp/sdk';

import bundle from './billing.bundle.json';

const server = await create({
  info: { name: 'billing', version: '1.0.0' },
  plugins: [SkilledOpenApiPlugin.init({ source: { type: 'inline', content: bundle }, requireSignature: false })],
});
const { structuredContent } = await server.callTool('search_skill', { query: 'invoice' });
```

```bash
npm install @frontmcp/plugin-skilled-openapi @enclave-vm/browser @enclave-vm/ast
```

- **What works.** `search_skill`, `load_skill` and `execute_action` work as on Node.js. `run_workflow` runs its script
  in `@enclave-vm/browser`'s sandbox: two nested sandboxed iframes whose content security policy blocks `eval`, the
  `Function` constructor and network access. In a browser Web Worker, which has no DOM for the iframes, it uses
  `@enclave-vm/core`'s interpreter, as on Node.js.
- **The same workflows.** The limits (25 calls, 8 seconds with its calls, 8 MiB returned; [the others](#limits) differ),
  `callTool` and its `{ throwOnError: false }`
  result, the error texts, `isError`, the question `confirm` asks before the script starts, and the refusal of a script that uses
  a global other than `callTool`, `Math` and `JSON` are the same as on Node.js. The browser sandbox also checks the
  script against AgentScript's rules before it runs, so `callTool`'s action id must be a string literal
  (`callTool('getInvoice', …)`, not a variable). Up to 1.11.1 a page refused `fetch` with
  `AgentScript validation failed: … Unknown identifier "__safe_fetch"`, and let a script use globals Node.js doesn't
  have, such as `Array` and `console`.
- **The outbound check.** URLs must still be `https:` (unless `allowHttp`) and on the operation's service host, and an
  IP-literal host is still checked: private and loopback addresses are refused unless `allowPrivateNetworks`, and
  link-local and cloud metadata addresses always. A host name is not resolved, since a browser has no DNS resolver:
  the browser's own rules (CORS, Private Network Access) decide whether the page may connect. On Node.js and Workers, a
  name that can't be resolved is still refused.
- **CORS.** The page calls your API from its own origin, so the API must allow it: `Access-Control-Allow-Origin` with
  the page's origin and, for a request with a credential header, a preflight answer that allows the header
  (`Access-Control-Allow-Headers: authorization`).
- **Credentials are in the page.** Every visitor can read what the page holds: the `credentials` option, what a
  resolver returns, the bundle. Give the page only a credential the visitor may use anyway, such as the visitor's own
  token (a `passthroughCallerToken` binding, or a resolver that returns the signed-in user's token), never a server
  secret. The visitor can also change what runs in the page, so `requiredAuthorities` there decide what the agent is
  shown, not what reaches your API: the API must authorize each request itself.
- **Bundlers.** Vite builds the page as it is. `mcp-from-openapi`, which the plugin's OpenAPI runtime uses, imports
  Node's `dns`, `fs`, `fs/promises`, `http`, `https`, `path` and `url` inside `try`/`catch` or on paths a page never
  takes, which esbuild and webpack 5 try to resolve: give esbuild
  `external: ['node:fs', 'node:http', 'node:https', 'node:url', 'path', 'fs/promises', 'url']`, and webpack
  `new webpack.IgnorePlugin({ resourceRegExp: /^(node:)?(dns|fs|fs\/promises|http|https|path|url)$/, contextRegExp: /mcp-from-openapi/ })`.
  Up to 1.12.2 `fs` and `url` were not imported, and the lists left them out.

Up to 1.11.0 the plugin didn't start in a browser (`setImmediate is not defined`), refused every request to a named
host, and `run_workflow` needed `@enclave-vm/core`. Up to 1.11.2 a browser Web Worker could apply the first bundle
before the server had its skills registry, and the server then never got its skills: the first bundle now waits for
the server to be ready, and a request applies a bundle that failed to apply again.

## Security

- **Signing.** With `requireSignature` (the default), a bundle is applied only if its `integrity` signature, RS256 or
  EdDSA (Ed25519) over the bundle's canonical JSON, verifies with a key in `trustedKeys`. A signed bundle is still
  checked for shape: unknown fields are errors, and path templates and header names are restricted.
- **Authorization.** `requiredAuthorities` on skills and operations are checked on every `callTool` and `execute_action` call. Skills organize
  what the model reads; a script can call any action of a skill the caller may see, not only the ones it loaded, so
  protect operations with rules and use `unprotectedOps: 'deny'` in production. Each caller is shown only the skills
  and actions their rules allow. A skill's rule doesn't protect an operation that another skill, without that rule,
  also lists: put the rule on the operation.
- **Hidden skills.** A skill the `skills:filter` flow hides from a caller, by its own rule or a hook such as a feature
  flag, can't be run by naming its actions: `run_workflow`, `execute_action` and the operation tools count only the
  skills the caller may see, and answer an action none of them lists as an unknown action, so the call doesn't reveal
  the hidden skill.
- **Credentials.** Credentials stay on the server: the plugin adds them to each request, and the script gets only the
  API's answer. With `authProviders`, a caller's request carries only that caller's credential, and one who hasn't
  connected it is asked to. Redirects aren't followed, so a credential isn't sent elsewhere. The error of a failed call,
  in the audit log too, holds `[REDACTED]` where it repeats the credential, a `Basic` value's user name or password, the
  value of a `name=value` part of a credential such as `Token token="…"` or a cookie, or a user name or password in the
  service's `baseUrl`. A credential shorter than 4 characters isn't looked for. A successful answer holds `[REDACTED]` in the
  same places, except that a user name alone and a text shorter than 8 characters stay, as they can be words of it. Use `outbound.errorBodies: 'status-only'` when error bodies hold other internal details.
- **Outbound requests.** URLs must be `https:` (unless `allowHttp`) and on the operation's service host. The host's
  addresses are checked before sending: private and loopback addresses are refused unless `allowPrivateNetworks`, and
  link-local and cloud metadata addresses always (the AWS, GCP and Azure metadata address 169.254.169.254 and
  fd00:ec2::254, Alibaba Cloud's 100.100.100.200, Oracle Cloud's 192.0.0.192 and the Azure platform address
  168.63.129.16, in any spelling, and metadata host names with or without a trailing dot). A host name that doesn't
  resolve, or resolves to no address, is refused with `allowPrivateNetworks` too (up to 1.13 that option let it
  through), except with `egressProxyConnectTo: 'hostname'`, where the proxy resolves it. On Node.js the request
  connects only to the checked addresses. Through `egressProxy` the proxy is asked for a checked address (`CONNECT <address>:<port>`), IPv4 first and the next
  one when it refuses the tunnel, with the hostname kept for `Host` and TLS; `egressProxyConnectTo: 'hostname'` asks it
  for the hostname instead, which it resolves itself (up to 1.12.x that was the default). In a browser, which can't resolve a name, only an IP-literal host's address is checked
  (see [Browser](#browser)). Responses are size- and time-limited.
- **What reaches the model.** The model sees only what the script returns, but the content of your API's answers isn't
  checked. Treat text your API returns, like ticket bodies or notes, as you would user input.

See [What the checks protect against](https://frontmcp.dev/reference/plugins/skilled-openapi#what-the-checks-protect-against)
for the full model.

## Limits

| Limit                                          | Default                                       | Option                                                                 |
| ---------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------- |
| Calls of one script                            | 25                                            | None                                                                   |
| Time of one script                             | 8 seconds                                     | None                                                                   |
| Steps of one script, outside a page            | 2,000,000                                     | None                                                                   |
| Iterations of one loop, in a page              | 10,000                                        | None                                                                   |
| Calls inside each other, outside a page        | 256, 4,096 unfinished ones in all             | None                                                                   |
| Memory of one script, outside a page           | 64 MiB, as estimated                          | None                                                                   |
| Memory of the text and list methods, in a page | 1 MiB                                         | None                                                                   |
| Input or answer of one call, outside a page    | 5 MiB of JSON                                 | None                                                                   |
| What a script returns                          | 8,388,608 characters of JSON                  | None                                                                   |
| Values in what a script returns                | 10,000, in a page 500                         | None                                                                   |
| Levels in what a script returns                | 20                                            | None                                                                   |
| Time of one request to the API                 | 30 seconds                                    | `outbound.defaultTimeoutMs`, `timeoutMs` of an operation               |
| Size of one answer of the API                  | 256 KB                                        | `outbound.defaultMaxResponseBytes`, `maxResponseBytes` of an operation |
| Requests in flight to one host, in one process | 10                                            | `outbound.maxConcurrencyPerHost`                                       |
| Work to check an action's input, or its answer | 800,000 steps                                 | `maxCheckSteps`, up to 10,000,000                                      |
| Levels of an action's input, or of its answer  | 500, fewer where objects have many properties | None                                                                   |
| Problems that a refused input or answer names  | 3, each cut to 500 characters                 | None                                                                   |
| The API's error body in an error               | 2 KB, the rest is cut                         | `outbound.errorBodies` leaves it out                                   |
| Skills `search_skill` returns                  | 20                                            | Its `limit`, at most 50                                                |
| Skills one `load_skill` call loads             | 10                                            | None                                                                   |
| The question `confirm` asks                    | 8,192 characters                              | None                                                                   |

- A step of `maxCheckSteps` is about 0.1 microseconds. Each part of a value takes at least one for every schema it is tried
  with: 5,000 items against an `anyOf` of 50 schemas take about 260,000. The steps are counted before the check. An input
  above the limit is refused and nothing is sent. An answer above it fails the action after its request was made: the error
  says that the request was sent and the answer was not checked, so do not repeat an action that changes something. The error names the property that takes the most.
  An input is checked again after defaults are filled in that can bring others: all of these checks together take at most
  four times `maxCheckSteps`. An `anyOf` or
  `oneOf` of constants alone (texts, numbers, `true`, `false` and `null`) is one comparison, as an `enum` is. Each branch of another union counts about 41 steps, once
  for a value: by default a union of more than about 19,500 branches is too large for any value, and a warning names the
  operation and the place of the union when the bundle is applied. 10,000,000 steps are a check of about a second, and
  nothing else of the process runs in that time.
- An input or an answer can have 500 levels that its schema reads. Each 25 properties that the schema of an object
  declares, after the first five, count as one level more, and so do each 4 unions in each other, 7 schemas of an `allOf`
  and 7 patterns of `patternProperties`. So objects of 30 properties can be in each other 250 times, of 55 properties 166
  times and of 300 properties 39 times. An object whose schema declares more than 12,480 properties takes no value, and a
  warning names the operation and the place when the bundle is applied: put some of them into objects of their own, or
  describe equal ones with `additionalProperties` or `patternProperties`. This limit has no option: the check would use
  the call stack up.
- A request over `maxConcurrencyPerHost` waits for a free place. In a script, that time counts against its 8 seconds. The
  wait has no limit of its own, since `timeoutMs` starts once the request has its place: `throttle.defaultTimeout` of the
  server ends a call that waits longer. On Cloudflare Workers, waiting requests are served in no fixed order.
- The plugin passes each limit of a script to `@enclave-vm` itself, so another version of it changes none of them. In a
  page, a script that never waits holds the page's thread, and most browsers end it only when it waits or is done.
- An answer that is too large fails the call. Redirects aren't followed.
- A server runs one Skilled OpenAPI plugin, and a bundle comes from one source.
- `verifyProvenance` of the `npm` source isn't available yet, and `sourceConflictPolicy` has no effect.
- Some JSON Schema keywords aren't checked, see [The four tools](#the-four-tools).

## Docs

- [Skilled OpenAPI reference](https://frontmcp.dev/reference/plugins/skilled-openapi): options, sources, the bundle
  format, credentials, authorization, signing and the audit log.
- [Serving a bundle](https://frontmcp.dev/reference/plugins/skilled-openapi#serving-a-bundle): a runnable example.
- [Building a bundle from an OpenAPI spec](https://frontmcp.dev/reference/plugins/skilled-openapi#building-a-bundle-from-an-openapi-spec).
- [Teaching the model skills](https://frontmcp.dev/learn/teaching-the-model-skills): skills in FrontMCP.

## Related packages

- [`@frontmcp/sdk`](https://www.npmjs.com/package/@frontmcp/sdk): the FrontMCP framework this plugin runs in.
- [`@frontmcp/adapter-openapi`](https://www.npmjs.com/package/@frontmcp/adapter-openapi): the OpenAPI adapter, one tool
  per operation.
- [`@frontmcp/skill-bundles`](https://www.npmjs.com/package/@frontmcp/skill-bundles): the bundle tools this plugin uses,
  to compile and sign bundles in CI.
- [`@frontmcp/plugin-codecall`](https://www.npmjs.com/package/@frontmcp/plugin-codecall): lets the model write scripts
  that call your server's own tools.

## Contributing

Source:
[`plugins/plugin-skilled-openapi`](https://github.com/agentfront/frontmcp/tree/main/plugins/plugin-skilled-openapi).
Issues and pull requests are welcome; see
[CONTRIBUTING.md](https://github.com/agentfront/frontmcp/blob/main/CONTRIBUTING.md).

To measure whether a real model completes tasks with the plugin (search, load, then execute or run a workflow), run the
model evaluation in
[`apps/evals/skilled-openapi`](https://github.com/agentfront/frontmcp/tree/main/apps/evals/skilled-openapi). It calls
the Claude API, so it is not part of CI; its dry run, which needs no API key, is.

## License

Apache-2.0. See [LICENSE](https://github.com/agentfront/frontmcp/blob/main/LICENSE).
