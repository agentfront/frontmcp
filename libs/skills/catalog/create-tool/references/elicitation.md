---
name: elicitation
description: this.elicit — request interactive input mid-execution. Server enable + accept/decline/cancel flow.
---

# Elicitation

`this.elicit(message, requestedSchema)` lets a tool ask for additional input mid-execution. The MCP client renders a UI (form / prompt), the user fills it in, and the response flows back to your `execute()` body. `requestedSchema` is a Zod schema (`z.object({...})`) or raw shape, or any other schema library: see [Other schema libraries](#other-schema-libraries). A form is a flat object, as MCP asks: a root that is not an object, or a field that is itself an object, fails with `ENTRY_SCHEMA_INVALID`.

## Prerequisite — enable at server level

```typescript
@FrontMcp({
  info: { name: '…', version: '1.0.0' },
  apps: [MainApp],
  elicitation: { enabled: true },
})
```

Without `elicitation.enabled: true`, every `this.elicit(...)` call throws `ElicitationDisabledError` at runtime. There is no compile-time warning — the error only fires when the tool actually runs.

For production, configure a Redis-backed elicitation store via `elicitation.store: { provider: 'redis', … }` (the default in-memory store loses pending elicitations on restart).

## Quick example

```typescript
@Tool({
  name: 'confirm_delete',
  description: 'Delete a resource after explicit user confirmation',
  inputSchema: { resourceId: z.string() },
  outputSchema: { deleted: z.boolean() },
  annotations: { destructiveHint: true, idempotentHint: true },
})
class ConfirmDeleteTool extends ToolContext {
  async execute(input: { resourceId: string }) {
    const result = await this.elicit(
      'Permanently delete this resource? This cannot be undone.',
      z.object({
        confirm: z.boolean().describe('Type true to confirm'),
        reason: z.string().optional().describe('Optional reason for the audit log'),
      }),
    );

    if (result.status !== 'accept' || !result.content?.confirm) {
      return { deleted: false };
    }

    await this.get(ResourceService).delete(input.resourceId, { reason: result.content.reason });
    return { deleted: true };
  }
}
```

## Return shape

`this.elicit` returns:

```typescript
interface ElicitResult<T> {
  status: 'accept' | 'decline' | 'cancel';
  content?: T; // present only when status === 'accept'
}
```

Always check `result.status === 'accept'` before reading `result.content` — `content` only exists on `accept`.

An accepted answer reaches `execute()` only once it matches the schema, on every protocol version and transport and through `sendElicitationResult`: `result.content` is what the schema parsed (defaults applied, unknown keys dropped), and an answer that doesn't match fails the call with `INVALID_INPUT` ("The elicitation answer does not match the requested schema"). A `decline` or `cancel` answer carries no `content`, whatever the client sent. A form with no fields (`z.object({})`, or a JSON Schema with no properties and nothing composed) may be accepted with no `content`: `result.content` is then `{}`. A form with fields still fails with `INVALID_INPUT` when an accepted answer has no `content`. Up to 1.11.2, before MCP 2026-07-28, a session client's answer and a `sendElicitationResult` answer reached the tool unchecked (`{ confirm: "yes" }` for a `z.boolean()`), and a declined answer from a 2026-07-28 client kept its `content`.

When the tool fails after the answer, `sendElicitationResult` and the call that waited for the answer get the error result of any call of the tool: its message, `_meta.code` and `errorId`. In 1.x the text was `Error re-invoking <tool>: <message>`, without a code.

## URL mode

For an out-of-band step (OAuth, payment), pass `{ mode: 'url', url, elicitationId }`: `url` is the page the client opens (required: a URL-mode `elicit()` without it fails with `INVALID_INPUT`) and `elicitationId` an opaque id that correlates its completion (FrontMCP generates one when you omit it or pass an empty one, but the page needs it to report back). Both are sent on every transport, MCP 2026-07-28 included. An accepted URL-mode answer carries no `content`, as MCP specifies: the schema is not checked against it, so pass `z.object({})` and read what the user did from where the page stored it. Up to 1.9.2 such an answer failed the schema check with `INVALID_INPUT`, and `elicitationId` was required.

```typescript
const elicitationId = randomUUID();
const result = await this.elicit('Authorize GitHub access', z.object({}), {
  mode: 'url',
  url: `https://auth.example.com/github/authorize?state=${elicitationId}`,
  elicitationId,
});
```

## Other schema libraries

`this.elicit()` takes the schemas `inputSchema` takes: any Standard Schema (Valibot, ArkType, ...), a TypeBox schema or a plain JSON Schema object (#1841). The client is sent the library's JSON Schema as `requestedSchema`, the answer is checked with the library's own validator, and `result.content` is typed from the schema.

```typescript
import { type } from 'arktype';

