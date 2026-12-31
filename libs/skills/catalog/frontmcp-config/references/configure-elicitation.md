---
name: configure-elicitation
description: Configure interactive user input during tool execution for confirmations, choices, and forms
---

# Configuring Elicitation

Elicitation allows tools to request interactive input from users mid-execution — confirmations, choices, or structured form data.

## When to Use This Skill

### Must Use

- Tools need user confirmation before destructive actions (delete, deploy, overwrite)
- Building interactive multi-step workflows that require user decisions mid-execution
- Tools need structured form input from the user during execution (e.g., parameter selection, file choice)

### Recommended

- Adding a safety gate to tools that modify external systems (databases, APIs, deployments)
- Implementing approval flows where a tool must get explicit consent before proceeding
- Multi-instance production deployments where elicitation state must be shared via Redis

### Skip When

- Tools are fully autonomous and never need user input -- elicitation adds overhead when unused
- The MCP client does not support elicitation -- check client capabilities first (see Notes section)
- Only need input validation, not mid-execution prompts -- use Zod input schemas on the `@Tool` decorator

> **Decision:** Use this skill when tools need to pause execution and request interactive input from the user; skip if all tools run autonomously without user interaction.

## Enable Elicitation

### Basic (In-Memory)

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  elicitation: {
    enabled: true,
  },
})
class Server {}
```

### With Redis (Distributed/Production)

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  elicitation: {
    enabled: true,
    redis: { provider: 'redis', host: 'localhost', port: 6379 },
  },
})
class Server {}
```

The keys start with `mcp:elicit:<hash of info.name>:`, so servers of different names on one Redis, SQLite or Cloudflare
store keep their elicitations apart, and all instances of a deployment need the same `info.name`. A `keyPrefix` you set in
`redis` is used as it is, except the default `mcp:` (BC2-365).

### On Cloudflare Workers

`elicitation: { enabled: true }` needs no store on a Worker, unless a question must outlive its request:

