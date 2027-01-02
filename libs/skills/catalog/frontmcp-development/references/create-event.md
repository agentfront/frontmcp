---
name: create-event
description: Declare the event types clients list with events/list and subscribe to (MCP Events, SEP-3415) with @Event or event(), with a name, argument and payload schemas, authorities and delivery modes, and the channel option that tells connected Claude Code sessions
---

# Events: What Clients Can Subscribe To

An event is a named kind of thing that happens in your system: an order is placed, an incident opens, a comment is
added. A client lists the server's event types with `events/list`, subscribes to one with arguments, and receives its
occurrences when no user is connected. This is MCP Events, the `io.modelcontextprotocol/events` extension (SEP-3415),
which ChatGPT reads from the top-level `events` capability.

This reference covers declaring events, what `events/list` answers, how a client subscribes by webhook with
`events/subscribe`, reads with `events/poll` or holds a stream with `events/stream`, and how the server publishes an
event and delivers it. An event is listed once the server performs a delivery mode the event allows (see
[Delivery Modes](#delivery-modes)). Claude Code has no client for these requests: an event with the `channel` option
is also sent to its open sessions (see [Telling a Claude Code Session](#telling-a-claude-code-session)).

## When to Use This Skill

### Must Use

- A client such as ChatGPT or an agent runtime should react to something that happens in your system without a user
  asking for it
- You declare what clients may watch: the event's name, the arguments of a subscription, and the shape of its payload

### Recommended

- You already notify people or other systems about something (a webhook, a queue message) and want agents to get it too

### Skip When

- A Claude Code session should answer back, or you connect a chat service or take a raw webhook: use a channel (see
  `frontmcp-channels`). To tell a connected Claude Code session about an event, set the event's `channel` option
- The client starts the work and waits for its result: use a tool, or a job for long work (see `create-job`)
- The server does recurring work on its own: use a duty (see `create-duty`)

> **Decision:** Use `@Event` for something a client subscribes to once and is told about each time it happens.

## Steps

### Step 1: Declare the event

```typescript
import { Event, EventContext, z } from '@frontmcp/sdk';

@Event({
  name: 'order.created',
  description: 'Fires when an order is placed',
  inputSchema: { status: z.string().optional().describe('Only orders in this status') },
  payloadSchema: { orderId: z.string(), status: z.string(), total: z.number() },
})
export class OrderCreated extends EventContext {}
```

The class must extend `EventContext`. It needs no methods: an event without them is delivered, as published, to every
subscription of its name.

### Step 2: Or declare it with `event()`

```typescript
import { event, z } from '@frontmcp/sdk';

export const orderShipped = event({
  name: 'order.shipped',
  payloadSchema: { orderId: z.string(), carrier: z.string() },
});
```

`event()` takes the same options as `@Event`, and infers the types of an event's arguments and payload from its schemas.

### Step 3: Register it in `events`

```typescript
@App({ name: 'orders', events: [OrderCreated, orderShipped] })
class OrdersApp {}
```

Declaring an event turns events on. Each event runs with the providers of the app that declares it (`this.get()`), as
that app's tools do. An app that declares events cannot be a lazy app.

### Step 4: Check what clients see

`events/list` answers one definition per event. On a server whose auth signs callers in, an event is offered by
poll, push and webhook; on a server in public auth mode, by poll and push (see [Delivery Modes](#delivery-modes)):

```json
{
  "events": [
    {
      "name": "order.created",
      "description": "Fires when an order is placed",
      "delivery": ["poll", "push", "webhook"],
      "inputSchema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": { "status": { "type": "string", "description": "Only orders in this status" } }
      },
      "payloadSchema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "orderId": { "type": "string" },
          "status": { "type": "string" },
          "total": { "type": "number" }
        },
        "required": ["orderId", "status", "total"],
        "additionalProperties": false
      }
    }
  ]
}
```

A schema converted from Zod names its JSON Schema dialect in `$schema`. The input schema of an event that declares no
`inputSchema` is written by hand and has no `$schema` (see Schemas).

## `@Event` Options

| Field                | Type                            | Default                        | Notes                                                                                   |
| -------------------- | ------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------- |
| `name`               | `string`                        | Required                       | Unique in the server. 1 to 128 characters, no whitespace or control characters          |
| `title?`             | `string`                        | None                           | The name `events/list` gives to show to people                                          |
| `description?`       | `string`                        | The title, else the name       | Tells the client's model what the event means and when it fires                         |
| `inputSchema?`       | Zod raw shape or `z.object()`   | No arguments                   | The arguments of a subscription: filters and options                                    |
| `payloadSchema`      | Zod raw shape or `z.object()`   | Required                       | The `data` of each occurrence                                                           |
| `delivery?`          | `('poll'\|'push'\|'webhook')[]` | Every mode the server performs | Restricts the event to these modes. At least one                                        |
| `authorities?`       | Profile name, names, or policy  | Open to every caller           | Who may list the event and subscribe to it (see `frontmcp-authorities`)                 |
| `tags?`              | `string[]`                      | None                           | For your own grouping, read with `entry.getTags()`                                      |
| `hideFromDiscovery?` | `boolean`                       | `false`                        | Leaves the event out of `events/list`. A client that knows the name can still subscribe |
| `availableWhen?`     | `EntryAvailability`             | Always                         | Where the event exists: `runtime`, `os`, `deployment`, `env`, `surface`                 |
| `ttl?`               | `{ defaultMs?, maxMs? }`        | The server's                   | Subscription lifetime bounds for this event. `defaultMs` must not exceed `maxMs`        |
| `priority?`          | `'high' \| 'normal'`            | `'normal'`                     | The order of the webhook deliveries that wait for a slot (see [Priority](#priority))    |
| `channel?`           | `true \| { content?, meta? }`   | Off                            | Also sends each occurrence to connected Claude Code sessions. Not a delivery mode       |

An invalid option throws `InvalidDecoratorMetadataError` (`INVALID_DECORATOR_METADATA`) when the class is decorated or
`event()` is called, naming the field: `@Event invalid metadata for "name": An event name must not contain whitespace
or control characters`.

## Names

A subscription names its event, so each event of a server needs its own name. Two events with one name fail startup
with `EventNameConflictError` (`EVENT_NAME_CONFLICT`): `Event "order.created" is declared twice: each event of a server
needs its own name. Rename one of them with @Event({ name }).` The same class or function listed by two apps is one
event, not a conflict.

Keep a name for as long as clients may hold subscriptions to it. For a change that breaks the payload or the
arguments, declare a new name and serve both for a while.

## Schemas

- `inputSchema` and `payloadSchema` take a Zod raw shape (`{ orderId: z.string() }`) or a `z.object()`. Subscription
  arguments and event payloads are objects, so any other schema is refused.
- Clients get both as JSON Schema, `inputSchema` converted the way `tools/list` converts a tool's:
  `entry.getInputJsonSchema()` and `entry.getPayloadJsonSchema()`.
- An event without `inputSchema` takes no arguments. Its input JSON Schema is
  `{ "type": "object", "properties": {}, "additionalProperties": false }`.
- An argument marked with `.meta({ 'x-mcp-header': 'Region' })` travels in an `Mcp-Param-Region` header too, for proxies
  that route by it. Under protocol 2026-07-28 the server refuses a poll, stream, subscribe or unsubscribe whose header is
  missing or differs (see [Mirrored request headers](../../frontmcp-deployment/references/protocol-versions.md)).
- Add optional fields over time. Do not remove, rename or retype a field of a name clients already subscribe to.
- Keep payloads small: what a client needs to decide what to do, with an id it can pass to a tool for the rest.

## Delivery Modes

MCP Events has three delivery modes: `webhook` (the server POSTs each event to a callback URL), `poll` and `push`. An
event is offered in the modes the server performs, within the event's own `delivery` when it sets one
(`scope.events.deliveryModesOf(entry)`).

| Server performs           | Event's `delivery` | Offered in                     |
| ------------------------- | ------------------ | ------------------------------ |
| `poll`, `push`, `webhook` | Not set            | `poll`, `push`, `webhook`      |
| `poll`, `push`, `webhook` | `['poll']`         | `poll`                         |
| `poll`, `push`            | `['webhook']`      | Not served: no mode is left    |
| None                      | Any                | No event is served (see below) |

A server that performs no delivery mode serves no events: it does not advertise the capability, and `events/list`
answers `-32601` (Method not found), as on a server without events. Declared events are still registered and checked
at startup.

The server performs `poll` unless `events.poll.enabled` is `false`, on every runtime and in every auth mode (see
[Polling](#polling)).

The server performs `webhook` when its auth signs callers in (any `auth.mode` other than `public`) and
`events.webhook.enabled` is not `false`. A subscription belongs to a caller, so in public mode the server logs
`Webhook event delivery is off: the server runs in public auth mode, so a subscription would have no owner.` and
offers its events by poll and push only. On a server that does not perform `webhook`, `events/subscribe` and
`events/unsubscribe` answer `-32601` (Method not found).

The server performs `push` unless `events.push.enabled` is `false`, except in a serverless deployment. A Cloudflare
Worker performs it with `notifications` (see [Streaming](#streaming)).

## Who Sees an Event

`events/list` answers per caller:

- **`authorities`**: an event the caller's roles, permissions or policy do not allow is left out, as a guarded tool is
  left out of `tools/list`. An event whose policy throws is left out, and the others are still listed. The server
  refuses to start when an event declares `authorities` and `@FrontMcp({ authorities })` is not set, or when a rule
  checks nothing: `Authorities configuration required: Event "payroll.run" declare 'authorities' metadata ...`.
- **`hideFromDiscovery: true`**: the event is never listed.
- **`availableWhen`**: an event the process excludes (`runtime`, `os`, `deployment`, `env`) is not registered at
  all, so another event may use its name there. `surface` is checked per request: `surface: ['agent']` hides the event
  from MCP clients.

### Over a subscription's life

A subscription is checked when it is created and again while it lives, not only when the event is listed. When a
publish reaches a subscription whose last check is older than `subscriptions.reauthorizeEveryMs` (5 minutes), the
server checks its stored owner (the `subscriber` of the last `events/subscribe`) with its stored arguments:

1. The event's `authorities`, with the arguments as the rule's input, and the owner's principal, roles and claims as the
   rule's `user`.
2. Then the event's `authorize(args, subscriber)`, on a context created for that owner: `this.authInfo` holds the
   owner's claims, `sub`, `iss` and scopes, and no token.

The check runs in a request of that owner, whichever request publishes: a tool that `authorize()` calls with
`this.callTool()` runs for the owner, with no token and no headers.

The first that does not allow the owner decides:

- **A refusal** ends the subscription: the rule denies, or `authorize()` throws a public error (an
  `EventForbiddenError`, or any `PublicMcpError`). The subscription is removed, the event's `onUnsubscribe` runs with
  the reason `'terminated'`, and a SEP-3415 subscription's callback gets a `terminated` envelope with the reason
  `Access revoked`. A tool that `authorize()` calls runs as the subscriber and counts against the subscriber's
  limits: when the subscriber may not call that tool, or reaches a limit (its `rateLimit`, say), the subscription ends.
- **A check that could not be made** keeps the subscription: the rule's evaluation throws, or `authorize()` throws any
  other error (an upstream that is down, a timeout). The event is not delivered to it this time, the server logs
  `reauthorize: the access of subscription <id> could not be checked`, and the next publish checks it again. The same
  holds for a subscription stored by an earlier version that does not say exactly who its owner is, until the client
  refreshes it: one stored by 1.15.7 or earlier where a provider may name the user (local mode with `providers`, remote
  mode with `additionalIssuers` or `verifyIssuer: false`), for example. It holds too for a person an ID-JAG named, while
  `assertionGrants.resolveIssuer` cannot say whether their provider still has an entry. That log line reads
  `loadSubscriptions: the owner of subscription <id> could not be checked`.
- **An `authorize()` that needs the owner's token** cannot be answered later: a tool of a remote app with `remoteAuth`
  mode `forward` has none to send, for example. An error that asks for credentials (`REMOTE_AUTH_ERROR`,
  `AUTHORIZATION_REQUIRED`, `TOOL_CREDENTIALS_REQUIRED`, also from a tool `authorize()` calls) is a check that could not
  be made. Each `events/subscribe` of the client asks with its token, and is good for `subscriptions.reauthorizeEveryMs`.
  After that the subscription gets nothing until the client refreshes it, so decide by the owner's claims, or ask the
  upstream with the server's own credentials.

`authorities` and `authorize()` run again before each retry of a delivery too, on every runtime and however new the last
check is. A right that was withdrawn after the publish therefore ends the subscription at the next retry, and the
delivery is dropped. A first attempt is checked only when it comes later than `subscriptions.reauthorizeEveryMs` after
the last check. The two have `webhook.delivery.timeoutMs` (10 seconds) together to answer. Where the check of a retry
cannot be made, or is not answered in time, the last one holds until it is older than that; then the delivery is kept
and waits 30 seconds for the next check.

The loop that reads an event with `check()` for its webhook subscriptions checks each owner the same way, before it
calls `check()` for that subscription (see [Events with `check()` over webhook](#events-with-check-over-webhook)).

An open `events/stream` is checked the same way, with the reader as it was when the stream opened and the request's
arguments, at the first heartbeat after `subscriptions.reauthorizeEveryMs`:

- A refusal ends it with `notifications/events/terminated` and the reason `Access revoked`. The reader's request has
  their token, so an error that asks for credentials is a refusal here.
- A check that could not be made keeps it open: the server logs `The access of stream <id> could not be checked`, the
  stream sends heartbeats but no events, and checks again at the next heartbeat. Once a check allows the reader,
  events flow again, after an `active` with `truncated: true` when published events were held back meanwhile. A
  stream of an event with `check()` does not call it while its access is unchecked.
- For a reader an ID-JAG named, the entry behind their token is also checked before each event. While
  `assertionGrants.resolveIssuer` cannot say whether it is as it was, the stream is held in the same way, logs
  `The owner of stream <id> could not be checked`, and asks again at the next heartbeat.

This is the split `events/subscribe` makes: it passes on what a public error says as the `reason`, and answers any
other error with `the event refused it`. When subscribing, both refuse, since there is no subscription to keep yet.
Throw an `EventForbiddenError` (or a `PublicMcpError`) from `authorize()` for "no", and let an upstream failure throw
as it is.

## `events/list`

- Events are ordered by name.
- Answers come in pages of 40. A page that is not the last has a `nextCursor`, which the client sends back as `cursor`.
  A `cursor` of `null`, or none, asks for the first page. A cursor is base64-encoded JSON with an `offset`: one that
  does not decode, whose offset is not a non-negative integer, or whose offset is past the end of the caller's list is
  refused as invalid input. The server does not check that it issued the cursor.
- Under protocol 2026-07-28 the result has `resultType: "complete"`. It carries no cache hints.
- The request runs the hookable `events:list` flow, with the stages `parseInput`, `findEvents`,
  `filterByAvailability`, `filterByAuthorities`, `filterByDiscovery`, `parseEvents` and `finalize`, which runs after
  a success or a failure. Hook it with `ListEventsHook`:

```typescript
import { ListEventsHook, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

@Plugin({ name: 'beta-events' })
class BetaEventsPlugin {
  @ListEventsHook.Did('findEvents')
  hideBetaEvents(ctx: FlowCtxOf<'events:list'>) {
    const stable = ctx.state.required.events.filter(({ event }) => !event.getTags().includes('beta'));
    ctx.state.set('events', stable);
  }
}
```

With `@frontmcp/observability`, each `events/list` request is traced as an `events/list` span.

## Subscriptions

A client subscribes to one event with `events/subscribe`, naming a callback URL and the secret deliveries are signed
with:

```json
{
  "method": "events/subscribe",
  "params": {
    "name": "order.created",
    "arguments": { "status": "paid" },
    "delivery": { "mode": "webhook", "url": "https://hooks.example.com/mcp", "secret": "whsec_<base64>" },
    "ttlMs": 3600000
  }
}
```

```json
{ "id": "sub_3f2a…", "refreshBefore": "2026-10-02T12:00:00.000Z", "cursor": null, "truncated": false }
```

- `delivery.mode` may be left out; `webhook` is the only mode `events/subscribe` takes.
- For an event without `check()`, `cursor` and `maxAgeMs` are accepted and ignored, and the answer's `cursor` is
  `null`. For an event with `check()`, see [Events with `check()` over webhook](#events-with-check-over-webhook).
- Under protocol 2026-07-28 the client sends the event name in the `Mcp-Name` header, and the result has
  `resultType: "complete"`.

### Identity and refresh

A subscription is identified by its owner, its callback URL, the event name and its arguments: the `id` is `sub_` and
32 hex characters derived from them, never taken from the request. The owner is the signed-in caller,
`principal:<iss>#<sub>` (`issuerless-principal:<sub>` when the token has no `iss`, `principal:<sub>` for a user a host
names in process without one). Arguments are compared as they were sent, in canonical
JSON: another key order is the same subscription, but `{}` and `{ "limit": 10 }` are two, also when `limit` defaults to 10. Your methods get the arguments as the event's `inputSchema` parses them. Refresh and unsubscribe with the arguments
you subscribed with.

Subscribing again with the same identity refreshes the subscription instead of creating a second one. A refresh:

- grants the lifetime again and answers the new `refreshBefore`
- replaces the secret; when it differs, the replaced one stays on the subscription for
  `events.webhook.rotationGraceMs` (5 minutes)
- replaces the stored owner (`subscriber`: roles, permissions, scopes, claims, tenant) with the caller as it is now
- sets the subscription active again
- adds `deliveryStatus` to the answer: `{ active, lastDeliveryAt, lastError, failedSince? }`. `active: false` tells that
  delivery was suspended until this refresh; the next one answers `true`. `failedSince` is there only after a failure

Two `events/subscribe` calls for one subscription at the same time store it once. The call that loses answers with
what the other stored, `truncated` included, when both asked for the same secret, `ttlMs`, `cursor` and `maxAgeMs` and
the other's `onSubscribe` has returned. Otherwise it fails with JSON-RPC `-32603` and
`data.code: 'EVENT_SUBSCRIBE_CONFLICT'` (`EventSubscribeConflictError`). A refresh that arrives while the
subscription's `onSubscribe` still runs fails the same way. Send the same call again: it refreshes the stored
subscription. SEP-3415 defines no error for this case.

A setup that stopped before `onSubscribe` returned, because the process exited, leaves a subscription that is not set
up. Once `subscriptions.setupLeaseMs` (1 minute) has passed since it was stored, the next `events/subscribe` for the
same subscription creates it anew and calls `onSubscribe` again, so set `setupLeaseMs` longer than your slowest
`onSubscribe`. Whether a setup has finished does not affect delivery: events are delivered to the subscription from
when it is stored.

### What is checked

In this order. The first check that fails answers the request:

| Check                                                                                                          | Error                   | `data`                                              |
| -------------------------------------------------------------------------------------------------------------- | ----------------------- | --------------------------------------------------- |
| The event exists and is offered on the caller's surface                                                        | `NotFound`              | `{ kind: 'event', name }`                           |
| The mode is `webhook` and the event is offered by webhook                                                      | `Unsupported`           | `{ feature: 'deliveryMode', value, supported }`     |
| The caller is signed in (not anonymous)                                                                        | `Forbidden`             | `{ reason }`                                        |
| The event's `authorities` allow the caller, with the arguments as the rule's input                             | `Forbidden`             | `{ reason }`                                        |
| The arguments match `inputSchema`                                                                              | Invalid params          | `-32602`                                            |
| The event's `authorize(args, subscriber)` does not throw                                                       | `Forbidden`             | `{ reason }`                                        |
| The URL is `https`, has no credentials, and its host is not local, private or metadata                         | Invalid params          | `-32602`                                            |
| The secret is `whsec_` and base64 that decodes to 24 to 64 bytes                                               | Invalid params          | `-32602`                                            |
| A new subscription keeps the caller within `subscriptions.maxPerPrincipal`                                     | `ResourceExhausted`     | `{ limit: 'subscriptions', max }`                   |
| The URLs, arguments and cursors of the caller's subscriptions stay within `subscriptions.maxBytesPerPrincipal` | `ResourceExhausted`     | `{ limit: 'subscriptionBytes', max }`               |
| The callback host got fewer than 10 verification attempts in the last minute                                   | `ResourceExhausted`     | `{ limit: 'verifications', max: 10 }`               |
| The callback proves it accepts deliveries (see below)                                                          | `CallbackEndpointError` | `{ reason }`, a category such as `challenge_failed` |

When `authorize()` throws a `PublicMcpError`, its message is the `reason` the client reads. Any other error is
answered as `the event refused it`.

Each error has two JSON-RPC codes. A caller detected as OpenAI (ChatGPT) gets the design-sketch code, every other
caller the SEP-3415 one, unless `events.compat` pins a dialect:

| Error                   | SEP-3415 | Design sketch |
| ----------------------- | -------- | ------------- |
| `NotFound`              | `-32023` | `-32011`      |
| `Forbidden`             | `-32024` | `-32012`      |
| `ResourceExhausted`     | `-32025` | `-32013`      |
| `Unsupported`           | `-32026` | `-32014`      |
| `CallbackEndpointError` | `-32027` | `-32015`      |

The classes are exported from `@frontmcp/sdk`: `EventNotFoundError`, `EventForbiddenError`,
`EventResourceExhaustedError`, `EventUnsupportedError`, `EventCallbackEndpointError`.

### Callback verification

Before a subscription is stored, its callback must prove it accepts MCP deliveries. The first of these that holds is
enough:

1. The URL is one of `events.webhook.allowedCallbacks`, or continues one at a `/`.
2. The same caller verified the same URL less than `events.webhook.verification.cacheTtlMs` (1 hour) ago.
3. The callback's origin serves `/.well-known/mcp-webhook-receiver.json` with `{ "receivers": ["/hooks/"] }`, and the
   callback's path is one of those, or continues one at a `/`: `/hooks` covers `/hooks/orders`, not `/hooks-archive`
   (BC2-548). The document is read once per origin every 5 minutes.
4. The callback answers a challenge: the server POSTs `{ "type": "verification", "challenge": "<nonce>" }`, signed
   with the subscription's secret (`webhook-id: msg_verification_…`, `webhook-timestamp`, `webhook-signature`,
   `X-MCP-Subscription-Id`), and the callback must answer `2xx` with `{ "challenge": "<nonce>" }`.

A failed verification answers `CallbackEndpointError` with a category only: `challenge_failed`, `timeout`,
`connection_refused`, `tls_error`, `http_4xx` or `http_5xx`. The callback is contacted with the same protection as a
delivery: `https` only, a public address, no redirects.

### Lifetime

| `ttlMs` in the request | Granted                                                                           |
| ---------------------- | --------------------------------------------------------------------------------- |
| Left out               | `subscriptions.defaultTtlMs` (1 hour), or the event's `ttl.defaultMs`             |
| A number               | That many milliseconds, between `minTtlMs` (1 minute) and `maxTtlMs` (24 hours)   |
| `null`                 | No expiry (`refreshBefore: null`) when allowed (see below); otherwise the maximum |

An event's `ttl.maxMs` lowers the maximum for that event, never raises it. No expiry is granted only with
`subscriptions.allowNoExpiry: true`, a store that outlives the process (`events.store`), and an event without
`ttl.maxMs`.

A subscription whose lifetime is over is no longer returned, and its event's `onUnsubscribe(args, subscription,
'expired')` is called once. A long-lived process looks for expired subscriptions every 60 seconds. On serverless and
edge runtimes the look happens on an `events/subscribe` or `events/unsubscribe` request or a `publish()`, at most once a
minute. A stored subscription is removed one hour after its end: when no such request came by then, neither
`onUnsubscribe` nor the `events:ended` flow runs for it.

### Unsubscribing

`events/unsubscribe` takes the same `name`, `arguments` and `delivery.url`, and answers `{}`. When the caller
holds no such subscription the answer is `NotFound` (`-32023`), so a client that repeats an unsubscribe takes `NotFound`
as done, as `EventsClient` does. ChatGPT (`events.compat: 'sketch'`) is answered `{}` each time. An anonymous caller is
answered `Forbidden`.

### What the event is told

- `onSubscribe(args, subscription)` runs once, when a subscription is created, never on a refresh. When it throws, the
  subscription is removed and the client gets the error.
- `onUnsubscribe(args, subscription, reason)` runs once when it ends, with `'unsubscribed'`, `'expired'` or
  `'terminated'` (the server ended it, see [Over a subscription's life](#over-a-subscriptions-life)). When it throws,
  the error is logged.
- `onSubscribe`, and `onUnsubscribe` with `'unsubscribed'`, run in the request of the owner who asked. `onUnsubscribe`
  with `'expired'` or `'terminated'` runs in a request with no caller, whichever request found the end of the webhook
  subscription: read whose it was from `subscription.subscriber`, and call the upstream with the server's own
  credentials. A poll subscription ends in a request of its caller instead (see
  [The poll subscription](#the-poll-subscription)).
- `subscription` is `{ id, name, mode, subscriber }`. `check()` gets the same one (see
  [Whose events `check()` reads](#whose-events-check-reads)).

### Where subscriptions are kept

In memory by default: they end with the process, and a production server that offers events by webhook says so in its
startup warning about state kept in memory (`storage.memory`). With `events.store.sqlite: { path }` or `events.store.redis` they
are kept, and shared by every process of the server. A kept store holds webhook secrets, so it needs a secret to
encrypt them with: `MCP_EVENTS_SECRET`, else `MCP_SESSION_SECRET`, else `MCP_SERVER_SECRET`. Without one the server
refuses to start. Upstash is refused: it has no atomic compare-and-set.

On Cloudflare Workers, keep them in a D1 database or a Durable Object, which all isolates of the Worker share. In
memory, each isolate would know only the subscriptions made on it:

```typescript
@FrontMcp({
  info: { name: 'shop', version: '1.0.0' },
  apps: [OrdersApp],
  events: { store: { type: 'cloudflare-d1' } }, // or 'cloudflare-durable-object'
})
class ShopServer {}
```

```js
// frontmcp.config.js: the build writes the binding into wrangler.toml
module.exports = {
  name: 'shop',
  entry: './src/main.ts',
  deployments: [{ target: 'cloudflare', storage: { d1: {} } }], // or { durableObject: {} }
};
```

Set the secret with `wrangler secret put MCP_EVENTS_SECRET`. The store uses the binding `FRONTMCP_DB` or
`FRONTMCP_STORE`; `cloudflareD1: { binding, table }` and `cloudflareDurableObject: { binding, name }` name others.
Without the binding the server does not start: it answers `503`, and the log names the binding and where to declare it.
Cloudflare KV is refused: it has no compare-and-set. `events.store.sqlite` runs only inside a Durable Object, on the
object's own SQLite database (see `setup-sqlite`). What is delivered when is in
[Deliveries of a Worker](#deliveries-of-a-worker).

An app with an endpoint of its own (`splitByApp`, or a standalone app) keeps its subscriptions, events and cursors under
keys of its own, `<keyPrefix>app:<hash of the app's id>:`, so what one app publishes goes to the subscribers of that app
(since 2.0).

`scope.events.subscriptions` is the server's `EventSubscriptions`, with its `store` (`get`, `listByEvent`,
`countByPrincipal`, `update`, `delete`). The store's records hold the webhook secret and the full callback URL: to
show who is subscribed (a settings page, a health check, an admin tool), use `listSubscriptions()` instead.

### Listing subscriptions

`await scope.events.listSubscriptions(eventName?)` lists the subscriptions of every registered event, or of one. It
only reads: nothing is swept or changed. Each entry has `id`, `eventName`, `mode` (`'webhook'`, `'poll'` or `'push'`,
as `subscription.mode` in `onSubscribe`), `principalKey` (`undefined` for the lease or stream anonymous callers share),
`subscriber` (`sub`, with `iss`, `tenantId` and `principalIssuer`, the issuer that named the subject when it is not the
server's own) and `arguments`:

- `'webhook'`: from the store every process shares, with `dialect`, `createdAt`, `updatedAt` (the last
  `events/subscribe`), `expiresAt` (`null` for no expiry), `verifiedAt`, `lastAuthorizedAt`, `active` (`false` while
  suspended) and `delivery`: `host` (the callback's host and port), `failures`, and `suspendedSince`, `lastDeliveryAt`,
  `lastError` and `failedSince` when set.
- `'poll'`: a lease this process holds (see [The poll subscription](#the-poll-subscription)), with `expiresAt`, when it
  lapses unless a poll renews it.
- `'push'`: an `events/stream` this process holds open.

An entry has no webhook secret or signing key, no callback URL beyond its host, and none of the owner's claims, roles,
permissions or scopes. `arguments` are listed as the event's input schema parsed them, so keep secrets out of them.
`scope.events.pollLeases.list(eventName?)` and `scope.events.streams.list(eventName?)` list the two kinds this process
holds on their own.

Reach `scope.events` without casts: a tool or a resource reads `this.scope.events`, a flow hook
`ctx.get(ScopeEntry).events` (the flow's own `scope` is protected), a provider takes `ScopeEntry` in `inject`. The limits are exported from `@frontmcp/sdk`: `POLL_LEASE_MIN_MS` (5 minutes),
`POLL_LEASE_INTERVALS` (5), `pollLeaseMs(nextPollMs)` (the lease of a poll interval), `POLL_LEASE_SWEEP_INTERVAL_MS`,
`MAX_POLL_LEASES` and `MAX_OPEN_STREAMS` (per process), `SUBSCRIPTION_SWEEP_INTERVAL_MS` (the webhook expiry sweep),
`SUSPEND_AFTER_FAILURES` (20), `SUSPEND_AFTER_MS` (15 minutes) and `SUSPEND_AFTER_WAITING` (250 deliveries).

```typescript
import { EventEndedHook, Plugin, ScopeEntry, type FlowCtxOf } from '@frontmcp/sdk';

@Plugin({ name: 'listeners' })
class ListenersPlugin {
  @EventEndedHook.Did('notifyEnded')
  async countListeners(ctx: FlowCtxOf<'events:ended'>) {
    const { eventName } = ctx.state.required.record;
    const listening = (await ctx.get(ScopeEntry).events?.listSubscriptions(eventName)) ?? [];
    console.log(`${listening.length} subscription(s) to ${eventName} left`);
  }
}
```

### Hooks

Both requests run hookable flows. `events:subscribe` (`EventSubscribeHook`) has the stages `parseInput`,
`resolveDialect`, `findEvent`, `checkAvailability`, `requireWebhookMode`, `requireSubscriber`,
`checkEntryAuthorities`, `validateArguments`, `authorize`, `validateDelivery`, `findSubscription`, `enforceLimits`,
`verifyCallback`, `grantTtl`, `upsertSubscription`, `notifySubscribed`, `startReplay` (for an event with `check()`,
see [Events with `check()` over webhook](#events-with-check-over-webhook)), `buildResult` and `finalize`.
`events:unsubscribe` (`EventUnsubscribeHook`) has `parseInput`, `resolveDialect`, `requireSubscriber`,
`removeSubscription`, `buildResult` and `finalize`. From `removeSubscription` on, its state has `subscriptionId`, the
id the request names, and `removed`, the subscription it removed as it was stored, without its signing secrets
(`delivery` holds `mode` and `url`, never `secret` or `previousSecret`; since 1.14), or `undefined` when none matched
(the request succeeds either way). The subscribe flow's state has the stored subscription in `record`. `finalize` runs
after a success or a failure: attach a `Finally` hook there for work that must see refused requests too.

Every end of a webhook subscription runs `events:ended` (`EventEndedHook`): the client's `events/unsubscribe`
(`'unsubscribed'`), its lifetime running out, found by the sweep or by a refresh (`'expired'`), and the server ending
it, because its owner was refused when checked again or it stayed suspended too long (`'terminated'`). It runs right
after the event's `onUnsubscribe`, with the stages `parseInput`, `notifyEnded`, `buildResult` and `finalize`, and its
state has `record` (the subscription as it was stored, without its signing secrets, as `removed` above, and with
`owner`, see below), `subscription` (what `onUnsubscribe` got), `reason`, and for `'terminated'` `termination`, the
error its callback is told (`{ code, message, data: { reason } }`).

- An end the owner asked for (`'unsubscribed'`) runs in the owner's request. An `'expired'` or `'terminated'` end runs
  as a request of its own, with no caller, whatever request found it (another caller's subscribe or tool call, or the
  sweep): `this.context` and the context's `authInfo` in a hook never name another caller. Up to 1.13 it ran in the
  context of the request that found it.

- `record.owner` is what names the owner in the server's later requests: the token's subject, and the issuer, tenant and
  principal that go with it. Where a `claimsResolver` decides the claims of `subscriber`, it also has the token's own
  `claims`, so it can hold some the resolver leaves out: don't write it to a log as a whole. A subscription stored by an
  earlier version has none.
- It runs once per subscription across every process: only the process whose store removed the subscription runs
  it, as with `onUnsubscribe`. Like `onUnsubscribe` it is not retried: a process that stops between the two loses it.
- What a hook throws is logged. The subscription stays ended, and `events/unsubscribe` answers `{}` as before.
- A subscription whose `onSubscribe` threw never started, so it runs nothing. Poll leases and streams do not run it.

```typescript
import { EventEndedHook, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

@Plugin({ name: 'subscription-audit' })
class SubscriptionAuditPlugin {
  @EventEndedHook.Did('notifyEnded')
  recordEnd(ctx: FlowCtxOf<'events:ended'>) {
    const { record, reason } = ctx.state.required;
    console.log(`subscription ${record.id} to ${record.eventName} ended: ${reason}`);
  }
}
```

```typescript
import { EventSubscribeHook, Plugin, PublicMcpError, type FlowCtxOf } from '@frontmcp/sdk';

@Plugin({ name: 'callback-policy' })
class CallbackPolicyPlugin {
  @EventSubscribeHook.Will('verifyCallback')
  refuseForeignCallbacks(ctx: FlowCtxOf<'events:subscribe'>) {
    const { url } = ctx.rawInput.request.params.delivery;
    if (!url.startsWith('https://hooks.example.com/')) throw new PublicMcpError('callback host is not ours');
  }
}
```

With `@frontmcp/observability`, the two requests are traced as `events/subscribe` and `events/unsubscribe` spans.

## Publishing

Publish an occurrence from any context (a tool, a job, an agent, a channel, a route) with `this.events`:

```typescript
import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({ name: 'place_order', inputSchema: { orderId: z.string(), total: z.number() } })
class PlaceOrderTool extends ToolContext {
  async execute({ orderId, total }: { orderId: string; total: number }) {
    const { eventId, matched } = await this.events.publish(OrderCreated, { orderId, status: 'paid', total });
    return { orderId, eventId, matched };
  }
}
```

- The first argument is the `@Event` class, what `event()` returned, or the event's name. With the class or the
  function, `data` has the type of `payloadSchema`.
- `data` is validated against `payloadSchema` before anything is sent.
- The result is `{ eventId, matched }`: `matched` is how many subscriptions a delivery was queued for. In a
  long-lived process deliveries happen after `publish()` returned. On a serverless, edge or browser runtime the first
  attempt of each delivery is made before `publish()` resolves (all of them at once, within `delivery.concurrency`),
  so `publish()` can take as long as the slowest callback, up to `webhook.delivery.timeoutMs`. A browser build without
  `AsyncContext` makes them one after another, so there it can take as long as all of them together. On a Cloudflare
  Worker the attempts go on when the tool does not await `publish()` or its caller hangs up, for as long as the
  platform's `waitUntil` allows (about 30 seconds after the answer).
- Outside a context, use `scope.events.publisher`. A provider, a duty or a worker takes the publisher in its
  constructor: see [Publishing from Background Code](#publishing-from-background-code).
- `matched` counts the webhook deliveries queued by this publish. Readers that poll or hold a stream are not counted:
  a poll reads the occurrence at its next request, and a stream filters it for its own reader.
  On a server that performs no webhook mode, `publish()` answers `matched: 0`.
- A service that does not link the SDK publishes with an HTTP request: see
  [Publishing over HTTP](#publishing-over-http).

| Option            | Type                                          | Default                         | Notes                                                       |
| ----------------- | --------------------------------------------- | ------------------------------- | ----------------------------------------------------------- |
| `eventId?`        | `string`                                      | `evt_` and 24 random characters | Pass the upstream id to let receivers deduplicate on it     |
| `timestamp?`      | `string \| Date`                              | Now                             | When it happened. Delivered as ISO 8601 in UTC              |
| `subscriptionId?` | `string`                                      | Every subscription of the event | Deliver to this one subscription only                       |
| `audience?`       | `{ sub?, tenantId?, roles?: { any?, all? } }` | Every owner                     | Narrows by the OWNER of each subscription, before `match()` |
| `priority?`       | `'high' \| 'normal'`                          | The event's own `priority`      | For this occurrence alone (see [Priority](#priority))       |

`audience.sub` and `audience.tenantId` take one value or several. `roles.any` needs one of the roles, `roles.all`
every one. They are compared with the owner as stored on the subscription, which each `events/subscribe` replaces.
`audience.sub` names a user as a rule on `user.sub` does (since 2.0, BC2-240): by the subject, or by
`qualifiedSubject(sub, { issuer })` from `@frontmcp/sdk` for a user another issuer named, which is
`subscriber.principalIssuer`. A subject does not say its tenant: for an issuer with several tenants, name `tenantId`
beside `sub`, or the event reaches the person of that subject in each of them. `audience.tenantId` is compared with
`subscriber.tenantId`, so it reaches no owner without a tenant.

Mistakes of the server author are thrown, not delivered:

| Error                      | Message                                                                                             |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| `EventNotRegisteredError`  | ``Event "<name>" is not registered, so it cannot be published. List it in the `events` of an app.`` |
| `InvalidEventPublishError` | `Event "<name>" cannot be published: its data does not match payloadSchema: ...`                    |
| `InvalidEventPublishError` | `Event "<name>" cannot be published: its priority must be "high" or "normal", not "urgent"`         |
| `EventsNotEnabledError`    | `Events are not enabled on this server, so nothing can be published. ...`                           |

### Which subscriptions receive it

`publish()` runs the hookable `events:publish` flow (`EventPublishHook`), with the stages `validate`,
`bufferOccurrence` (keeps the occurrence for `events/poll` and `events/stream`), `pushToStreams`, `loadSubscriptions`, `dropInactive`, `filterByAudience`, `reauthorize`, `match`, `transform`, `enforceBodyLimit`,
`enqueue`, `bridgeToBus` (see [Events on the Server's Event Bus](#events-on-the-servers-event-bus)),
`notifyChannelSessions` (see [Telling a Claude Code Session](#telling-a-claude-code-session)) and `buildResult`:

1. Suspended subscriptions are left out.
2. `audience` narrows by owner.
3. For an event with `authorities` or `authorize()`, an owner whose last check is older than
   `subscriptions.reauthorizeEveryMs` (5 minutes) is checked again, the rule first, then `authorize()` (see
   [Over a subscription's life](#over-a-subscriptions-life)). An owner refused loses the subscription: it is removed,
   `onUnsubscribe(args, subscription, 'terminated')` runs, and a SEP-3415 subscription's callback gets a `terminated`
   envelope. When the check could not be made, the event is not delivered to that subscription this time and the
   subscription is kept.
4. `match(event, args, subscriber)` decides per subscription. Without it, every subscription receives the event.
5. `transform(event, args, subscriber)` returns the event as that subscription receives it: an occurrence with
   `eventId`, `name`, `timestamp` and `data`.
6. A delivery whose JSON body is over 262144 bytes is dropped for that subscription and logged. It is never truncated.

A `match()` or a `transform()` that throws for one subscription is logged, and that subscription alone is left out.

`match()` and `transform()` run for the subscription's owner: `this.authInfo` names that owner, and so does a tool they
call with `this.callTool()`. They get one event object per subscription and publish. The owner's token is not stored, so
such a tool has no token and no headers to pass on. A subscription stored by an earlier version that does not say
exactly who its owner is gets no event from an event with these methods, which is logged, until the client refreshes it.

```typescript
export const orderCreated = event({
  name: 'order.created',
  inputSchema: { status: z.string().optional() },
  payloadSchema: { orderId: z.string(), status: z.string(), total: z.number() },
  match(occurrence, args) {
    return args.status === undefined || args.status === occurrence.data.status;
  },
});
```

## Publishing over HTTP

Another service (a backend, a queue consumer, a cron container) publishes an event with one `POST`, without linking
the SDK. The endpoint is off until `events.publishEndpoint.enabled` is `true`:

```typescript
@FrontMcp({
  info: { name: 'shop', version: '1.0.0' },
  apps: [OrdersApp],
  events: { publishEndpoint: { enabled: true, secret: process.env['EVENTS_PUBLISH_SECRET'] } },
})
class ShopServer {}
```

```bash
body='{"name":"order.created","data":{"orderId":"o-1","status":"paid","total":42}}'
timestamp=$(date +%s)
signature=$(printf '%s.%s' "$timestamp" "$body" | openssl dgst -sha256 -hmac "$EVENTS_PUBLISH_SECRET" -r | cut -d' ' -f1)
curl -X POST https://mcp.example.com/events/publish \
  -H 'Content-Type: application/json' \
  -H "X-FrontMCP-Timestamp: $timestamp" \
  -H "X-FrontMCP-Signature: v1=$signature" \
  --data-binary "$body"
```

The answer is `202` with what `publish()` returns: `{ "eventId": "evt_…", "matched": 1 }`. The request goes through the
same `EventPublisher.publish()` as `this.events.publish()`, so the `events:publish` flow and its hooks run for it.

| Body field        | Type                                          | Notes                                                              |
| ----------------- | --------------------------------------------- | ------------------------------------------------------------------ |
| `name`            | `string`                                      | Required. The name of a registered event                           |
| `data`            | `object`                                      | Required. Validated against the event's `payloadSchema`            |
| `eventId?`        | `string`                                      | 1 to 255 visible ASCII characters, no space. See Repeated requests |
| `timestamp?`      | `string`                                      | A date `new Date()` reads, such as `2026-10-02T12:00:00Z`          |
| `audience?`       | `{ sub?, tenantId?, roles?: { any?, all? } }` | As the `audience` option of `publish()`                            |
| `subscriptionId?` | `string`                                      | As the `subscriptionId` option of `publish()`                      |

A key the endpoint does not know is refused with `400`, in the body, in `audience` and in `audience.roles`: a
misspelled `audience` never turns into a publish to everyone. `priority` is such a key: a request cannot set it, and
its deliveries have the `priority` the event declares.

The path is `events.publishEndpoint.path` (`/events/publish`), at the root of the server, not under the MCP entry
path. On a `splitByApp` server each app serves its own endpoint under its route base (`/billing/events/publish`), for
the events of that app. The endpoint answers `POST` only.

### Who may publish

`events.publishEndpoint.secret` decides which of two ways the endpoint knows its callers:

- **With `secret`** (at least 32 characters): every request is signed with it, exactly as a request to a workflow
  webhook is (see `create-workflow`). `X-FrontMCP-Timestamp` is the time of signing in Unix seconds.
  `X-FrontMCP-Signature` is `v1=` and the hex HMAC-SHA256, keyed with the secret, of the timestamp, a `.`, and the
  body's bytes exactly as sent. The server refuses a timestamp more than 5 minutes from its clock, either way, and a
  signature it already accepted: to send a request again, sign it again. The instances of a server share the
  signatures they accepted, so a signed request publishes at most once whichever of them gets it. They keep them in the
  store webhook workflows use (see `create-workflow` for the order): the server's `redis` or `sqlite`, else
  `events.store`, whose Redis comes before the server's `sqlite`. Without a store, each process remembers its own, and
  a serverless or edge server logs a warning at startup; in the deployment mode `distributed` the server does not start
  (since 2.0), unless `idempotency: { allowPerInstanceReplay: true }` is set. On Workers, the D1 database or Durable Object of `jobs.store`,
  `events.store` or `idempotency.store` keeps them. A request counts as used once its signature is right, whatever it is
  then answered.
- **Without `secret`**: the caller presents the bearer credentials of the MCP endpoint in the `Authorization` header,
  which the same `session:verify` flow verifies. An anonymous caller is refused, also on a server whose auth lets
  anonymous callers in. With `events.publishEndpoint.authorities`, the caller must satisfy that rule too. It is
  evaluated with the request body as the rule's input, so a rule can read `input.name`.

Without `secret`, `authorities` is required: the server does not start with neither. A rule that lets every signed-in
caller publish is `{ attributes: { conditions: [{ path: 'user.sub', op: 'exists', value: true }] } }`. This rule lets a
caller publish only the event its token names in the `publishes` claim:

```typescript
events: {
  publishEndpoint: {
    enabled: true,
    authorities: { attributes: { conditions: [{ path: 'input.name', op: 'eq', value: { fromClaims: 'publishes' } }] } },
  },
},
```

A bearer caller with a tenant (`authorities.claimsMapping.tenantId`, or its token's tenant claim) publishes only to its
own tenant: an `audience.tenantId` naming another tenant, alone or in a list, is answered `403`, and a request without
`audience.tenantId` reaches only the subscribers of the caller's tenant (a `subscriptionId` too). A caller without a
tenant cannot name one, and one whose token names a tenant that `auth.issuerTenants` does not list for its issuer is
answered `403`, whatever the audience. `events.publishEndpoint.crossTenant`, a rule like `authorities` and checked the
same way, lets the callers it grants name other tenants, or none for every tenant. Signed requests name no caller and
publish as sent.

```typescript
events: { publishEndpoint: { enabled: true, authorities: 'publisher', crossTenant: 'operator' } },
```

The server refuses to start when the endpoint could not tell who publishes, or cannot listen on its path. The first,
second, sixth and seventh of these are an `EventPublishEndpointError` (`EVENT_PUBLISH_ENDPOINT`), the third and fourth
are refused when `@FrontMcp` validates its options, and the fifth is an `AuthConfigurationError`:

| Configuration                                                                                          | Message                                                                                              |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `enabled: true`, no `secret`, and `auth.mode` is `public`                                              | `Event publish endpoint: the server runs in public auth mode, so nothing tells who publishes. ...`   |
| `enabled: true` with neither `secret` nor `authorities`                                                | `Event publish endpoint: set events.publishEndpoint.secret (at least 32 characters) for signed ...`  |
| `secret` shorter than 32 characters                                                                    | `events.publishEndpoint.secret must be at least 32 characters (make one with: openssl rand -hex 32)` |
| `secret` together with `authorities`                                                                   | `events.publishEndpoint takes secret or authorities, not both: a signed request names no caller ...` |
| `authorities` without `@FrontMcp({ authorities })`                                                     | `Authorities configuration required: events.publishEndpoint declare 'authorities' metadata ...`      |
| `path` is the MCP endpoint, `/health`, `/metrics`, a health probe, or under `/oauth` or `/.well-known` | `... path "/healthz" is on the reserved FrontMCP path "/healthz": choose another path`               |
| `path` is one an `@HttpRoute` or an `http.routes` entry answers for `POST`                             | `... path "/hooks" is already served by the route POST /hooks: choose another path`                  |

### What the endpoint answers

The request runs the hookable `events:publish-http` flow (`EventPublishHttpHook`), with the stages `checkIpFilter`,
`acquireQuota`, `readBody`, `authenticate`, `parseBody`, `checkAuthorities`, `checkTenant`, `findEvent`, `validatePayload`,
`claimEventId`, `publish`, `rememberResult`, `buildResponse` and `finalize`. `finalize` runs for every request,
however it ended. The first check that fails answers:

| Status | Body                                                                                         | When                                                                                         |
| ------ | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `403`  | The answer of `throttle.ipFilter`                                                            | The caller's address is denied                                                               |
| `429`  | The answer of `throttle.global`                                                              | The server's global rate limit is used up                                                    |
| `415`  | `{ error: 'The body must be application/json' }`                                             | The `Content-Type` is not `application/json`                                                 |
| `413`  | `{ error: 'Payload too large' }`                                                             | The body is over 262144 bytes (256 KiB), what one delivery may carry                         |
| `401`  | `{ error: 'Unauthorized' }`                                                                  | With `secret`: unsigned, malformed, outside the 5 minutes, a wrong signature, or sent before |
| `503`  | `{ error: 'The request was not taken; sign it again and retry later' }`                      | With `secret`: the store of accepted signatures failed or did not answer within 5 seconds    |
| `401`  | `{ error: 'Unauthorized' }`, and `WWW-Authenticate` when the server has a challenge          | Without `secret`: no token, or one the server cannot verify                                  |
| `401`  | `{ error: 'Unauthorized', message: 'Publishing needs a signed-in caller' }`                  | Without `secret`: an anonymous caller                                                        |
| `403`  | `{ error: 'Forbidden' }`, and `WWW-Authenticate`                                             | Without `secret`: the token lacks the scopes `auth.requiredScopes` asks for                  |
| `400`  | `{ error: 'Invalid publish request', issues: [{ path, message }] }`                          | The body is not a JSON object of the fields above                                            |
| `403`  | `{ error: 'Forbidden' }`                                                                     | `events.publishEndpoint.authorities` refuses the caller                                      |
| `403`  | `{ error: 'Forbidden', message: "audience.tenantId may name only the caller's own tenant" }` | The caller names a tenant not its own, and `crossTenant` does not allow it                   |
| `403`  | `{ error: 'Forbidden', message: "auth.issuerTenants does not list the caller's tenant" }`    | The token names a tenant its issuer may not name, and `crossTenant` does not allow it        |
| `404`  | `{ error: 'Event "<name>" is not registered' }`                                              | The server has no event of that name                                                         |
| `422`  | `{ error: 'data does not match the payloadSchema of event "<name>"', issues: [...] }`        | `data` does not match `payloadSchema`                                                        |
| `409`  | `{ error: 'Event "<name>" with eventId "<id>" is being published; retry for its answer' }`   | Another request with the same `eventId` is publishing right now                              |
| `202`  | `{ eventId, matched }`                                                                       | Published, or already published with this `eventId` (see below)                              |

`issues` name where a problem is (`path`, such as `total` or `audience`) and what it is (`message`). They never
repeat a value of the request. With a `secret`, every refused signature is the same `401`, and the server's log says
which check refused it: `authenticate: a publish request was refused: expired`. The Node server's JSON parser answers a body
that is not JSON with its own `400`, before the endpoint runs.

### Repeated requests

A request that names an `eventId` is idempotent for 10 minutes, per event name and, for a bearer caller with a tenant,
per tenant: a repeat within them is answered `202` with the answer of the first request, and nothing is published again.
The repeat is checked like any request first (its caller, its body, its `data`). A sender that retries after a timeout
therefore sends the same `eventId`, and signs the retry again.

- The answers are kept in the events store (`events.store`), so with `redis`, `sqlite` or a Cloudflare store every
  process or isolate of the server sees them. In memory they belong to one process.
- A publish that fails gives its `eventId` back: the retry publishes.
- When the store cannot keep the answer of a publish that succeeded, the request still answers `202` and the server
  logs a warning. A repeat within 60 seconds is then answered `409`, and a repeat after that publishes again.
- While the first request is still publishing, a repeat is answered `409`. A request that never finished (the
  process died) stops blocking its `eventId` after 60 seconds.
- A request without an `eventId` gets a generated one and is never deduplicated.

### Hooking the endpoint

```typescript
import { EventPublishHttpHook, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

@Plugin({ name: 'publish-audit' })
class PublishAuditPlugin {
  @EventPublishHttpHook.Did('findEvent')
  recordPublisher(ctx: FlowCtxOf<'events:publish-http'>) {
    const { publication, caller } = ctx.state;
    console.log(`${caller?.user?.sub ?? 'a signed request'} publishes ${publication?.name}`);
  }
}
```

`ctx.state.caller` is the bearer caller's auth info, and is not set for a signed request. With
`@frontmcp/observability`, each request is traced as an `events/publish-http` span.

A request the flow refuses (a bad signature, a stale timestamp, an invalid body, an unknown event) is the failure of
its run: the span ends with ERROR and the message `HTTP <status>: <error>`, and a hook that runs after it, such as
`@EventPublishHttpHook.Finally('finalize')`, reads it as `ctx.error` (code `EVENT_PUBLISH_REFUSED`, `statusCode` the
status). A published request, and a repeated `eventId` answered from its record, end without one. Up to 1.12.0 a
refusal ended its span OK. The `403` of `throttle.ipFilter` and the `429` of the server's rate limit still do.

## Publishing from Background Code

A provider, a duty or a worker is built before any request, so it has no `this.events`. It takes the server's
publisher in its constructor, by the `EventPublisher` class:

```typescript
import { App, event, EventPublisher, Worker, z, type WorkerInterface, type WorkerRunContext } from '@frontmcp/sdk';
import { watchFiles } from '@frontmcp/utils';

export const FileAdded = event({ name: 'file.added', payloadSchema: { path: z.string() } });

@Worker({ name: 'inbox-watcher', scope: 'machine' })
export class InboxWatcher implements WorkerInterface {
  constructor(private readonly events: EventPublisher) {}

  async run({ signal }: WorkerRunContext): Promise<void> {
    for await (const { path } of watchFiles('./inbox', { events: ['add'], signal })) {
      await this.events.publish(FileAdded, { path });
    }
  }
}

@App({ name: 'inbox', events: [FileAdded], providers: [InboxWatcher] })
class InboxApp {}
```

- `scope: 'machine'` runs the watcher in one process of the machine. Its lease lives in a SQLite file, which needs
  `@frontmcp/storage-sqlite` installed, or in the server's top-level `redis` when it has one. `scope: 'process'` needs
  neither, and runs it in every process (see `create-worker`).
- The same constructor parameter works in a `@Duty` (see `create-duty`) and in a plain `@Provider` class.
- Import `EventPublisher` as a value, not with `import type`: the parameter's type is what the server injects.
- A factory provider injects the publisher by the `EVENT_PUBLISHER` token. Use it where the build emits no
  constructor types (`tsx`, esbuild), and for a `@Worker` or `@Duty` class as well:

```typescript
import { App, AsyncProvider, EVENT_PUBLISHER } from '@frontmcp/sdk';

export const inboxWatcher = AsyncProvider({
  provide: InboxWatcher,
  name: 'inbox-watcher',
  inject: () => [EVENT_PUBLISHER] as const,
  useFactory: (events) => new InboxWatcher(events),
});

@App({ name: 'inbox', events: [FileAdded], providers: [inboxWatcher] })
class InboxApp {}
```

- Register the factory in `providers` in place of the class: the class registered by itself is built from its
  constructor types, which such a build does not emit.

- Providers are built before the server registers its events, and the publisher they get publishes through the
  server's own at the time of each call. Publish from `run()`, `onReady()` or later: a publish from a constructor or
  from `onBootstrap()` is refused with `EventsNotEnabledError`.
- On a server without events, `publish()` is refused with `EventsNotEnabledError`, as `this.events.publish()` is.
- `createContainer()` builds providers without a server, so it has no publisher: a provider that takes one fails to
  build there with `Provider <name> depends on EventPublisher, which is not registered (local or parent).`

## Telling a Claude Code Session

Claude Code has no client for `events/list`, `events/poll` or `events/stream`. What it reads while a session is open
is a channel notification (see `frontmcp-channels`). An event with the `channel` option is also sent that way, each
time it is published:

```typescript
import { Event, EventContext, z } from '@frontmcp/sdk';

@Event({
  name: 'deploy.finished',
  payloadSchema: { version: z.string(), status: z.string(), env: z.string() },
  channel: {
    content: (payload) => `Deploy ${payload.status}: ${payload.version}`,
    meta: (payload) => ({ env: payload.env }),
  },
})
export class DeployFinished extends EventContext {}
```

The server sends `notifications/claude/channel`, and Claude reads it as a `<channel>` tag:

```xml
<channel source="my-server" event="deploy.finished" event_id="evt_Zk3…" env="prod">
Deploy succeeded: 1.4.0
</channel>
```

| Option     | Type                                  | Default             | Notes                                                |
| ---------- | ------------------------------------- | ------------------- | ---------------------------------------------------- |
| `content?` | `(payload) => string`                 | The payload as JSON | The text of the tag                                  |
| `meta?`    | `(payload) => Record<string, string>` | None                | Attributes of the tag, beside `event` and `event_id` |

- `channel: true` sends the payload as JSON (`JSON.stringify(payload)`), with no attribute of your own.
- Both functions get the payload, typed by `payloadSchema`. `event()` takes the same option.
- Every message has `event`, the event's name, and `event_id`, the occurrence's `eventId`. A `meta` function cannot
  replace them. Claude Code sets `source` itself, from the name the server is configured under.
- Claude Code drops a `meta` key that has anything but letters, digits and underscores. FrontMCP replaces every other
  character of a key with `_`, so `deploy-version` is sent as `deploy_version`. An empty key, and a value that is
  `undefined` or `null`, are left out. Every other value is sent as a string.
- The server's `instructions` tell the model how to read it: `Events arrive as <channel> tags. A tag with event and
event_id attributes is an event this server published: event is its name, event_id its id.`
- An invalid option fails when the class is decorated: `@Event invalid metadata for "channel": channel must be true,
or { content?, meta? } with functions of the payload`.

### Who is told

Each channel capable session whose caller may see the occurrence. The stdio session is channel capable, and so is an
HTTP session whose client declared `experimental['claude/channel']`.

A session is checked as the caller of its latest request, so a change of its claims applies from the next occurrence
on. A session whose latest request came with a token that has since expired is told nothing, until it makes a request
with valid credentials. Over stdio the caller is anonymous, as for every stdio request, and has no credentials that
expire.

The event's own rules decide, as they do for a poll:

- **Anonymous callers** are told on a server in public auth mode only. On a server whose auth signs callers in, an
  anonymous session is told nothing, as it may not poll: that includes the stdio session.
- **`availableWhen.surface`**: an event that is not offered to MCP clients is told to no session.
- **`audience`**: an occurrence published for some owners is told to the sessions of those owners only. An anonymous
  caller is none of them.
- **`subscriptionId`**: an occurrence published for one subscription is told to no session, since no session is that
  subscription.
- **`authorities`, then `authorize(args, subscriber)`**: both run for each session on every publish, with empty
  arguments, in a request of the session's caller. `this.authInfo` holds that caller: its claims, `sub` and scopes, and
  no token. A session they refuse is not told. When the check could not be made, that session is not told this time, and
  the server logs `notifyChannelSessions: event "<name>" was not sent to session <id>...`.
- **`match()` and `transform()` do not run**: a session has no subscription arguments. Shape what a session reads with
  `content` and `meta`.

A session that cannot be written to is logged and left out: the publish and the other sessions are not affected. When
a `content` or a `meta` function throws, the server logs it and tells no session about that occurrence.

### What it is not

- **Not a delivery mode.** `events/list` does not show it, in `delivery` or anywhere else, and poll, push and webhook
  work as they do without it. An event may have `channel` and be offered in no delivery mode.
- **Not stored.** Like a channel, it is in-process and needs the session open: a session is told what its own process
  publishes while it is connected. Poll and webhook reach a client that is not connected now, and another process.
- **Not acknowledged.** Claude Code never answers a notification, and drops it silently when the session did not
  register the server as a channel (see
  [`channel-claude-code`](../../frontmcp-channels/references/channel-claude-code.md)).

### Turning it on and off

- An event with `channel` needs no `channels: { enabled: true }` and no `@Channel`.
- The server then serves Claude Code channels. It advertises `experimental['claude/channel']`. Over stdio it declines
  protocol revision 2026-07-28 for every stdio client, whatever `transport.defaultProtocolVersion` says: Claude Code
  delivers channel events only on a session opened with `initialize` (see
  [`channel-claude-code`](../../frontmcp-channels/references/channel-claude-code.md)). HTTP is unchanged.
- `channels: { enabled: false }` turns the option off for every event. The server logs once at startup: `Channels are
disabled (channels.enabled: false), so the channel option of 2 event(s) is ignored: "deploy.started",
"deploy.finished". Remove channels.enabled: false to send them to Claude Code sessions.`
- `events.enabled: false` turns events off, and the option with them.
- It runs in the `notifyChannelSessions` stage of `events:publish`, after `bridgeToBus`. A hook skips it for some
  events with an `@Around` that does not go on, as for the bridge.
- With metrics on (`metrics.enabled`), `frontmcp_events_channel_notified_total` counts the notifications sent, labelled
  `event`.

## Events on the Server's Event Bus

Each published event is also emitted on the server's in-process event bus (`scope.channelEventBus`), under the
event's name, with the occurrence as payload: `{ eventId, name, timestamp, data }`. What already listens on that bus
reacts to an event without subscribing to it:

- A workflow with `trigger: 'event'` and the event's name as `event` starts a run, with the occurrence as its input
  (see `create-workflow`).
- A channel with `source: { type: 'app-event', event: '<name>' }` gets the occurrence in `onEvent()` (see
  `frontmcp-channels`).

An `app-event` channel is no longer the way to tell Claude Code about a published event. Set the event's `channel`
option instead (see [Telling a Claude Code Session](#telling-a-claude-code-session)): it applies the event's own rules
to each session and needs no channel class, while a channel tells every subscribed session the same. Keep `app-event`
channels for events your code emits on the bus by hand. An event with `channel` and an `app-event` channel of its name
tell a session twice: the server warns about each such channel at startup, and logs at info level for an `app-event`
channel whose event has no `channel` option (see `channel-sources`).

```typescript
@Workflow({
  name: 'audit-orders',
  trigger: 'event',
  event: 'order.created',
  inputSchema: {
    eventId: z.string(),
    name: z.string(),
    timestamp: z.string(),
    data: z.object({ orderId: z.string(), status: z.string(), total: z.number() }),
  },
  steps: [{ id: 'audit', jobName: 'audit-order' }],
})
class AuditOrdersWorkflow {}
```

- The event is emitted once for each `publish()`, however many subscriptions receive it, and also when nobody is
  subscribed. An event published with an `audience` or a `subscriptionId` reaches the workflows, which run inside the
  server, but not the `app-event` channels, which would tell every connected session. A listener of your own hears
  such an event with `scope.channelEventBus.on(name, handler, { trusted: true })`.
- It is emitted by the `bridgeToBus` stage of `events:publish`, after the deliveries are queued. A publish that
  fails before that emits nothing.
- The bus exists when `channels.enabled` is set or a workflow has `trigger: 'event'`. Without it nothing is emitted.
- The bus is in-process: an event published in one process reaches the workflows and channels of that process.
- A workflow run that publishes the event that started it starts another run.
- Code that emits the same name on the bus by itself (`scope.channelEventBus?.emit('order.created', ...)`) reaches the
  same listeners, with whatever payload it passes.
- `events.bridge: false` turns the bridge off. A hook skips it for some events with an `@Around` that does not go on:

```typescript
import { EventPublishHook, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

@Plugin({ name: 'quiet-bridge' })
class QuietBridgePlugin {
  @EventPublishHook.Around('bridgeToBus')
  async keepInternalEventsOffTheBus(ctx: FlowCtxOf<'events:publish'>, next: () => Promise<unknown>) {
    if (ctx.rawInput.occurrence.name.startsWith('internal.')) return;
    await next();
  }
}
```

## Delivery

Each delivery is one POST to the subscription's callback. The body is the occurrence:

```json
{
  "eventId": "evt_Zk3…",
  "name": "order.created",
  "timestamp": "2026-10-02T12:00:00.000Z",
  "data": { "orderId": "o-1", "status": "paid", "total": 42 }
}
```

| Header                  | Value                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------- |
| `webhook-id`            | The same on every attempt of one delivery (see below)                                           |
| `webhook-timestamp`     | The Unix time of this attempt, in seconds                                                       |
| `webhook-signature`     | `v1,<base64>` over `<id>.<timestamp>.<body>`; two, separated by a space, while a secret rotates |
| `X-MCP-Subscription-Id` | The subscription's `id`                                                                         |
| `Content-Type`          | `application/json`                                                                              |

The body is serialized once: the same bytes are signed and sent on every attempt. The `webhook-id` depends on the
dialect the subscription was created in: a message id of its own (`msg_…`) under SEP-3415, the `eventId` under the
design sketch (ChatGPT). Either way it is the same for one event on one subscription, so an event published again
with the same `eventId` (a retry of a publish that failed part-way) reaches a receiver that deduplicates only once.
The server derives the message id from the subscription, the `eventId` and the secret of `events.store`, so it is the
same whenever and wherever the event is published again, and tells nobody else which event it is of. An event sent to a
subscription made anew gets a new one: a receiver that must take an event once ever compares the `eventId` in the body
too, per subscription. A memory store without a secret uses a key of its process.

### What a response means

| Response                                               | What the server does                                   |
| ------------------------------------------------------ | ------------------------------------------------------ |
| `2xx`                                                  | The delivery is done. The receiver has taken the event |
| `410` or `413`                                         | The delivery is dropped. It is never retried           |
| Any other status, a redirect, a timeout, no connection | The attempt failed. The delivery is retried            |

Delivery is at least once: a receiver can get the same delivery twice, so it deduplicates on `webhook-id`, and a tool
it calls in response should be safe to call twice. Events can arrive out of order.

### Retries

A delivery is attempted up to `webhook.delivery.maxAttempts` (5) times within `retryWindowMs` (15 minutes) of its
first attempt. The waits between them are 5 seconds, 20 seconds, 80 seconds and 5 minutes, each shortened by a random
part of up to half, so a callback that refuses deliveries for three minutes gets them all afterwards. On a server that
sets `backoffMs`, the wait starts there and doubles with each attempt, up to `maxBackoffMs` (60 seconds). A wait never
goes past the end of the window: the last attempt is made then. A delivery that used its attempts or its window is
abandoned, and logged:
`Delivery dlv_… of event "order.created" to subscription sub_… is abandoned after 5 attempt(s): http_5xx`.
A delivery whose owner's WAG entry cannot be checked (the registry cannot be read) waits, looking again every 30
seconds, without using an attempt; it is kept past its window, and the time it waited does not count against it. A
delivery whose subscription is gone is dropped, also when one with the same id was created again after it was queued.

Each attempt has `timeoutMs` (10 seconds), follows no redirect, and connects only to a public address over `https`. With
all that your own code does in it (the hooks of `events:deliver` and `events:ended`, and `onUnsubscribe()`), it has 30
seconds more. After that it counts as a failed one, on an edge runtime as not made. An attempt whose hook of
`events:deliver` needs longer is not waited for any longer, and the event is sent again, with the same `webhook-id`,
also when the callback already took it. When `onUnsubscribe()` or a hook of `events:ended` needs longer, the
subscription is gone already, and the event is not sent again. A browser build without `AsyncContext` has no such limit.
At most `concurrency` (16, on a Cloudflare Worker 6) deliveries are in flight in one process, and at most
`concurrencyPerSubscriber` (a quarter of `concurrency`, at least 1) of them go to the subscriptions of one owner, so the
deliveries of a subscriber whose callbacks are slow wait for each other, not the deliveries of the others. Deliveries to
failing subscriptions count apart, not among those of their owner: beside its `concurrencyPerSubscriber`, an owner can
have some of these in flight.

A subscription counts as failing once it has more failed attempts in a row than one subscriber has slots: from the
fifth one on by default, so one lost request is not enough. All failing subscriptions of a process share the slots of one
subscriber, at most a quarter of `concurrency`, in turns, also while nobody else needs the rest. However many of
them there are, the others keep three quarters of the slots. The share is rounded down, but at least one slot: with a
`concurrency` of 2 the others keep half, and with a `concurrency` of 1 a callback that hangs holds up everyone. An
acknowledged delivery ends it at once, and so does a refresh in the process that answers it. Another process learns of
the refresh with its next attempt, which comes in its turn. A process that has just started counts a subscription as
failing after the first attempt that fails there. A serverless runtime, where `publish()` waits for its deliveries, has
no such share.

### Priority

Deliveries to one owner that find no free slot wait, and start in the order they came. An event a person has to answer
then waits behind a burst of routine ones. `priority: 'high'` on the event puts its deliveries first, and the `priority`
of one `publish()` wins over the event's:

```typescript
export const approvalNeeded = event({
  name: 'approval.needed',
  payloadSchema: { requestId: z.string() },
  priority: 'high',
});

// or, for one occurrence
await this.events.publish('job.progress', { jobId, state: 'failed' }, { priority: 'high' });
```

- When a slot is free, a waiting high-priority delivery starts before the waiting normal ones of the same owner. Within
  a priority, deliveries start in the order they came.
- After four high-priority deliveries in a row, a waiting normal one is started, so normal events are never held back
  for good. A failing subscription has no such rule: in its turn, a high-priority delivery always goes first.
- It orders the deliveries of one owner only: another owner's get their slots as if there were no priorities.
  `concurrency` and `concurrencyPerSubscriber` hold for high priority too.
- It is stored with the delivery, so it holds for retries, after a restart, and in another process that takes the
  delivery over. A process that finds pending deliveries looks at up to 200 due ones at a time, for about a second,
  and starts each owner's high-priority ones first; within a priority, these start in no particular order. A delivery
  stored by a version without priorities counts as normal.
- For an event with `check()`, what the server finds has the event's `priority`.
- The receiver is not told: the body and the headers are the same. `events/poll` and `events/stream` have no slots to
  wait for, and give events in the order they were published.

A priority does not interrupt a delivery in flight. Where slow normal deliveries can hold every slot of an owner, keep
some of them for high priority:

```typescript
events: { webhook: { delivery: { concurrencyPerSubscriber: 4, reservedForHighPriority: 1 } } },
```

Normal deliveries to one owner then hold at most 3 of its 4 slots, also while no high-priority one is there. The
reserved slot is one of the owner's, not one more, and is not kept free in the process: while `concurrency` deliveries
are in flight, a high-priority one waits as well. None is reserved in the share of the failing subscriptions: there a
high-priority delivery waits for the turn of its subscription. At least one slot must be left for normal deliveries, or
the server does not start:
`events.webhook.delivery.reservedForHighPriority must be less than the slots of one subscriber ...`. An owner has 4 slots
by default, and 2 on a Cloudflare Worker, where `concurrency` is 6: to reserve 2 or more there, set
`concurrencyPerSubscriber` or `concurrency` too.

### Suspension

A subscription is suspended when at least 20 attempts in a row failed and the first of them failed at least 15 minutes
ago: `deliveryStatus.active` is `false`, and its pending deliveries wait. The next `events/subscribe` for the same
subscription reactivates it, and they start within 30 seconds, in the order they were queued and in the slots of their
owner. A serverless or edge runtime has no timer: there they start with a later `publish()`. The time they waited does
not count against their retry window, so a client that comes back after a day gets events that are a day old: a receiver
reads `timestamp` before it acts on one. They are dropped when the subscription ends instead.

- An acknowledged delivery ends the row, and so does a refresh: the next failure starts a new one. A subscription that
  is refreshed more often than every 15 minutes is therefore suspended only while many of its deliveries wait.
- Nothing else ends the row, so earlier failures count too: five from yesterday that no delivery followed, and fifteen
  today, suspend it. Without them, it stays active after an outage of less than 15 minutes, but for the next case.
- While more than 250 deliveries of the subscription wait for a slot in one process, five failures in a row are enough,
  once attempts have failed for a minute while deliveries waited: a callback that hangs would fill the store. At one
  event a second that is after about 4 minutes with one process, and later with several, as each counts what waits in it.
- On a serverless runtime, where `publish()` waits for each attempt, 20 failures in a row are enough.
- With many callbacks failing at once the 20 attempts take longer, as they share a quarter of the slots (see
  [Retries](#retries)). Their deliveries stay stored meanwhile: `/readyz` shows them as `pendingDeliveries`.

A subscription without expiry that stayed suspended for longer than `subscriptions.suspendedTtlMs` (7 days) is ended
the next time its event is published: `onUnsubscribe(..., 'terminated')` runs, and a SEP-3415 subscription's callback
gets a `terminated` envelope.

### The `terminated` envelope

A body with a top-level `type` is not an event. When the server ends a SEP-3415 subscription, it sends, signed like a
delivery and with `webhook-id: msg_terminated_…`:

```json
{ "type": "terminated", "error": { "code": -32024, "message": "Forbidden", "data": { "reason": "Access revoked" } } }
```

Subscriptions of the design-sketch dialect get no envelope.

The envelope is for the subscription that ended. Whether the same owner subscribed again under the same id is checked
just before it is sent: if so, the envelope is dropped, and the new subscription does not get it. When the
subscriptions cannot be read for that check, the envelope is sent.

### Events with `check()` over webhook

A webhook subscription to an event with `check()` needs nobody to call `publish()`: the server reads the upstream
for it. For each such event, one process runs a loop that calls `check(args, cursor, limits, subscription)` for every
webhook subscription of the event, every `events.poll.nextPollMs` (30 seconds) or the `nextPollMs` the event's `check()`
returned, at once while it answers `hasMore`, and queues each item as a delivery.

- **The cursor of the request.** `events/subscribe` with `cursor: null`, or none, starts from now: `check(args,
null)` gives the position. With a cursor, the first `check()` replays from it before the answer is sent, bounded by
  `maxAgeMs` when the request has one. The answer has `truncated: true` when `check()` reported a gap or `maxAgeMs`
  left items out.
- **The watermark.** The `cursor` of a subscribe or refresh answer, and the `cursor` in each delivered body, is a
  position that is safe to persist: every item at or before it was acknowledged, dropped or abandoned. It is never
  ahead of a delivery the callback has not acknowledged, so it can be behind the item that carries it.
- **A refresh** keeps the server's own position and answers the watermark; the `cursor` of a refresh request is not
  used while the server still has the subscription. When the loop reads the subscription while a refresh verifies its
  callback, the refresh keeps the position the loop reached, so nothing is delivered twice.
- **A gap between refreshes** (`check()` answers `truncated`) is told with a signed `{ "type": "gap", "cursor":
"<watermark>" }` envelope, `webhook-id: msg_gap_…`, to a SEP-3415 subscription. A design-sketch subscription
  (ChatGPT) gets no envelope: its next refresh answers `truncated: true`, once.
- **A slow callback** holds the loop back: with 50 batches of unfinished deliveries, `check()` is not called for
  that subscription until some finish.
- **A failure** (the outbox or the store does not answer) is logged with the subscription's id, and the turn goes on
  with the next subscription; the failed one is read again next turn. What was queued before the failure is kept:
  the next turn calls `check()` from the same cursor and skips the items already queued, so it expects `check()` to
  return the same items in the same order from one cursor, as a replayable upstream does.
- **The owner is checked again** before `check()` is called for a subscription whose last check is older than
  `subscriptions.reauthorizeEveryMs`, as a publish does (see [Over a subscription's life](#over-a-subscriptions-life)).
  A refusal ends the subscription, and the loop reads nothing more for it. A check that could not be made skips the
  subscription for that turn, its cursor where it was, and the next turn checks it again.
- `match()`, `transform()` and `audience` do not apply, as for a poll: `check()` gets the arguments and the
  [subscription](#whose-events-check-reads).

One process runs the loop of an event at a time. It holds a lease in the events store for 30 seconds and renews it;
when it stops it releases the lease, and when it dies another process takes the loop over once the lease ran out. A
process that lost the lease during a turn reads no further subscription, and stores where a subscription stands only
after it renewed the lease, and only while no other process stored a newer position since the turn read it.
The position and the watermark are kept on the stored subscription:

- **`events.store.sqlite` or `events.store.redis`**: a restart, or another process, continues from the stored
  position. An item that was acknowledged is not delivered again; an item queued just before a crash can be.
- **Memory** (the default): a restart forgets the subscription. The client's next `events/subscribe` creates it
  again and replays from the cursor it sends.

The loop needs a long-lived process. On a Cloudflare Worker it needs a
[`clock`](../../frontmcp-deployment/references/deploy-to-cloudflare.md) and an `events.store` of type `'cloudflare-d1'`
or `'cloudflare-durable-object'`. Elsewhere in a serverless deployment, on an edge runtime and in a browser, an event
with `check()` is not offered by webhook (`events/subscribe` answers `Unsupported`), and the server logs at startup:
`1 event(s) with check() are not offered by webhook here: delivering them needs a long-lived process, or on a Cloudflare
Worker deployments[].clock and an events.store that its isolates share. They are offered by poll.`

With a `clock`, each call of it reads for the subscriptions whose next read is due, and delivers what it finds in the
same call. So an event arrives up to a minute after it happened, and `nextPollMs` below a minute counts as a minute.
One isolate reads an event at a time. It starts reads for 15 seconds, and the subscriptions that are left come first in
the next call. A `check()` has 30 seconds to answer: a slower one may be given up. It then delivers nothing, the server
logs it, and a later call asks it again from the same cursor.

`scope.events.replays` is the server's `EventReplays`; a stored subscription has its state in `replay`
(`{ cursor, watermark, pending }`).

### Pending deliveries

A pending delivery is a record in the same store as the subscriptions, removed when it is done, dropped or abandoned.

- **Memory** (the default): pending deliveries end with the process. A stop gives the attempts to
  [failing](#retries) subscriptions 1 second, and does not attempt what waits for them.
- **`events.store.sqlite` or `events.store.redis`**: they survive a restart. The process that queued a delivery holds
  it; when that process stops it releases what it holds, and when it dies another process takes the delivery over
  once its lease ran out (the attempt's time, plus `timeoutMs`, plus 30 seconds). Every process looks for such
  deliveries when it starts and every 30 seconds. A stop waits for the attempts in flight, but ends those to
  [failing](#retries) subscriptions: a receiver may get such a delivery again, with the same `webhook-id`. A delivery of
  a suspended subscription is held by none: it waits for the refresh in the store.
- **Serverless and edge runtimes** start no timers: the first attempt is made before `publish()` returns, and retries
  run during a later `publish()`, after its own deliveries. It looks for them at most every 30 seconds, and makes up to
  `concurrency` of them: a quarter at a time, the owners in turns, and it starts no more after a second. When some are
  left, the next `publish()` goes on with them at once, first those of the owner whose last turn was longest ago. One
  look reads at most 200 pending deliveries, in a random order. A look that fails is logged, and fails no `publish()`.
  On a serverless Node runtime the `publish()` ends after the look; on an edge runtime it does not wait for it. A
  `publish()` inside an attempt (in `authorize()`, `onUnsubscribe()`, or a hook of `events:deliver` or `events:ended`)
  returns once its deliveries are stored, and they are made when that attempt is over. On Cloudflare Workers, `clock`
  makes the retries that are due and ends expired subscriptions every minute, also when nobody publishes (see
  [`deploy-to-cloudflare`](../../frontmcp-deployment/references/deploy-to-cloudflare.md)).

`scope.events.outbox` is the server's `EventOutbox` (`depth()`, `sweep()`).

### Deliveries of a Worker

A Cloudflare Worker runs only while it answers a request. With a `clock` (see
[`deploy-to-cloudflare`](../../frontmcp-deployment/references/deploy-to-cloudflare.md)), a Cron Trigger also calls it
every minute, and each call makes up to 300 retries that are due. Without one, nothing retries a delivery between two
requests:

- The first attempt is made in the request that publishes, before any retry.
- A failed one is made again by a later `publish()` of any event, on any isolate, once its wait is over
  (see [Retries](#retries)). Each isolate looks at most every 30 seconds, and the first `publish()` of a new isolate
  always looks. The `publish()` does not wait for these retries: they go on after the answer, for as long as the
  platform's `waitUntil` allows. How many one look makes is in [Pending deliveries](#pending-deliveries).
- Without a clock and a later `publish()`, the delivery stays in the store and is not sent. Whichever finds it after
  `retryWindowMs` makes one last attempt, however old it is, so a receiver reads `timestamp`.
- An attempt the platform ended is made again by a `publish()`, or the clock, at least `timeoutMs` and 30 seconds after
  it began. It counts as not made: after a first attempt, the next one is a first attempt again, and its owner is
  checked as for one (see [Over a subscription's life](#over-a-subscriptions-life)).
- Each request has delivery slots of its own: `concurrency` and `concurrencyPerSubscriber` hold for one request, not
  for the isolate. The retries it makes take a quarter of them at most, and those of the clock half of them. A
  `publish()` outside a request has slots of its own too.
- `concurrency` is 6 unless you set it, as the platform lets six connections of one request wait for their answer at a
  time ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)). A further delivery waits for a
  slot, and its `timeoutMs` starts when it gets one. With a higher value it waits in the platform's queue, where its
  `timeoutMs` already runs, so callbacks that hang can make deliveries to others fail.
- An event with `check()` is offered by webhook only with a `clock` and a shared `events.store` (see
  [Events with `check()` over webhook](#events-with-check-over-webhook)), and `events/poll` reads what its own isolate
  published.
  `events/stream` carries the events of every isolate with `notifications`.

A receiver that must not miss an event therefore reads the current state with a tool from time to time. A server that
publishes rarely needs the clock.

How many subscriptions one `publish()` can reach is bounded by what one request may do. A publish makes about 2 queries,
and for each subscription 9 queries and one `fetch()` to its callback; the look for retries adds up to about 100 queries
and `concurrency` fetches. Cloudflare names its limits on the pages
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and
[D1 limits](https://developers.cloudflare.com/d1/platform/limits/). In December 2026 they leave room for:

- **Free plan** (50 fetches and 1,000 D1 queries per request): about 40 subscriptions of one event.
- **Paid plan** (10,000 subrequests and 10,000 D1 queries, unless you raise them): about 900.

What the tool itself and other publishes of the same request use comes off that. Above a limit the platform refuses each
further call of that request:

- A callback that is not fetched counts as a failed attempt, and a later `publish()` makes it again.
- A delivery that could not be stored fails the `publish()`, after the others were stored.
- One that was stored but not attempted, or sent without its record being removed, stays pending. A later `publish()`
  makes it again, so a receiver may get it twice, with the same `webhook-id`.

The Durable Object store makes as many calls to its object.

### Hooks, metrics and health

- One attempt runs the hookable `events:deliver` flow (`EventDeliverHook`): `loadSubscription`, `buildHeaders`,
  `send`, `classify`, `buildResult`. It runs in a request with no caller, in the trace of the publish: read the owner
  from `ctx.state.subscription`.
- With `@frontmcp/observability`, publishing and each attempt are traced as `events/publish` and `events/deliver`
  spans.
- With metrics on (`metrics.enabled`), `/metrics` has these counters, labelled `event`:
  `frontmcp_events_published_total`, `frontmcp_events_matched_total`, `frontmcp_events_delivered_total`,
  `frontmcp_events_retried_total`, `frontmcp_events_abandoned_total`, `frontmcp_events_dropped_total`,
  `frontmcp_events_suspended_total`, `frontmcp_events_terminated_total`, `frontmcp_events_channel_notified_total`.
- `/readyz` has an `events-outbox` check. Its details show `pendingDeliveries`, and it is unhealthy when the store
  does not answer.

### What to put in a payload

- The least a receiver needs: ids and a few fields to decide what to do. The receiver reads the rest with a tool,
  under its own authorization.
- No secrets and no personal data the subscriber may not see: `transform()` can remove fields per subscriber.
- A receiver gives the payload to a model: text in it that came from users is untrusted input there.

## Polling

A client that cannot receive webhooks reads an event with `events/poll`. There is no subscribe step: each request names
the event, its arguments and the cursor the last answer returned.

```json
{
  "method": "events/poll",
  "params": { "name": "order.created", "arguments": { "status": "paid" }, "cursor": null, "maxEvents": 50 }
}
```

```json
{
  "events": [
    {
      "eventId": "evt_Zk3…",
      "name": "order.created",
      "timestamp": "2026-10-02T12:00:00.000Z",
      "data": { "orderId": "o-1", "status": "paid", "total": 42 }
    }
  ],
  "cursor": "5f0c…a1.42",
  "truncated": false,
  "hasMore": false,
  "nextPollMs": 30000
}
```

- A `cursor` of `null`, or none, means "from now": the answer has no events and the current position.
- `maxEvents` caps the events of one answer, within `events.poll.maxEvents` (100). When more are waiting, the answer
  has `hasMore: true` and a cursor to poll again from at once.
- `nextPollMs` is `events.poll.nextPollMs` (30 seconds), or what the event's `check()` returned.
- `maxAgeMs` with a cursor skips what is older, and sets `truncated: true` when it skipped something. It is ignored
  with a `null` cursor.
- `truncated: true` means events were skipped. It is never an error: the answer carries a cursor to continue from.
- Under protocol 2026-07-28 the client sends the event name in the `Mcp-Name` header, and the result has
  `resultType: "complete"`.

The server performs the poll mode on every runtime and in every auth mode, unless `events.poll.enabled` is `false`.

### Who may poll

The checks of `events/subscribe` apply to every poll, with the same errors and codes: the event exists and is offered
by poll (`NotFound`, `Unsupported`), the event's `authorities` allow the caller with the arguments as input
(`Forbidden`), the arguments match `inputSchema` (`-32602`), and `authorize()` does not throw (`Forbidden`). A caller
who loses access is refused at its next poll.

An anonymous caller may poll on a server in public auth mode. Its `subscriber` has an empty `sub` and no roles, so an
event with `authorities`, or an occurrence published with an `audience`, is not for it. On a server whose auth signs
callers in, an anonymous caller is answered `Forbidden`.

### Events that are published

An event without `check()` is read from a buffer of what `publish()` published: the last `events.buffer.maxEvents`
(10000) occurrences of each event, for `events.buffer.maxAgeMs` (10 minutes). Each poll applies, for its own caller
and arguments, what a webhook delivery applies: the `audience` of the publish (against the caller), a targeted
`subscriptionId`, `match()` and `transform()`.

The buffer is in the memory of one process. Its cursor is `<bootId>.<sequence>`:

- After a restart, or on another process, a cursor cannot be placed: the answer has no events, a fresh cursor and
  `truncated: true`.
- A cursor older than what the buffer still holds is answered with what is left and `truncated: true`.

An event published more often than `maxEvents` drops the oldest occurrence of whoever has the most in its buffer: the
publisher's tenant, or the publisher without one, counted once for all the audiences it publishes for, and of its
occurrences those for the `audience` tenant with the most. So one that publishes a lot drops its own
occurrences first, and `truncated` tells only the readers they could have been for.

Behind a load balancer, each process has its own buffer. Use a `check()` event, or the webhook mode, when that matters.

### Events with `check()`

An event whose upstream can replay declares `check()`. The cursor is then the upstream's own, so a poll survives a
restart and works on any process:

```typescript
export const ticketUpdated = event({
  name: 'ticket.updated',
  inputSchema: { queue: z.string().optional() },
  payloadSchema: { ticketId: z.string(), queue: z.string() },
  async check(args, cursor, limits) {
    if (cursor === null) return { events: [], cursor: await tickets.currentPosition() };
    const page = await tickets.changesSince(cursor, { queue: args.queue, limit: limits?.maxEvents });
    return {
      events: page.changes.map((change) => ({
        eventId: change.id,
        data: { ticketId: change.ticketId, queue: change.queue },
        cursor: change.position,
      })),
      cursor: page.position,
      hasMore: page.hasMore,
    };
  },
});
```

- `check(args, null)` returns no events and the current position.
- Each item is `{ data, eventId?, timestamp?, cursor? }`. `data` must match `payloadSchema`; an item without an id or a
  time gets `evt_…` and the time of the poll. Set `eventId` to the upstream's id of the event, a different one for each
  event: a client that reads the event again after a cut stream knows it by that id, while `evt_…` is a new one each time;
  the webhook loop can queue an item a second time, and then sends it with the same
  [`webhook-id`](#the-delivery-request), so a receiver that deduplicates takes it once.
- The `cursor` of an item is the position after it, for an upstream that has one. A [stream](#streaming) that ends in the
  middle of what one `check()` returned goes on after the last item the client got; without it, those items come again.
- `limits` is `{ maxEvents, maxAgeMs? }` from the request. `check()` must return at most `limits.maxEvents` items,
  with a cursor after the last one it returned and `hasMore: true` when more are waiting: the server fails a poll
  whose `check()` returned more, with `InvalidEventPublishError` (`check() returned <n> events, more than
limits.maxEvents (<max>)`), rather than drop events past the cursor. It also leaves out items whose `timestamp` is
  older than `maxAgeMs`. A stream has `maxAgeMs` for the replay from its cursor only, not for the reads after it.
- `check()` may be asked again from the same cursor, on a stream also before its answer was sent, so it must answer the
  same events for the same cursor. One that empties a queue as it reads loses what it gave, and no gap is told.
- A stream keeps one answer whole until its client took it. `limits.maxEvents` bounds the number of events and not their
  bytes: where events are large, answer fewer, with `hasMore: true`, and keep one answer well below
  `transport.sse.maxUnsentBytesTotal`.
- The answer may set `truncated`, `hasMore` and `nextPollMs`; they go to the client as they are.
- `match()`, `transform()` and `audience` do not apply: `check()` gets the arguments and the subscription, and filters
  itself.

### Whose events `check()` reads

What `check()` returns goes to one subscription. When the upstream holds the events of several users, filter by the
fourth parameter, `subscription`: `{ id, name, mode, subscriber }`, as `onSubscribe()` gets it.

```typescript
export const mailReceived = event({
  name: 'mail.received',
  inputSchema: { folder: z.string() },
  payloadSchema: { mailId: z.string() },
  async check(args, cursor, limits, subscription) {
    if (!subscription) throw new Error('mail.received is read for a subscription');
    const mailbox = mailboxes.of(subscription.subscriber.sub);
    if (cursor === null) return { events: [], cursor: await mailbox.currentPosition() };
    const page = await mailbox.receivedSince(cursor, { folder: args.folder, limit: limits?.maxEvents });
    return {
      events: page.mails.map(({ mailId }) => ({ data: { mailId } })),
      cursor: page.position,
      hasMore: page.hasMore,
    };
  },
});
```

- The server passes it in every mode: webhook, poll and push. It is optional in the type because code that calls
  `check()` itself, such as a unit test, may leave it out. A `check()` with fewer parameters needs no change.
- `subscriber` is the owner the server verified; for a webhook subscription, as of its last `events/subscribe`. On a
  server with several tenants (`auth.tenant`), filter by `subscriber.tenantId` too. On one that takes users of several issuers, tell them apart by
  `subscriber.principalIssuer`, which is unset for the server's own users.
- The `cursor` and the arguments come from the client: decide who may read what by `subscription`, never by them.
- `id` stays the same over a refresh and a restart. For poll and push it stands for the caller, the mode, the event and
  the arguments, so two streams of one caller with equal arguments share it, and a poll has another one; two webhook
  subscriptions with different callbacks have their own. Use it to send a test occurrence to one webhook subscription.
- Anonymous callers of a public server share one subscription for the same arguments, and its `subscriber.sub` is `''`.
- It is a copy: a change to it stays in that call. It holds no callback URL, signing secret or token.

### The poll subscription

Poll has no goodbye, so for an event with `onSubscribe` or `onUnsubscribe` the server keeps a lease per caller, event
and arguments (anonymous callers share one):

- `onSubscribe(args, subscription)` runs at the first poll, with `subscription.mode` `'poll'`. When it throws, the
  poll fails and no lease starts.
- Each poll renews the lease. It lasts five poll intervals, and at least five minutes.
- `onUnsubscribe(args, subscription, 'expired')` runs when no poll renewed it in time, in a request of the caller whose
  poll started the lease. A poll that comes later starts it again, with `onSubscribe` after `onUnsubscribe`.
- A caller may hold `subscriptions.maxPerPrincipal` leases; one more is answered `ResourceExhausted` with
  `data.limit: 'pollLeases'` (`'subscriptions'` up to 1.12.0) and a message that says to stop polling one: a lease
  ends when its subscription is not polled for its lease time, and `events/unsubscribe` frees nothing here. Each
  anonymous session of a public server counts as one caller (since 1.14; up to 1.13 all anonymous callers together
  did), and anonymous callers without a session count as one together. Anonymous sessions still share one lease per
  event and arguments, and it counts against the session whose poll started it, however many other sessions renew it:
  that session may be refused another poll until the shared lease ends, which it does once no session polls it for
  its lease time, so stopping its own polls does not free it while others go on.
- Two first polls at the same time start one lease: `onSubscribe` runs once, and the second poll waits for it.

Leases are in memory and never stored: after a restart, the next poll runs `onSubscribe` again. With several
processes, each holds the leases of the polls it served. `scope.events.listSubscriptions()` lists this process's
leases, each with when it lapses, and `pollLeaseMs(nextPollMs)` is the lease length.
`publish(event, data, { subscriptionId: subscription.id })` reaches that poll subscription alone.

### Hooks

`events/poll` runs the hookable `events:poll` flow (`EventPollHook`), with the stages `parseInput`, `resolveDialect`,
`findEvent`, `resolveReader`, `checkEntryAuthorities`, `validateArguments`, `authorize`, `renewLease`, `readEvents`,
`buildResult` and `finalize`. `finalize` runs after a success or a failure: attach a hook that must see every poll to
it with `Finally`. With `@frontmcp/observability`, each poll is traced as an `events/poll` span, ended in `finalize`.

## Streaming

A client that holds a connection gets events as they happen with `events/stream`, the push mode. One request is one
subscription: it stays open, and the server sends notifications on it until the client cancels or disconnects.

```json
{ "jsonrpc": "2.0", "id": 1, "method": "events/stream", "params": { "name": "order.created", "cursor": null } }
```

The notifications of a stream, in order:

| Notification                      | When                                                | `params`                                   |
| --------------------------------- | --------------------------------------------------- | ------------------------------------------ |
| `notifications/events/active`     | First, and again when a gap is found                | `{ cursor, truncated, heartbeatMs }`       |
| `notifications/events/event`      | For each occurrence the reader may receive          | The occurrence, with the `cursor` after it |
| `notifications/events/heartbeat`  | Every `heartbeatMs` that `active` granted           | `{ cursor }`                               |
| `notifications/events/error`      | A `check()` failed; the stream stays open           | `{ error }`                                |
| `notifications/events/terminated` | The server ends the subscription; the stream closes | `{ error }`                                |

Every notification has `params._meta["io.modelcontextprotocol/subscriptionId"]`, the `id` of the `events/stream`
request. When the server closes the stream, the request is answered with an empty result that has the same `_meta`.

- **Streamable HTTP, protocol 2026-07-28**: the response of the POST is an SSE stream. The client sends the event
  name in the `Mcp-Name` header, and ends the stream by closing the connection. The final frame is
  `{ "id": 1, "result": { "resultType": "complete", "_meta": { ... } } }`.
- **A session opened with `initialize`, and stdio**: the notifications are sent on the session. The client ends the
  stream with `notifications/cancelled` for the request's `id`.
- A refusal is a JSON-RPC error answer, and no stream opens. The checks and the rule for anonymous callers are those
  of [`events/poll`](#who-may-poll), with `Unsupported` for an event that is not offered by push.
- A client may ask for a heartbeat interval with `heartbeatMs` in the request. The one it gets is in `active`: its own, but
  at least 5 seconds and never longer than `events.push.heartbeatMs` (25 seconds), which is also the one of a client that
  asks for none. A stream that is silent for three of them is dead.
- A `cursor` replays what the buffer of published events still holds after it (see
  [Events that are published](#events-that-are-published)); `null`, or none, starts from now. The last `cursor` of a
  stream, of whatever notification, is the one to open the next stream, or to poll, from: it is never ahead of an event
  that was not sent. `active` has the one before the events that follow it, and an `event` whose item of `check()` names
  none has the one before it, until the last of them.
- An event with `check()` is read by calling it when the stream opens and then at its `nextPollMs`
  (`events.poll.nextPollMs` when it names none), at once while it answers `hasMore`.
  While 500 notifications, or half of `transport.sse.maxUnsentBytes` (2 MiB by default), wait for a client that does not
  read, `check()` is not called: your upstream keeps the rest. A client that reads gets every answer whole, also one
  larger than `maxUnsentBytes`; an answer that has no room behind those that wait is asked for again once it has. For a
  client that does not read, the stream keeps up to `maxUnsentBytes`, or one answer where that is larger, and asks for
  no other; what is published meanwhile has `maxUnsentBytes` of its own.
- A reader the event's `authorities` or `authorize()` no longer allow is ended with `terminated` and
  `{ "code": -32024, "message": "Forbidden", "data": { "reason": "Access revoked" } }`. Access is checked again
  every `subscriptions.reauthorizeEveryMs` (see [Over a subscription's life](#over-a-subscriptions-life)).
- A stream ends when the token its reader opened it with expires (the auth info's `expiresAt`, or the user's `exp`
  claim), without `terminated`: open the next one with a new token and the latest cursor, and nothing is missed that
  the buffer still holds (BC2-280). FrontMCP's own [client](#subscribing-from-a-client) does so by itself, with the
  token it sends then. A `connect()` client keeps the one `authToken` or `session.user` it was given: once that has
  expired, `events/stream` is refused with `Forbidden`, its push subscription ends with an
  `EventSubscriptionTerminatedError`, and you connect again with a new one.
- A client that reads too slowly gets a gap, not memory growth: past 1000 waiting notifications, `maxUnsentBytes` of
  published events, or `maxUnsentBytesTotal` for all streams, they are replaced by one `active` with `truncated: true`
  and the last cursor it was sent, from which a new stream replays what it missed.

`onSubscribe(args, subscription)` runs when the stream opens, with `subscription.mode` `'push'`; when it throws, the
request fails. `onUnsubscribe(args, subscription, 'closed')` runs when the stream ends, in a request of its reader
whatever ends it. A caller may hold
`subscriptions.maxPerPrincipal` streams open, counted before `onSubscribe` runs, and each anonymous session of a public
server counts as one caller (since 1.14; anonymous callers without a session count as one together); one more is answered `ResourceExhausted` with `data.limit: 'streams'` (`'subscriptions'`
up to 1.12.0): close a stream, then retry. Occurrences reach a stream in the order they
were published, an occurrence replayed from the cursor is not sent again live, and an event published by name keeps
the cursor of its `check()`.

The server performs the push mode unless `events.push.enabled` is `false`, except in a serverless deployment, where
no process lives long enough to hold a stream. A Cloudflare Worker can hold one, and performs it with `notifications`
(see [`deploy-to-cloudflare`](../../frontmcp-deployment/references/deploy-to-cloudflare.md)).

### Several processes

On a Cloudflare Worker, `notifications` carries what one isolate publishes to the streams of every isolate, without
`events.store.redis`. There, events reach a stream in the order in which the hub gets them, a cursor always answers
`truncated: true`, and callers that nobody signed in are counted by their address. Elsewhere the following holds.

A stream is held by one process. An event published on another process reaches it when the events store can relay:
with `events.store.redis` and an auth mode that signs callers in, each process relays what it publishes to the
others, which also keep it in their buffer for `events/poll`. Without it, a stream carries what its own process
publishes, and the server logs at startup:
`Event streams carry what this process publishes. With several processes, set events.store.redis so an event
published on one reaches the streams the others hold.`
With `events.store.redis` set and webhook delivery off (public auth mode, or `events.webhook.enabled: false`), the
store relays nothing either, and the line names which of the two it is and what to change.

### Hooks

Opening a stream runs the hookable `events:stream` flow (`EventStreamHook`), with the stages `parseInput`,
`resolveDialect`, `findEvent`, `resolveReader`, `checkEntryAuthorities`, `validateArguments`, `authorize`,
`openStream`, `buildResult` and `finalize`. `scope.events.streams` is the server's `EventStreams` (`size`, `isRelayed`). With
`@frontmcp/observability`, opening a stream is traced as an `events/stream` span.

## Subscribing From a Client

`connect()` gives a `DirectClient` whose `events` property is an `EventsClient`; `McpTestClient` from
`@frontmcp/testing` has the same `events` property. Code with another transport builds one over it:
`new EventsClient(transport, options)`, where `transport` sends a request (`request(method, params)`) and, when it
can hold a stream, opens `events/stream` (`openStream(params, onNotification, signal)`).

```typescript
const client = await connect(Server, { authToken });

const definitions = await client.events.list(); // every page of events/list
const subscription = await client.events.subscribe('order.created', { status: 'paid' });
for await (const occurrence of subscription) {
  console.log(occurrence.eventId, occurrence.data);
}
await subscription.cancel();
```

For a server at an address, over Streamable HTTP with protocol 2026-07-28, build it on a `McpStatelessClient`:

```typescript
import { EventsClient, httpEventsTransport, McpStatelessClient } from '@frontmcp/sdk';

const mcp = new McpStatelessClient({
  url: 'https://crm.example.com/mcp',
  headers: { Authorization: `Bearer ${token}` },
});
const events = new EventsClient(httpEventsTransport(mcp), { onListChanged: (types) => showTypes(types) });
const subscription = await events.subscribe('deal.won', { region: 'eu' });
// ...
await events.close();
```

It uses the address, the headers and the size limit of that client; `requestTimeoutMs` bounds each request but not an open
stream. Arguments the server marked with `x-mcp-header` travel as headers, and a stream or request refused with `-32020`
is sent once more with the event types listed again. A server that knows only `initialize` sessions is not reached this way.

The client sends no `events/*` request to a server that does not announce MCP Events in its capabilities:
`list()` and `subscribe()` reject with `EventsNotSupportedError` (`EVENTS_NOT_SUPPORTED`). An own transport tells with
`serverSettings()`; without that method the client cannot know, and asks. `list()` leaves out an event whose `x-mcp-header`
marks break the rules, with a warning, and `subscribe()` to it rejects with `EVENT_DEFINITION_INVALID`. With
`onListChanged`, a client over HTTP listens for changes of the event types where the server announces `listChanged`, reads
the list again and hands it over when it is another one; FrontMCP servers do not announce it. After `events.close()` the
client is done: `subscribe()` rejects with `EVENTS_CLIENT_CLOSED`.

A server does not pass on the events of its remote apps (`App.remote()`): a client that wants them subscribes at the
remote server itself.

`subscribe(name, args, options?)` resolves once the server accepted the subscription and rejects with its refusal
(`EventRequestError`, with `rpcCode`, `method` and `data`). The subscription is an async iterable of occurrences,
deduplicated by `eventId`. `cancel()`, or leaving the `for await` loop, ends it; `client.events.close()` ends every
subscription of the client, and so do `DirectClient.close()` and `McpTestClient.disconnect()`. When the server ends it
(`terminated`, a webhook `terminated` envelope, or a refusal of a poll, a reconnection or a refresh), the iteration
throws an `EventSubscriptionTerminatedError` that carries the server's `error`.

A refusal ends a subscription when it is `-32602`, `NotFound`, `Forbidden` or `Unsupported` (in either dialect).
`ResourceExhausted`, `CallbackEndpointError` and any other failure are retried: after `pollFloorMs`, doubled after
each failure in a row, plus a random part of up to as much again, at most 60 seconds (`MAX_RETRY_DELAY_MS`). A subscribe that is refused at once rejects, whatever
the code. A webhook subscribe that fails with `EVENT_SUBSCRIBE_CONFLICT` is sent again once, at once.

The delivery mode is the first of these that the event lists and the client can use:

1. **webhook**, when the client was given a `webhook` option;
2. **push**, when the transport can hold a stream: the in-process connection of `connect()`, and Streamable HTTP;
3. **poll**.

`options.delivery` forces a mode; one the event does not offer, or the client cannot use, rejects with
`NoCompatibleDeliveryModeError`. For an event `events/list` does not show, the client cannot know its modes: it uses
the first mode it can (webhook, then push, then poll), and when the server refuses it (`Unsupported`), `subscribe()`
rejects; the client does not try the next mode. Pass `options.delivery` for such an event.

A webhook subscription is one subscription on the server per caller, callback URL, event and arguments. A client that
already holds one refuses a second `subscribe()` to the same event and arguments with
`DuplicateEventSubscriptionError` (`DUPLICATE_EVENT_SUBSCRIPTION`), also when both calls are made at once: iterate the
existing subscription, or cancel it first. When the server answers a new subscription with the id of one the client
holds (a server that compares arguments after it normalized them), the new one is refused the same way, and the one
held sends its own secret again at once. `cancel()` waits for an `events/subscribe` still in flight before it sends
`events/unsubscribe`, so the server cannot revive a cancelled subscription.

| Mode    | What the client does                                                                                                                                                                                                                                                                                                                                    |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| poll    | Polls again at once while `hasMore` is `true`, else after `nextPollMs`, never sooner than `pollFloorMs` (1000). A failed poll is retried as above                                                                                                                                                                                                       |
| push    | Opens one `events/stream`. A stream that ends, or sends nothing for three of the heartbeat intervals the server granted (60 seconds when it grants none; `heartbeatTimeoutMs` sets another time), is opened again from the latest cursor, and retried as above. `heartbeatMs` asks for an interval                                                      |
| webhook | Generates a `whsec_` secret, registers it with the receiver, calls `events/subscribe`, and calls it again once 80% of the time to `refreshBefore` has passed (hourly for `null`, or for a `refreshBefore` that is not a date; never later than the longest timer, about 24.8 days, and never sooner than 100 ms). `cancel()` sends `events/unsubscribe` |

Each subscription keeps the cursor of what your code is done with, in `subscription.cursor` and in the cursor store,
keyed by the event name and the arguments, and starts from the stored one next time. The default store is in memory;
pass `cursorStore: { get(key), set(key, cursor) }` to keep cursors across runs. An occurrence counts once the iteration
asks for the next one, so what your code has not read when the process stops, and the occurrence it was working on, come
again. So does the one you leave the loop on with `break`, and all occurrences of a poll result until the last one is
done, as they carry no cursor of their own: process each occurrence so that handling it twice is harmless, by its
`eventId`. In webhook mode the server goes on from its own position while the subscription lives, so an occurrence the
receiver has answered comes again only to a subscription made anew.
`options.cursor` overrides the stored cursor (`null` is "from now"), and `options.maxAgeMs` bounds the
replay of the first request. `options.onTruncated(cursor)` is told when the server skipped events (`truncated`, or a
`gap` envelope); `options.onError(error)` gets `notifications/events/error`. `options.maxEvents` caps each poll.

Options of the client: `connect(config, { events: { webhook, cursorStore, pollFloorMs, heartbeatMs, heartbeatTimeoutMs } })`, or
`McpTestClient.create(...).withEvents({ ... })`.

### Servers created with `create()`

A `create()` server declares its events with `eventDefinitions: [...]` (its `events` key holds the server's events
options, as in `@FrontMcp`), and `server.events` is its publisher: `await server.events.publish(orderPlaced, data)`.
It is for code outside the server's requests. Code that runs in one (a class tool, a hook, a method of an event)
publishes with `this.events` or an injected `EventPublisher`: in a browser build without `AsyncContext`, a request that
awaits `server.events.publish()` waits for its own turn, and the page's later requests wait behind it.
A `connect()` client of an in-page server subscribes by push in the browser build too; `@frontmcp/react` wraps this
in `useEventSubscription`, `usePublishEvent` and `useDomEventSource` (see `build-for-browser`).

### Receiving webhooks

`createEventWebhookReceiver(options?)` is a framework-neutral receiver. Give it each request with its exact body:

```typescript
import { connect, createEventWebhookReceiver } from '@frontmcp/sdk';

const receiver = createEventWebhookReceiver();
app.post('/hooks/mcp', express.text({ type: '*/*' }), async (req, res) => {
  const { status, body } = await receiver.handle({ headers: req.headers, rawBody: req.body });
  res.status(status).json(body ?? {});
});

const client = await connect(Server, {
  authToken,
  events: { webhook: { url: 'https://hooks.example.com/hooks/mcp', receiver, ttlMs: 3_600_000 } },
});
const subscription = await client.events.subscribe('order.created'); // mode 'webhook'
```

For each request it:

- selects the secrets by `X-MCP-Subscription-Id`: those registered for that subscription, and `options.secrets`,
  which sign any subscription;
- answers `401` when the signature is missing, does not verify, or its `webhook-timestamp` is more than 5 minutes off;
- answers a `verification` envelope with `200 { challenge }`. On a first subscribe the subscription id is not known
  yet, so it tries the registered secrets that have none, and binds the id to the one that verifies;
- answers `503`, which the server retries, for a subscription it holds no secret for;
- answers a `webhook-id` it already acknowledged for that subscription with `200` and does nothing (the last 10000
  are remembered);
- hands an occurrence to `onEvent(occurrence, { subscriptionId, webhookId })`, a `gap` envelope to
  `onGap(cursor, ...)` and a `terminated` envelope to `onTerminated(error, ...)`, of the subscription's listener or
  else of the receiver's options, and answers `200` once the callback settled, `500` when it threw, and `400` for a
  body that is none of these.

`receiver.register({ secret, subscriptionId?, listener? })` registers a secret and returns `bind(id)`,
`addSecret(secret)` and `release()`; an `EventsClient` does this for each webhook subscription. `receiver.verify(request)`
checks a signature without acting on it. In tests, `WebhookReceiver` from `@frontmcp/testing` is an HTTP server over
this receiver: pass `receiver.eventReceiver` as the `webhook.receiver` of a client.

## Capabilities

A server that serves events advertises them in two places, on every transport (`initialize` over HTTP, SSE and stdio,
and `server/discover` under 2026-07-28):

```json
{
  "capabilities": {
    "events": {},
    "extensions": { "io.modelcontextprotocol/events": {} }
  }
}
```

`extensions` is where SEP-3415 puts it. The top-level `events` key is where the design sketch before it put it, and
where ChatGPT looks.

A server with an event that has the `channel` option also advertises `experimental['claude/channel']` (see
[Telling a Claude Code Session](#telling-a-claude-code-session)).

## Server Options

```typescript
@FrontMcp({
  info: { name: 'shop', version: '1.0.0' },
  apps: [OrdersApp],
  events: { compat: 'auto' },
})
class ShopServer {}
```

A key `events` does not know, at any level, fails the start with its place and name
(`events.subscriptions: Unrecognized key: "maxPerPrincpal"`); up to 1.12.0 it was dropped and the default applied.
`events.store.redis` and `events.store.sqlite` take the server's Redis and SQLite options, which are not checked for
unknown keys.

| Field      | Type                               | Default  | Notes                                                                                                                       |
| ---------- | ---------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------- |
| `enabled?` | `boolean`                          | Not set  | Events are on once an app declares one. `false` turns them off; `true` starts the event registry without any declared event |
| `compat?`  | `'auto' \| 'sep-3415' \| 'sketch'` | `'auto'` | The dialect subscriptions and deliveries use: SEP-3415, or the design sketch ChatGPT implements. `'auto'` picks per caller  |
| `bridge?`  | `boolean`                          | `true`   | Also emits each published event on the server's event bus, for `trigger: 'event'` workflows and `app-event` channels        |

`events.store` (where subscriptions are kept; one of `redis`, `sqlite` and a Cloudflare `type`):

| Field                      | Type                                               | Default                                 | Notes                                                                                               |
| -------------------------- | -------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `redis?`                   | Redis options                                      | None                                    | A Redis server. Upstash is refused                                                                  |
| `sqlite?`                  | `{ path, ... }`                                    | None                                    | A SQLite file; `path` is required                                                                   |
| `type?`                    | `'cloudflare-d1'` or `'cloudflare-durable-object'` | None                                    | The Worker's own storage. `'redis'` and `'sqlite'` are taken beside their block                     |
| `cloudflareD1?`            | `{ binding?, table?, database? }`                  | `FRONTMCP_DB`, `frontmcp_kv`            | For `type: 'cloudflare-d1'`                                                                         |
| `cloudflareDurableObject?` | `{ binding?, name?, namespace? }`                  | `FRONTMCP_STORE`, `frontmcp-store`      | For `type: 'cloudflare-durable-object'`                                                             |
| `keyPrefix?`               | `string`                                           | `mcp:events:<hash of the server name>:` | The prefix of every key the store writes; an app with its own endpoint adds `app:<hash of its id>:` |

`events.subscriptions`:

| Field                   | Type      | Default               | Notes                                                                                                                                                                                                                    |
| ----------------------- | --------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `defaultTtlMs?`         | `number`  | `3600000` (1 hour)    | The lifetime of a subscription that asks for none                                                                                                                                                                        |
| `maxTtlMs?`             | `number`  | `86400000` (24 hours) | The longest lifetime granted                                                                                                                                                                                             |
| `minTtlMs?`             | `number`  | `60000` (1 minute)    | The shortest lifetime granted                                                                                                                                                                                            |
| `allowNoExpiry?`        | `boolean` | `false`               | Grants `ttlMs: null`. Needs an `events.store` that is not in memory                                                                                                                                                      |
| `maxPerPrincipal?`      | `number`  | `100`                 | One caller's limit of webhook subscriptions, of poll leases and of streams                                                                                                                                               |
| `maxBytesPerPrincipal?` | `number`  | `1_048_576` (1 MiB)   | The bytes the callback URLs, arguments and cursors of one caller's webhook subscriptions take together                                                                                                                   |
| `maxCursorLength?`      | `number`  | `4096`                | The longest cursor, in characters, a subscribe, a poll or a stream may name. Raise it when your `check()` answers longer ones. Arguments take at most 16 KiB as JSON and a callback URL 2048 characters, whatever is set |
| `reauthorizeEveryMs?`   | `number`  | `300000` (5 minutes)  | How often a publish checks an owner against `authorities` and `authorize()`                                                                                                                                              |
| `suspendedTtlMs?`       | `number`  | `604800000` (7 days)  | How long a suspended subscription without expiry is kept                                                                                                                                                                 |
| `setupLeaseMs?`         | `number`  | `60000` (1 minute)    | Longer than the slowest `onSubscribe`; past it, a subscribe sets it up anew                                                                                                                                              |

The three lifetimes must satisfy `minTtlMs <= defaultTtlMs <= maxTtlMs` after defaults: a server that lowers
`maxTtlMs` below one hour sets `defaultTtlMs` too.

`events.webhook`:

| Field                              | Type       | Default              | Notes                                                                                                                                       |
| ---------------------------------- | ---------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled?`                         | `boolean`  | `true`               | `false` turns webhook delivery off                                                                                                          |
| `allowedCallbacks?`                | `string[]` | `[]`                 | Callback URL prefixes accepted without a verification request                                                                               |
| `unsafeAllowLocalCallbacks?`       | `boolean`  | `false`              | Test-only: also accepts `http:` callbacks and loopback or private addresses                                                                 |
| `verification.cacheTtlMs?`         | `number`   | `3600000` (1 hour)   | How long a callback a caller proved stays verified for that caller                                                                          |
| `verification.timeoutMs?`          | `number`   | `10000`              | How long the callback has to answer the verification request                                                                                |
| `verification.maxAttemptsPerHost?` | `number`   | `10`                 | Verification attempts one callback host may get in a minute, whatever its port; each sends the well-known request and the challenge at most |
| `rotationGraceMs?`                 | `number`   | `300000` (5 minutes) | How long deliveries are also signed with a replaced secret                                                                                  |

`events.webhook.delivery`:

| Field                       | Type     | Default                                 | Notes                                                                                                          |
| --------------------------- | -------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `timeoutMs?`                | `number` | `10000`                                 | How long a callback has to answer one delivery, and the event's checks before a retry                          |
| `maxAttempts?`              | `number` | `5`                                     | How many times one delivery is attempted                                                                       |
| `retryWindowMs?`            | `number` | `900000` (15 minutes)                   | How long after its first attempt a delivery is still retried, not counting while its subscription is suspended |
| `backoffMs?`                | `number` | waits of 5 s, 20 s, 80 s and 5 minutes  | The wait before the second attempt, doubled with each further one; must not exceed `maxBackoffMs`              |
| `maxBackoffMs?`             | `number` | `60000` with `backoffMs`, else `300000` | The longest wait between two attempts                                                                          |
| `concurrency?`              | `number` | `16`, on a Cloudflare Worker `6`        | How many deliveries are in flight at once in one process                                                       |
| `concurrencyPerSubscriber?` | `number` | a quarter of `concurrency`, at least 1  | How many of them go to one owner at once, failing ones not counted                                             |
| `reservedForHighPriority?`  | `number` | `0`                                     | How many of those only high-priority deliveries take; not all                                                  |

`events.publishEndpoint` (see [Publishing over HTTP](#publishing-over-http)):

| Field          | Type                           | Default           | Notes                                                                                           |
| -------------- | ------------------------------ | ----------------- | ----------------------------------------------------------------------------------------------- |
| `enabled?`     | `boolean`                      | `false`           | Serves the endpoint                                                                             |
| `path?`        | `string`                       | `/events/publish` | Starts with `/`, literal segments only: no `:name` parameter, query or fragment                 |
| `secret?`      | `string`                       | None              | At least 32 characters. Requests are signed with it; without it, callers present a bearer token |
| `authorities?` | Profile name, names, or policy | None              | The rule a bearer caller must satisfy, with the request body as input. Not with `secret`        |

`events.buffer` (what `events/poll` can still read of published events, kept in the memory of the process that
published them; on a serverless deployment the server warns at startup, see
[Events that are published](#events-that-are-published)):

| Field        | Type     | Default               | Notes                                               |
| ------------ | -------- | --------------------- | --------------------------------------------------- |
| `maxAgeMs?`  | `number` | `600000` (10 minutes) | How long a published occurrence can still be polled |
| `maxEvents?` | `number` | `10000`               | How many occurrences are kept for one event         |

`events.poll`:

| Field         | Type      | Default | Notes                                            |
| ------------- | --------- | ------- | ------------------------------------------------ |
| `enabled?`    | `boolean` | `true`  | `false` turns `events/poll` off                  |
| `nextPollMs?` | `number`  | `30000` | The wait between two polls the server recommends |
| `maxEvents?`  | `number`  | `100`   | The most occurrences one poll returns            |

`events.push`:

| Field          | Type      | Default | Notes                                                         |
| -------------- | --------- | ------- | ------------------------------------------------------------- |
| `enabled?`     | `boolean` | `true`  | `false` turns `events/stream` off                             |
| `heartbeatMs?` | `number`  | `25000` | The longest interval between two heartbeats of an open stream |

With `enabled: false`, the server logs `Events are disabled (events.enabled: false), so the 2 event(s) apps declare are
not served.` and `scope.events` is `undefined`. Otherwise `scope.events` is the `EventRegistry`: `getEvents()`,
`findByName(name)`, `servesEvents()`, `listSubscriptions(eventName?)` (see
[Listing subscriptions](#listing-subscriptions)).

## Typed Arguments and Payloads

`event()` infers both types from its schemas. A class declares them on `EventContext`, and `@Event` checks them against
the schemas:

```typescript
import { Event, EventContext, z, type EventPayloadOf } from '@frontmcp/sdk';

const payloadSchema = { orderId: z.string(), total: z.number() };
type OrderPayload = EventPayloadOf<{ payloadSchema: typeof payloadSchema }>;

@Event({ name: 'order.paid', payloadSchema })
class OrderPaid extends EventContext<Record<string, never>, OrderPayload> {}

type Payload = EventPayloadOf<typeof OrderPaid>; // { orderId: string; total: number }
```

`EventInputOf<T>` and `EventPayloadOf<T>` read the types of an `@Event` class, of what `event()` returns, or of an
options object. A class that extends plain `EventContext` is not checked, and its types are `Record<string, unknown>`.

## Methods of an Event

`EventContext` declares optional methods, which `event()` takes beside its options. Every mode calls `authorize`,
`onSubscribe` and `onUnsubscribe`, and `check` of an event that has it; publishing, polling and streaming call `match`
and `transform`. The `channel` option calls `authorize` only. `subscriber` is the owner of the
subscription: `{ sub, iss?, tenantId?, roles, permissions, scopes, claims }`. `tenantId` is the caller's `auth.tenant`,
or on a server with `authorities` first the claim `claimsMapping.tenantId` names.

| Method                                        | Purpose                                                                       |
| --------------------------------------------- | ----------------------------------------------------------------------------- |
| `authorize(args, subscriber)`                 | Throw to refuse a subscription; run again over its life                       |
| `match(event, args, subscriber)`              | Whether a subscription receives a published event. Without it, every one does |
| `transform(event, args, subscriber)`          | The event as one subscription receives it                                     |
| `check(args, cursor, limits?, subscription?)` | The events since `cursor`, for an upstream that can replay                    |
| `onSubscribe(args, subscription)`             | Set up what the subscription needs upstream                                   |
| `onUnsubscribe(args, subscription, reason)`   | Tear it down: `'unsubscribed'`, `'expired'`, `'closed'` or `'terminated'`     |

In a class they are methods with `this.get()` and `this.fetch()`. In `event()`, write them as methods (not arrow
functions) to get the same `this`.

On an open stream, `match()`, `transform()` and `check()` run in a request of the stream's reader, whoever publishes:
the one that opens the stream, for the events it replays and the first `check()`, then a new one for each event and each
`check()`. `this.authInfo` names the reader, and a tool they call with `this.callTool()` runs for the reader, with its
session, its headers and the request-scoped providers any request of the reader has (see `create-provider`). What a hook
stored on the context of the request that opened the stream is not on the later ones: store it in a hook of
`tools:call-tool` instead. An event object has no `this.context`. A tool it calls late, from a timer or from a listener
that a request sets off, runs for the event's caller too: in the running request when that is one of the same caller,
with the token and grants of that request, else in a new one without headers and session. What is kept per session, such
as a session-scoped memory or approval, is then not found, also for an event of a `connect()` client: read it before, or
await the call in the event's method. An anonymous caller is the same one only within a session. A client of
`createInMemoryServer()` whose `authInfo` names nobody keeps its session. Do not elicit from these methods, or from a
tool they call: over HTTP no client waits for the later requests. In a browser build without `AsyncContext`, the readers
of one published event are served one after another.

For a webhook subscription, `authorize()`, `match()` and `transform()` run in a request of its owner in the same way (see
[Publishing](#publishing)), without the owner's session, token and headers. The webhook subscriptions of one published
event are served one after another in a browser build without `AsyncContext`, their first deliveries too.

## Common Patterns

| Pattern            | Correct                                     | Incorrect                                        | Why                                                             |
| ------------------ | ------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------- |
| Event names        | `order.created`, `incident.resolved`        | `Order Created`, `orderCreatedV2Final`           | No whitespace is allowed, and a name outlives its subscriptions |
| Payloads           | An id and what a client needs to triage     | The whole record, with user text and attachments | Payloads sit in logs and queues, and are untrusted model input  |
| Breaking changes   | A new name served beside the old one        | Retyping a field of an existing name             | Subscriptions outlive the `events/list` they were created from  |
| Restricted events  | `authorities` on the event                  | Checking the caller in `match()` only            | A caller should not see an event it may not subscribe to        |
| Internal events    | `hideFromDiscovery: true`                   | Leaving it listed and hoping nobody subscribes   | Listed events are offered to the client's model                 |
| One name per event | `availableWhen` on two variants of one name | Two events of one name in one runtime            | The second one fails startup                                    |
| Claude Code        | `channel` on the event                      | An `app-event` channel named after the event     | The option applies the event's rules to each session            |

## Verification Checklist

### Configuration

- [ ] The event class extends `EventContext`, or the event is built with `event()`
- [ ] It is in the `events` array of an `@App` that is not lazy
- [ ] Its `name` has no whitespace and is unique in the server
- [ ] `payloadSchema` (and `inputSchema`, if any) is a raw shape or `z.object()`
- [ ] `@FrontMcp({ authorities })` is set when an event declares `authorities`

### Runtime

- [ ] The server starts: no `EventNameConflictError`, no `Authorities configuration required`
- [ ] `initialize` (or `server/discover`) shows `capabilities.events` and the `io.modelcontextprotocol/events` extension
- [ ] `events/list` shows the event with the expected `delivery`, `inputSchema` and `payloadSchema`
- [ ] A caller without the event's `authorities` does not see it
- [ ] `events/list` offers the event by `poll` and `push`, and by `webhook` too when the server's `auth.mode` is not `public`
- [ ] `events/subscribe` answers an `id` and a `refreshBefore`, and the callback received one verification request
- [ ] Subscribing again with the same arguments answers the same `id`
- [ ] `events/unsubscribe` answers `{}`, and `NotFound` when it is repeated
- [ ] `this.events.publish(...)` answers `matched: 1` for one matching subscription
- [ ] The callback receives one POST whose `webhook-signature` verifies with the subscription's secret
- [ ] A callback that answers `503` twice gets a third attempt with the same `webhook-id`
- [ ] With `events.publishEndpoint.enabled`, a signed `POST /events/publish` answers `202`, and an unsigned one `401`
- [ ] The same signed request posted twice answers `401` the second time, on another instance of the server too
- [ ] The same `eventId` posted twice is delivered once
- [ ] `events/poll` with a `null` cursor answers no events and a cursor; a poll from that cursor answers what was
      published since
- [ ] `events/stream` sends `notifications/events/active` first, then an `event` for what is published
- [ ] A worker or a duty that takes `EventPublisher` in its constructor publishes once the server serves
- [ ] A `trigger: 'event'` workflow named after the event starts when the event is published
- [ ] An event with `channel` shows up in a Claude Code session started with
      `--dangerously-load-development-channels server:<name>`, and `events/list` shows nothing of the option

## Troubleshooting

| Problem                                                        | Cause                                                                                  | Solution                                                                                |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `events/list` answers `-32601`                                 | The server performs no delivery mode, or declares no event                             | Enable a delivery mode; list the event in an app's `events`                             |
| The capability is missing from `initialize`                    | Same as above                                                                          | Same as above                                                                           |
| An event is missing from `events/list`                         | `hideFromDiscovery`, `authorities`, `availableWhen`, or `delivery`                     | Check each: the event's `delivery` must include a mode the server performs              |
| `events items must be annotated with @Event()`                 | Something else is in `events`                                                          | List `@Event` classes and what `event()` returns                                        |
| `EventNameConflictError`                                       | Two events with one name                                                               | Rename one, or give the variants `availableWhen`                                        |
| `Authorities configuration required: Event "..."`              | The event declares `authorities` the server does not enforce                           | Add `@FrontMcp({ authorities })`, or remove the event's `authorities`                   |
| A type error on the class under `@Event`                       | `EventContext<Args, Payload>` differs from the schemas                                 | Declare the types the schemas describe, or extend plain `EventContext`                  |
| The app cannot be lazy: `it declares events`                   | Events are registered at startup                                                       | Import the app normally                                                                 |
| `Webhook event delivery is off` at startup                     | The server runs in public auth mode                                                    | Configure an `auth.mode` that signs callers in                                          |
| `events/subscribe` answers `-32601`                            | Webhook delivery is off: public auth mode, or `events.webhook.enabled: false`          | Use an `auth.mode` that signs callers in, or `events/poll` or `events/stream`           |
| `events/subscribe` answers `Forbidden`                         | An anonymous caller, the event's `authorities`, or `authorize()`                       | Read `data.reason`; sign the caller in, or grant the role                               |
| `events/subscribe` answers `CallbackEndpointError`             | The callback did not answer the challenge with `2xx` and the nonce                     | Echo `challenge` from the verification request; read `data.reason`                      |
| `Invalid delivery.url: it must use https`                      | An `http:` callback                                                                    | Use `https`; in tests only, `events.webhook.unsafeAllowLocalCallbacks`                  |
| `Invalid delivery.secret`                                      | The secret is not `whsec_` and 24 to 64 bytes of base64                                | Generate one with `generateStandardWebhookSecret()` from `@frontmcp/utils`              |
| `Event subscription store: ... needs a secret`                 | `events.store` is set and no secret is                                                 | Set `MCP_EVENTS_SECRET`                                                                 |
| A subscription is gone after a restart                         | Subscriptions are kept in memory by default                                            | Set `events.store.sqlite` or `events.store.redis`                                       |
| On a Worker, `publish()` answers `matched: 0` at times         | Without `events.store`, each isolate knows only the subscriptions made on it           | Set `events.store: { type: 'cloudflare-d1' }`, or `'cloudflare-durable-object'`         |
| `Event subscription store: ... the Worker has no binding`      | `events.store.type` is set, and `wrangler.toml` does not declare the binding           | Set `deployments[].storage`, or declare the binding the message names                   |
| `publish()` answers `matched: 0`                               | No subscription, `audience`, `match()`, or a suspended one                             | Check `events/subscribe` succeeded and what `match()` returns                           |
| `events/poll` answers `truncated: true`                        | The server restarted, another process answered, or the cursor is older than the buffer | Continue from the cursor of the answer; read current state with a tool if a gap matters |
| A poll misses events behind a load balancer                    | Each process buffers what it published                                                 | Declare `check()` on the event, or use the webhook mode                                 |
| A stream misses events published on another process            | Streams carry what their own process publishes                                         | Set `events.store.redis`, with an auth mode that signs callers in                       |
| `events/stream` answers `-32601`                               | `events.push.enabled` is `false`, the deployment is serverless, or a Worker has no hub | On a Worker, set `notifications`; else use `events/poll` or the webhook mode            |
| A stream sends `active` with `truncated: true` again           | It read too slowly, `check()` reported a gap, or the hub of a Worker was not reached   | Read current state with a tool if a gap matters; continue on the stream                 |
| `events/poll` answers `Forbidden` to an anonymous caller       | The server's auth signs callers in                                                     | Send a token; only a server in public auth mode lets anonymous callers poll             |
| `EventNotRegisteredError` on `publish()`                       | The event is not in any app's `events`                                                 | List it, or publish the name that is registered                                         |
| `InvalidEventPublishError` on `publish()`                      | `data` does not match `payloadSchema`                                                  | Send the fields the schema declares                                                     |
| A receiver gets the same event twice                           | Delivery is at least once: a retry after a lost `2xx`                                  | Deduplicate on `webhook-id`                                                             |
| `Event publish endpoint: ... public auth mode`                 | `publishEndpoint.enabled` without a `secret` on a public server                        | Set `events.publishEndpoint.secret`, or an `auth.mode` that signs in                    |
| `POST /events/publish` answers `401`                           | A wrong signature, a clock that is off, or a request sent before                       | Sign `<timestamp>.<body>` over the bytes sent; sign a retry again                       |
| `POST /events/publish` answers `503`                           | The store of accepted signatures (see `create-workflow`) didn't answer                 | Check the store; the server's log has its error. Sign the request again and retry       |
| `POST /events/publish` answers `404`                           | The endpoint is off, the path differs, or the event is unknown                         | Set `events.publishEndpoint.enabled`; read the `error` of the answer                    |
| `POST /events/publish` answers `409`                           | Another request is publishing the same `eventId` right now                             | Retry: the answer is then the first request's                                           |
| `depends on EventPublisher, which is not ...`                  | A provider that takes the publisher, built by `createContainer()`                      | Build it in a server, or leave the publisher out of that provider                       |
| `depends on Object, which is not registered`                   | `EventPublisher` is imported with `import type`                                        | Import it as a value: `import { EventPublisher } from ...`                              |
| A `trigger: 'event'` workflow does not start                   | `events.bridge: false`, another `event` name, or its input schema                      | Give it the occurrence as `inputSchema`; read the warning in the log                    |
| An event with `channel` does not show in Claude Code           | The session did not register the server as a channel, or the server is not on stdio    | Serve over stdio, with the channel flag (see `channel-claude-code`)                     |
| An event with `channel` reaches no session                     | The session's caller may not see it; over stdio the caller is anonymous                | See [Who is told](#who-is-told)                                                         |
| `the channel option of 2 event(s) is ignored` at startup       | `channels: { enabled: false }`                                                         | Remove it, or remove the `channel` option of those events                               |
| A `meta` key arrives with `_` in it                            | Claude Code drops a key with anything but letters, digits and underscores              | Name the key that way: `deploy_version`                                                 |
| `Delivery ... is abandoned` in the log                         | The callback failed every attempt in the retry window                                  | Fix the callback; read the category at the end of the line                              |
| An urgent event arrives after a burst of others                | Deliveries to one owner start in the order they came                                   | Set `priority: 'high'` on it, and `reservedForHighPriority` if callbacks are slow       |
| `Subscription ... is suspended` in the log                     | 20 failed attempts in a row for 15 minutes, or five while over 250 deliveries wait     | Fix the callback, then subscribe again to reactivate                                    |
| The signature does not verify at the receiver                  | It signs a re-serialized body, or uses another secret                                  | Verify over the raw body bytes with the secret sent in `events/subscribe`               |
| A webhook subscription to an event with `check()` gets nothing | The runtime is serverless, edge or a browser, or `check()` throws                      | Run a long-lived process; read the log for `check() of event ... failed`                |
| A delivered body has a `cursor` behind its own item            | The watermark never passes an unacknowledged delivery                                  | Persist it as it is: a resubscribe replays from it, at least once                       |
| `{ "type": "gap" }` arrives at the callback                    | `check()` reported that its upstream skipped events                                    | Read current state with a tool; persist the `cursor` of the envelope                    |
| `subscribe()` rejects with `NoCompatibleDeliveryModeError`     | The event offers no mode this client can use                                           | Configure `events.webhook`, use a transport that streams, or force a mode it offers     |
| Webhook deliveries are answered `503`                          | The receiver holds no secret for that subscription id                                  | Register the secret (an `EventsClient` does), or pass it in `secrets`                   |

## Examples

| Example                                                                                    | Level        | Description                                                                                                                                        |
| ------------------------------------------------------------------------------------------ | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`appointments-role-audience`](../examples/create-event/appointments-role-audience.md)     | Intermediate | A booking service that tells the staff of one business about each booking and replies to the customer who booked, with opaque ids in the payloads. |
| [`local-daemon-worker-and-cron`](../examples/create-event/local-daemon-worker-and-cron.md) | Intermediate | A local daemon whose folder-watching worker and cron duty publish events that local clients poll or stream.                                        |
| [`mail-triage-per-user-watcher`](../examples/create-event/mail-triage-per-user-watcher.md) | Advanced     | Important mail for its owner only: a watcher per subscriber started in onSubscribe, and a classifier hook on events:publish that drops the rest.   |

Each example is a runnable app with a README and a smoke test in the FrontMCP repository:
`apps/e2e/demo-e2e-events-appointments`, `apps/e2e/demo-e2e-events-daemon` and `apps/e2e/demo-e2e-events-mail-triage`.

## Reference

- [MCP Events, SEP-3415](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3415)
- [Standard Webhooks](https://www.standardwebhooks.com): the signature scheme of deliveries
- [Conformance matrix](https://github.com/agentfront/frontmcp/blob/main/apps/e2e/demo-e2e-events/CONFORMANCE.md): each
  requirement of the SEP-3415 conformance suite, the test that covers it, and the known deviations
- Related skills: `decorators-guide`, `create-plugin-hooks` (`ListEventsHook`, `EventSubscribeHook`,
  `EventUnsubscribeHook`, `EventEndedHook`, `EventPublishHook`, `EventPublishHttpHook`, `EventDeliverHook`,
  `EventPollHook`, `EventStreamHook`), `frontmcp-authorities`, `frontmcp-channels` (`channel-claude-code`, `app-event` sources),
  `create-job`, `create-duty`,
  `create-worker` (publishing, `watchFiles`), `create-workflow` (the request signature, `trigger: 'event'`)