const answer = await this.elicit('Approve the trip?', type({ approved: 'boolean', 'note?': 'string<=20' }));
if (answer.status === 'accept' && answer.content?.approved) {
  // answer.content is { approved: boolean; note?: string }
}
```

A Valibot schema needs `toStandardJsonSchema()` from `@valibot/to-json-schema`, so the client gets its JSON Schema; without it the call fails with `ENTRY_SCHEMA_INVALID`.

## Multiple fields, optional fields, defaults

```typescript
const result = await this.elicit(
  'Choose deployment options',
  z.object({
    environment: z.enum(['staging', 'production']).default('staging'),
    rollback: z.boolean().default(false).describe('Roll back on first health-check failure'),
    notifyChannel: z.string().optional().describe('Notification channel (e.g. #ops)'),
  }),
);

if (result.status === 'accept') {
  // result.content: { environment: 'staging' | 'production'; rollback: boolean; notifyChannel?: string }
}
```

## What clients render

The client's UI varies — MCP Inspector shows a JSON form, Claude / ChatGPT may render a structured input dialog. Field types translate roughly:

| Zod                               | Typical UI                                            |
| --------------------------------- | ----------------------------------------------------- |
| `z.string()`                      | Single-line text input                                |
| `z.string().describe('long…')`    | Textarea if `describe` includes the word "multi-line" |
| `z.number()` / `z.number().int()` | Number input with stepper                             |
| `z.boolean()`                     | Checkbox                                              |
| `z.enum([…])`                     | Select / radio group                                  |
| `z.string().email()`              | Email input                                           |
| `z.string().url()`                | URL input                                             |
| `z.string().datetime()`           | Date-time picker                                      |

Treat the UI as best-effort — don't depend on a particular widget. The contract is the Zod schema; the rendering is the host's job.

## Early return on decline / cancel

Early returns must still match `outputSchema`:

```typescript
async execute(input: { resourceId: string }) {
  const result = await this.elicit('Delete?', z.object({ confirm: z.boolean() }));
  if (result.status !== 'accept') {
    // Must return a value matching outputSchema — not a raw error string
    return { deleted: false };
  }
  // …
}
```

If declining should propagate as an error to the client (rather than a normal output), use `this.fail` instead:

```typescript
if (result.status === 'decline') {
  this.fail(new PublicMcpError('User declined the destructive action.'));
}
```

## Questions that outlive the call (`persist`)

With `elicitation.persistent` on, `persist: { key }` keeps the question for the caller after this call stops waiting.
A person answers it in the inbox (`/_frontmcp/inbox` with `http.auth.people`, or `frontmcp inbox`), not the client's
form, so it works with any client:

```typescript
const answer = await this.elicit('Deploy v2?', z.object({ approve: z.boolean() }), {
  ttl: 60_000, // this call waits a minute
  persist: { key: 'deploy-v2' }, // the question waits elicitation.persistent.ttlMs (24 h)
});
```

The waiting call gets the answer; if it stopped waiting first it fails with `QuestionPendingError`, and the next call of
the same signed-in user (any session) that asks `deploy-v2` gets the answer at once, and only that call. A caller with no
signed-in principal has its questions kept for its session (`session:<id>`): only a later call in that session gets the
answer, never a new session. Give the person a sign-in
link to the caller's questions with `printQuestionInboxLink(this)`, which prints it on the server's terminal and returns only its expiry, so the agent cannot answer its own question (it prints nothing while stderr is a pipe or a file a client or an agent could read: see `inboxLinks`). See `configure-elicitation` (config skill) for the inbox,
who may answer, and storage.

## The call runs again from the top

Under MCP 2026-07-28, and with a client that has no elicitation (it answers through `sendElicitationResult`), `execute()` runs again from the top once the person answered, and each `elicit()` gets the answer to its own question: the same message and schema as the person was shown. A question that changed in between (`Deploy v2?` is `Deploy v3?` now) is asked again, in a task (`tasks/update`) too. So build a message from the input and from what stays the same, and leave a time or a random ID out of it: the first change logs a warning that names the tool, and a call whose question changes for the sixth time ends with `ELICITATION_QUESTION_CHANGED`, so a question that is another one on every run never completes. One answer completes one run: a second answer to the same `elicitId` is told that nothing is pending. Cloudflare KV has no delete that only one caller wins, so two answers at the same moment can both run the tool there: use Redis or the D1 store where that matters.

## Under MCP 2026-07-28

There are no server-to-client requests in this revision. `this.elicit()` answers the first call with `resultType: 'input_required'` and a `requestState`; the client retries with `inputResponses`, and `execute()` runs again **from the top** with each asked `elicit()` returning its answer. Keep side effects after the last `elicit()`, or make them idempotent.

- An accepted answer is validated against the schema; a mismatch (or an unknown `action`) fails the call with `INVALID_INPUT`.
- A client without the `elicitation` capability for the mode gets error `-32021`. Capabilities come with each request, and `this.elicit()` checks them itself. A session-based check such as `this.scope.notifications.getClientCapabilities(sessionId)` finds nothing here, so call `this.elicit()` directly.
- `sendElicitationResult` is not listed to 2026-07-28 clients.
- Anonymous callers keep their `requestState` across rounds (it binds to one shared anonymous principal).
- Each question is keyed by its place among the call's questions (`elicitation-1`, `elicitation-2`, ...), and one that
  changed since it was asked gets a new key (`elicitation-1.1`): a client answers the keys it is sent. What a tool
  called with `this.callTool()`, or by an agent's model, asks is keyed under that call
  (`tool:<name>:<n>/elicitation-1`): the retry finds the call by its tool and arguments, wherever it makes it. When the
  arguments your tool passes change from run to run (a time, a count), the call finds the answers to the questions it
  asks again in the same words, whatever its arguments are by then. So a question names what it is about ("Remove
  report.pdf?"): an answer to "Sure?" may count for another item, or for several such calls. A page to open is the same question at the same `url`; its `elicitationId` does not
  count, and one that is a random UUID does not count in the `url` either.
- A question or a `this.sample()` prompt with a value that changes on each run (a time, a count, a random ID) never gets
  its answer in such a call: it is asked anew each time. It counts as a changed question: the first change logs a
  warning that names the tool, and the sixth ends the call with `ELICITATION_QUESTION_CHANGED`. A question that comes
  after one that was answered is a new one, not a change. A call an agent's model or a CodeCall script makes with other
  arguments is another call: it always asks anew, and that is not counted.
- A tool that asks questions in an order a retry may change, or about the items of a list that gets shorter as they are
  confirmed, gives each step an input scope of its own. Its questions then never take another step's answer, and a
  question that moved up in the list does not count as changed:

  ```typescript
  import { runInInputScope } from '@frontmcp/sdk';

  const [first, second] = await Promise.allSettled(
    ['deploy', 'notify'].map((step) => runInInputScope(step, () => this.callTool('confirm', { action: step }))),
  );
  // questions: 'deploy/tool:confirm:1/elicitation-1', 'notify/tool:confirm:1/elicitation-1'
  ```

  A scope must name the step, not the attempt, so the retry gives it the same keys. Clients send the keys back as they
  got them. CodeCall runs each script call in `codecall/<runId>/<position>`. An `idempotent` tool resumed from its
  checkpoint skips `execute()` but counts its questions as asked, so a question of a hook after `execute()` keeps its key
  (see `idempotency.md`).

- **More than one instance? Set `VAULT_SECRET` (or `JWT_SECRET`) to the same value on every instance.** `requestState` is signed with `VAULT_SECRET`, else `JWT_SECRET`, else a random per-process key; under the per-process key a round that lands on another instance (or after a restart) fails verification and the tool asks its first question again. Production servers with `redis`/`transport.persistence` but neither secret log a startup warning, and each rejected round logs `reason: 'bad-signature'` with a `hint` naming `VAULT_SECRET`.

## See also

- [`19-tool-with-elicitation`](../examples/19-tool-with-elicitation.md)
- [`execution-context.md`](./execution-context.md)
- `config` skill — `elicitation.store` (Redis vs memory) configuration