| Client                                                                      | What the Worker needs                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| On MCP 2026-07-28, with elicitation                                         | Nothing: the question is in the result of the call, and the client calls again with the answer. Set `VAULT_SECRET` (else a `JWT_SECRET` of 32 bytes or more is used), so every isolate accepts it                                               |
| On an older version, with elicitation                                       | `sessions: {}` on the Cloudflare deployment in `frontmcp.config`: the question goes out on the stream of the call, and the answer reaches the Durable Object that holds the session                                                             |
| Without elicitation                                                         | The same `sessions`; or, for a signed-in caller, a store the isolates share: `elicitation.redis` (Upstash too), or `persistent.storage` in D1 or a Durable Object. Else the call fails with `ELICITATION_NOT_SUPPORTED`, which names these ways |
| Any, for a [persistent question](#persistent-questions-outlive-the-session) | `persistent.storage` in D1 or a Durable Object, and a signed-in caller or a session                                                                                                                                                             |

```typescript
@FrontMcp({
  info: { name: 'my-worker', version: '1.0.0' },
  apps: [MyApp],
  http: { auth: { people: 'loopback-token' } },
  elicitation: {
    enabled: true,
    // or { type: 'cloudflare-durable-object', cloudflareDurableObject: { binding: 'FRONTMCP_STORE' } }
    persistent: { storage: { type: 'cloudflare-d1', cloudflareD1: { binding: 'FRONTMCP_DB' } } },
  },
})
class Server {}
```

`storage: { d1: {} }` or `storage: { durableObject: {} }` on the Cloudflare deployment in `frontmcp.config` adds the
binding to `wrangler.toml`. Without it the Worker does not start: `the cloudflare-d1 store cannot be opened`, with the
name of the binding. The store takes the options of `tasks.storage`. Cloudflare KV and Upstash are refused for
persistent questions: neither changes a value in one step, so an answer could count twice.

- **The secret:** in production the Worker does not start with such a store until `MCP_SESSION_SECRET` (or
  `MCP_ELICITATION_SECRET`) is set (`npx wrangler secret put MCP_SESSION_SECRET`). It encrypts the questions, answers and
  sign-ins in the store, so nobody who can write to the database can answer or sign in as another. In development the
  server warns.
- **Several servers on one store** keep their questions apart by `info.name`. Two servers of one name, such as staging
  and production, need `cloudflareD1: { keyPrefix: 'staging:' }`, or `cloudflareDurableObject: { name: 'staging' }`. A
  `keyPrefix` beside `type` fails startup.

**Signing a person in to the inbox of a Worker.** A Worker has no terminal, and its stderr is a log, so it prints no
link and no startup token, whatever `inboxLinks` and `startupToken` say (`printQuestionInboxLink()` fails with
`ElicitationNotSupportedError`). This holds for every edge runtime. A tool sends the caller's person a one-time code by a
channel of its own, a mail or a chat message, and never returns it to the client:

```typescript
import { LoopbackTokenAuth, questionSubjectOf, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({ name: 'send_inbox_link', inputSchema: {}, outputSchema: { expiresAt: z.number() } })
class SendInboxLinkTool extends ToolContext {
  async execute() {
    const subject = questionSubjectOf(this.tryGetContext()?.authInfo);
    const { code, expiresAt } = await this.get(LoopbackTokenAuth).issueCode({ subject });
    const link = `https://my-worker.example.com/_frontmcp/people/login?code=${code}&next=/_frontmcp/inbox`;
    await this.get(MAILER).sendToCaller(link);
    return { expiresAt };
  }
}
```

The codes and the people's sessions are kept beside the questions, in the same D1 database or Durable Object, so a code
made at one isolate signs the person in at another, once, and a deployment signs nobody out. Only digests of them are
stored, encrypted with the secret above. A code lasts a minute;
`http: { auth: { people: { mode: 'loopback-token', codeTtlMs: 600_000 } } }` gives a mail ten, the most. `createCode()`
fails here, since only one isolate would know its code, and so does `people: { store: false }`, at startup. On a Worker
with no such store, `issueCode()` fails and names the setting.

## ElicitationOptionsInput

```typescript
interface ElicitationOptionsInput {
  enabled?: boolean; // default: false
  store?: false; // keep the elicitation state in memory, whatever the top-level redis or sqlite
  redis?: RedisOptionsInput; // storage for elicitation state; else the top-level redis, else the top-level sqlite
  persistent?: boolean | { ttlMs?: number; storage?: StorageConfig; inboxLinks?: 'terminal' | 'stderr' | 'off' }; // questions that outlive the session
}
```

## Using Elicitation in Tools

When elicitation is enabled, tools can request user input via the MCP elicitation protocol:

```typescript
import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'delete_records',
  description: 'Delete records from the database',
  inputSchema: {
    table: z.string(),
    filter: z.string(),
  },
  outputSchema: { deleted: z.number() },
})
class DeleteRecordsTool extends ToolContext {
  async execute(input: { table: string; filter: string }) {
    // Count records that would be deleted
    const db = this.get(DB_TOKEN);
    const count = await db.count(input.table, input.filter);

    // Request confirmation from user before proceeding
    const confirmation = await this.elicit({
      message: `This will delete ${count} records from ${input.table}. Are you sure?`,
      requestedSchema: {
        type: 'object',
        properties: {
          confirmed: { type: 'boolean', description: 'Confirm deletion' },
        },
        required: ['confirmed'],
      },
    });

    if (!confirmation || !confirmation.confirmed) {
      return { deleted: 0 };
    }

    const deleted = await db.delete(input.table, input.filter);
    return { deleted };
  }
}
```

## How It Works

1. Tool calls `this.elicit()` with a message and requested schema
2. Server sends an `elicitation/request` to the client
3. Client displays the request to the user (UI varies by client)
4. User responds with structured data matching the schema
5. `this.elicit()` returns the user's response, parsed by the schema; an accepted answer that doesn't match it fails the call with `INVALID_INPUT`
6. Tool continues execution with the response

## Persistent Questions (Outlive the Session)

A question can wait longer than the call that asked it: a person answers it later in the **inbox** (a web page, or
`frontmcp inbox`), and the answer reaches the waiting call, or the next call of the same caller that asks it.

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  http: { port: 3000, auth: { people: 'loopback-token' } }, // the inbox's routes need people auth
  elicitation: { enabled: true, persistent: true }, // or { ttlMs: 86_400_000, storage: { type: 'sqlite', sqlite: { path } } }
})
class Server {}
```

```typescript
import { printQuestionInboxLink, Tool, ToolContext, ToolInputOf, ToolOutputOf, z } from '@frontmcp/sdk';

const approveDeployInput = { version: z.string() };
const approveDeployOutput = { approved: z.boolean() };
type ApproveDeployInput = ToolInputOf<{ inputSchema: typeof approveDeployInput }>;
type ApproveDeployOutput = ToolOutputOf<{ outputSchema: typeof approveDeployOutput }>;

@Tool({ name: 'approve_deploy', inputSchema: approveDeployInput, outputSchema: approveDeployOutput })
class ApproveDeployTool extends ToolContext {
  async execute(input: ApproveDeployInput): Promise<ApproveDeployOutput> {
    const answer = await this.elicit(`Deploy ${input.version}?`, z.object({ approve: z.boolean() }), {
      ttl: 60_000, // how long THIS call waits
      persist: { key: `deploy-${input.version}` }, // keep the question (default: elicitation.persistent.ttlMs, 24 h)
    });
    return { approved: answer.status === 'accept' && answer.content?.approve === true };
  }
}

const inboxLinkOutput = { expiresAt: z.number() };
type InboxLinkOutput = ToolOutputOf<{ outputSchema: typeof inboxLinkOutput }>;

// Print a one-time sign-in link to the caller's inbox on the server console, for the person at the machine
@Tool({ name: 'inbox_link', inputSchema: {}, outputSchema: inboxLinkOutput })
class InboxLinkTool extends ToolContext {
  async execute(): Promise<InboxLinkOutput> {
    return printQuestionInboxLink(this); // { expiresAt }: the link itself goes to stderr, never to the MCP client
  }
}
```

- **Who a question belongs to (its subject):** `principal:<iss>#<sub>` for a signed-in caller, so a reconnect, or
  any session of that user, gets the answer and a user of the same `sub` at another issuer does not; else
  `session:<id>` for the verified session. Without an `iss` it is `principal:direct#<sub>` for a user of a direct call
  or a connected client, `principal:<sub>` for one of an in-memory connection, and `issuerless-principal:<sub>` for a
  token over HTTP. For a caller with a tenant, `tenant-principal:<tenant>:` stands before `principal:`, with the tenant
  URL-encoded, as in `tenant-principal:acme:principal:<iss>#<sub>` or `issuerless-tenant-principal:acme:principal:<sub>`.
  An anonymous caller with neither is refused
  (`ElicitationNotSupportedError`). `questionSubjectOf(authInfo)` gives the whole subject, with the tenant. Questions are kept per server
  (`info.name`): servers of another name that share the store, or the default file, do not share them.
- **Who may answer:** only a person signed in **for that subject**. `printQuestionInboxLink(this)` prints a one-time
  link whose code is bound to the caller's subject; the session it buys sees and answers that subject's questions only,
  and opens no other people page. The caller gets only `{ expiresAt }`: a code in a tool result would let the agent sign
  in and approve its own question. Another subject gets an empty inbox and `404` for any question id; a person signed in
  with the startup token gets `401`. An app that reaches its people another way (email, a chat) can make the code
  itself with `await LoopbackTokenAuth.issueCode({ subject })` (or `createCode({ subject })`, which does not wait for a
  store and so does not work with questions in D1 or a Durable Object) and must send it to the person only.
- **Where the link is printed (`persistent.inboxLinks`):** whoever reads the link can answer the caller's questions,
  the agent included. `'terminal'` (default) prints it on stderr only while stderr is a terminal; with stderr going to a
  pipe or a file (a stdio MCP client's log, `frontmcp dev --stdio`'s bridge log, an agent that started the server and
  reads its output, a log collector) `printQuestionInboxLink()` fails with `ElicitationNotSupportedError` and prints
  nothing. `'stderr'` prints it there anyway (stderr only the person reads, such as `docker logs` on their machine);
  `'off'` never prints, for apps that send `issueCode({ subject })` codes themselves. An agent that runs commands as the
  OS user of the server can read its terminal, its store and its environment, and so answer its own questions whatever
  this setting: give such an agent no persistent approvals, or run the server as another user.
- **The inbox (`auth: 'subject'` routes):** `GET /_frontmcp/inbox` (a page), `GET /_frontmcp/questions` (JSON,
  `no-store`), `GET /_frontmcp/questions/events` (SSE of the same view, updated on every change; with questions in D1 or
  a Durable Object the stream gives the current view and ends, and the page asks again every 3 seconds),
  `POST /_frontmcp/questions/:id/answer` with `{ "action": "accept" | "decline" | "cancel", "content"?: {...} }`. They run
  through the `http:route` flow, so the answer route gets the same-origin check (`403` from another site). An accept is
  validated against the question's schema (`400`); a second answer gets `409`.
- **The CLI:** `frontmcp inbox --url <server>` asks for the link on a terminal, or reads it from stdin or
  `FRONTMCP_INBOX_LINK`, so its code shows in no process list or shell history (`frontmcp inbox '<link>'` works too).
  It spends the link's one-time code like a browser, lists the questions (and asks on a terminal);
  `--answer <id> --content '{"approve":true}'` (or `--decline` / `--cancel`) answers one. Each run needs a fresh link. It
  follows no redirect, takes plain `http` for a loopback server only, and strips terminal control characters from what
  the server sends.
- **Delivery, once:** the waiting call gets the answer; when it stopped waiting (its `ttl` passed, or the session ended:
  a client's `DELETE` stops the call before it answers `204` on the instance it reaches, on a distributed deployment's
  owner, and on the 1.14 instances listening on a shared Redis session store; an instance it can't reach, as with a
  SQLite store, checks the store before it hands the answer over), it fails with `QuestionPendingError` (`408`) and the
  answer waits for the next call that asks the same key. When a newer call of the subject asks while one waits, the newer one
  waits for it and the older fails with `QuestionSupersededError`. Each answer is handed to one call only.
- **Storage:** `persistent.storage` (memory, redis, sqlite, D1 or a Durable Object), else `elicitation.redis`, else the server's `redis`, else
  its `sqlite`, else `questions.sqlite` in `$FRONTMCP_HOME` (`~/.frontmcp`, made owner-only). Serverless needs one
  named. On Cloudflare Workers it is D1 or a Durable Object (see [On Cloudflare Workers](#on-cloudflare-workers)). An
  edge runtime keeps no question in `redis` (it needs a TCP connection), in `sqlite` without a driver of its own (a
  local file) or in `memory` (it ends with the isolate), so those fail startup there with `InvalidQuestionStoreError`
  (`it is not available on an edge runtime ...`). A `persistent.storage` that names Redis, or on an edge runtime D1 or a
  Durable Object, with neither `elicitation.redis` nor the server's `redis` set, keeps the elicitation state too unless `elicitation.store` is `false`; with the server's `sqlite` set, the elicitation state stays there.
  `elicitation.store: false` keeps only the elicitation state in memory (it takes no `elicitation.redis` beside it);
  the questions keep following `persistent.storage`. In the browser build, persistent questions need
  `storage: { type: 'memory' }`: any other store fails startup with `BrowserStoreUnavailableError`. With `MCP_ELICITATION_SECRET` (or `MCP_SESSION_SECRET` /
  `MCP_SERVER_SECRET`) set, questions and answers are encrypted at rest (AES-256-GCM with a key derived from the secret
  and the subject, storage keys are HMACs). Without one, Redis, D1, a Durable Object and a SQLite file that another
  user can read or replace, or in whose folder another user can write (such as `/tmp`), fail startup in production, and
  the server warns in development. The default file is refused when the group or others could read it or replace it. Changing the secret drops the waiting questions (they expire with
  their TTL). An answer nobody took is dropped with its question when `ttlMs` passes. An invalid `persistent` fails
  startup with `InvalidQuestionStoreError`.
- **A waiting call on a Worker:** it reads its question again every 5 seconds, so it gets an answer given at another
  isolate within that time. Waiting takes no CPU time, but each read is a query of the request, and the plan of the
  account limits those: keep `ttl` short (a minute), and let the client call again. When the platform or the client ends
  the request first, the question stays, the person still answers it, and the next call with its key gets the answer.
- `persist.ttlMs` must be longer than the call's `ttl`; URL mode cannot be persisted (`INVALID_INPUT`).
- **Who is woken.** A change to a question (asked, answered, taken) wakes only the call waiting on that question, in any
  process on the storage, through a topic of its own named by the question's storage key (digests, so neither the
  subject nor the key shows); the inbox's live list still follows every change. On SQLite that topic's counter expires
  with its question. Up to 1.12.2 every change woke every waiting call on the server, each reading its own question.

## Confirming Skilled OpenAPI Actions

`@frontmcp/plugin-skilled-openapi` asks through elicitation before an action's request when its `confirm` option names
the action, by HTTP method, by a tag of the operation or of a skill that lists it, or by operationId. Without
`confirm` nothing asks, so destructive actions run unasked until you configure it.

```typescript
@FrontMcp({
  info: { name: 'billing', version: '1.0.0' },
  apps: [],
  elicitation: { enabled: true },
  plugins: [
    SkilledOpenApiPlugin.init({
      source: { type: 'static', path: './bundle.json' },
      confirm: { methods: ['DELETE'], tags: ['destructive'], whenUnsupported: 'refuse' },
    }),
  ],
})
class Server {}
```

- The question is `{ confirmed: boolean }`. `execute_action` and an operation tool ask after the call is authorized
  and its input checked, naming the action, its summary and its whole input, defaults included. Characters that don't
  show (line breaks, zero-width and bidirectional ones) and spaces other than the ordinary one are written as escapes.
- A question over 8,192 characters isn't asked, with `'allow'` too: nothing is sent, and the call fails with
  `the user's confirmation is needed for <actionId>, and the question can't be shown in full; nothing was sent`.
- `run_workflow` asks once, before its script starts, about the matching actions the script names as strings, so a
  script that deletes twelve records asks once. A matching action the question didn't name fails with an error that
  tells the model to write its id as a string.
- A decline sends nothing and fails the call with `the user declined: <actionId>`.
- A client without the elicitation capability, or a server with `enabled: false`, can't be asked: the action is
  refused (`whenUnsupported: 'refuse'`, the default) or runs unasked (`'allow'`). The plugin doesn't use the
  elicitation fallback, where the model would answer for the user.
- The generated CLI (`frontmcp build --target cli`) asks in the terminal (`y/N`), in-process and through its daemon;
  `--yes` answers yes, and with no terminal and no `--yes` it declines. See `build-for-cli`.
- `load_skill` marks each action that asks with `asksForConfirmation: true`.
- The skill audit log records what the confirmation came to on each call's `http-call-*` record, as `confirmation`:
  `not_required`, `confirmed`, `skipped`, `declined` or `unanswered`. See `skill-audit-log`.
- A managed Worker's `confirm` (`createEdgeMcp({ managed: { confirm } })`) asks the same way with
  `elicitation: { enabled: true }`. See `deploy-to-cloudflare-skills-only`.

## Notes

- When `enabled: false` (default), `this.elicit()` is not available — keeps resource overhead low
- When enabled, tool output schemas are automatically extended with elicitation fallback type
- Use Redis storage for production/multi-instance deployments; on Cloudflare Workers, see [On Cloudflare Workers](#on-cloudflare-workers)
- The `elicitation:request` and `elicitation:result` flows (and their `ElicitationRequestHook` / `ElicitationResultHook` plugin hooks) run on every transport, including the in-process client of `connect()` / `createDirect()`; an unanswered question fails with `ElicitationTimeoutError` there too, and one that the client answers with a JSON-RPC error fails with that error at once
- Not all MCP clients support elicitation — handle gracefully when `this.elicit()` returns `undefined`

## Verification

```bash
# Enable elicitation and start
frontmcp dev

# Test with an MCP client that supports elicitation
# The tool should pause and request user input
```

## Common Patterns

| Pattern                      | Correct                                                                 | Incorrect                                                        | Why                                                                                                              |
| ---------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Handling unsupported clients | Check `if (!confirmation)` after `this.elicit()` and provide a fallback | Assuming `this.elicit()` always returns a value                  | Not all MCP clients support elicitation; `undefined` is returned when the client cannot handle the request       |
| Schema for confirmation      | Use `{ confirmed: { type: 'boolean' } }` in `requestedSchema`           | Using a plain string prompt without a schema                     | Structured schemas let the client render proper UI controls (checkboxes, dropdowns) instead of free-text input   |
| Redis for production         | Set `elicitation: { enabled: true, redis: { provider: 'redis', ... } }` | Using in-memory elicitation state in a multi-instance deployment | In-memory state is per-process; if the response arrives at a different instance, the elicitation context is lost |
| Enabled flag                 | Explicitly set `elicitation: { enabled: true }`                         | Omitting the `enabled` field and expecting elicitation to work   | Elicitation is disabled by default (`enabled: false`) to minimize resource overhead                              |
| Answer after a disconnect    | `persist: { key }` with `elicitation.persistent`, answered in the inbox | A long `ttl` alone                                               | A plain question dies with its session; a persistent one waits in the store for the next call of the caller      |

## Verification Checklist

### Configuration

- [ ] `elicitation.enabled` is set to `true` in the `@FrontMcp` decorator
- [ ] For production/multi-instance: `elicitation.redis` is configured with a valid Redis provider
- [ ] With elicitation state in Redis, or in a SQLite file another user can read or replace, or in whose folder another user can write, production has `MCP_ELICITATION_SECRET`, `MCP_SESSION_SECRET` or `MCP_SERVER_SECRET`: without one the server does not start (`elicitation: the redis store needs a secret in production`). `elicitation.store: false` keeps the state in memory instead
- [ ] The `requestedSchema` in `this.elicit()` calls uses valid JSON Schema objects

### Runtime

- [ ] Tool execution pauses when `this.elicit()` is called and the client supports elicitation
- [ ] The user sees a prompt or form matching the requested schema
- [ ] After the user responds, `this.elicit()` returns the structured data and the tool resumes
- [ ] When the client does not support elicitation, `this.elicit()` returns `undefined` and the tool handles the fallback gracefully

### Integration

- [ ] MCP client under test advertises elicitation support in its capabilities
- [ ] Destructive tools have elicitation-based confirmation gates before proceeding

## Troubleshooting

| Problem                                                                   | Cause                                                                             | Solution                                                                                                                    |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `this.elicit is not a function`                                           | Elicitation is not enabled in the server configuration                            | Set `elicitation: { enabled: true }` in the `@FrontMcp` decorator                                                           |
| `this.elicit()` returns `undefined` immediately                           | The connected MCP client does not support elicitation                             | Check client capabilities; provide a fallback code path for unsupported clients                                             |
| Elicitation works locally but fails in production                         | In-memory store loses state across multiple server instances                      | Configure `elicitation.redis` to share elicitation state via Redis                                                          |
| User sees raw JSON instead of a form                                      | The MCP client renders the `requestedSchema` as raw data rather than a form       | Use standard JSON Schema types (`boolean`, `string`, `enum`) that clients can render as UI controls                         |
| `ELICITATION_NOT_SUPPORTED` on a Worker: no store that keeps the question | The client has no elicitation, and the Worker neither sessions nor a shared store | Add `sessions: {}` to the Cloudflare deployment, or name `elicitation.redis` or a D1 or Durable Object `persistent.storage` |
| Tool hangs indefinitely waiting for user response                         | No timeout configured and user never responds                                     | Implement a timeout or cancellation mechanism in the tool logic to handle non-responsive users                              |
| `QuestionPendingError` from a persistent question                         | The call stopped waiting before anyone answered                                   | Answer in the inbox, then call again with the same `persist.key`: that call gets the answer                                 |
| The inbox is empty for the person                                         | They signed in for another caller                                                 | Open the link `printQuestionInboxLink(this)` printed for a call of the caller that asked                                    |
| `printQuestionInboxLink()`: an edge runtime has no terminal               | The stderr of an edge runtime is a log                                            | Send the person a code yourself, of the method the error names: `issueCode({ subject })` or `createCode({ subject })`       |
| `printQuestionInboxLink()`: stderr is not a terminal                      | `inboxLinks: 'terminal'` and the server's stderr is a pipe or a file              | Run the server in a terminal, or set `inboxLinks: 'stderr'` when only the person reads that output                          |

## Examples

| Example                                                                                               | Level        | Description                                                                         |
| ----------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------- |
| [`basic-confirmation-gate`](../examples/configure-elicitation/basic-confirmation-gate.md)             | Basic        | Request user confirmation before executing a destructive action.                    |
| [`distributed-elicitation-redis`](../examples/configure-elicitation/distributed-elicitation-redis.md) | Intermediate | Configure elicitation with Redis storage for multi-instance production deployments. |
| [`persistent-questions-inbox`](../examples/configure-elicitation/persistent-questions-inbox.md)       | Advanced     | Keep a question for its caller past the session, answered in the inbox or the CLI.  |

> See all examples in [`examples/configure-elicitation/`](../examples/configure-elicitation/)

## Reference

- [Elicitation Docs](https://frontmcp.dev/reference/sdk/elicit)
- Related skills: `configure-http`, `configure-transport`, `setup-redis`, `create-tool`
