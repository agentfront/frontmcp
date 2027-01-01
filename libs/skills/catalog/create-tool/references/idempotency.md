---
name: idempotency
description: this.idempotencyKey on every call, and @Tool({ idempotent }) to replay a repeated call's result instead of running it twice.
---

# Idempotency keys

A destructive or payment-like tool must not run twice when a client sends the same call again (a retry after a
timeout, a call sent again after an approval). FrontMCP gives every call an idempotency key when one exists, and an
`idempotent` tool replays its stored result for a repeated key.

## Where the key comes from

`this.idempotencyKey` is set, in this order, from:

1. FrontMCP's own repeats: a CodeCall script's call (from the run and the call's position), the re-run after an
   elicitation answer (the first try's key), and `this.callTool(name, args, { idempotencyKey })`.
2. The client: `_meta['frontmcp/idempotency-key']` on `tools/call`. MCP defines no idempotency field, so FrontMCP
   documents this one. It takes 1 to 255 printable ASCII characters; anything else is refused with `-32602`.
3. A task's run (`params.task`): derived from the task id, so a resumed task keeps it.

Without any of these it is `undefined`.

```json
{
  "method": "tools/call",
  "params": {
    "name": "charge_card",
    "arguments": { "amount": 40, "currency": "EUR" },
    "_meta": { "frontmcp/idempotency-key": "order-1842" }
  }
}
```

## Pass it on

The key works with any tool: hand it to the system the tool writes to.

```typescript
async execute(input: Input) {
  return this.get(Payments).charge(input, { idempotencyKey: this.idempotencyKey });
}
```

## Replay with `idempotent`

```typescript
@Tool({
  name: 'charge_card',
  inputSchema: { amount: z.number().positive(), currency: z.string().length(3) },
  idempotent: { ttl: 600 }, // seconds; `true` uses idempotency.ttl, else 24 hours
})
class ChargeCardTool extends ToolContext {
  async execute(input: { amount: number; currency: string }) {
    return this.get(Payments).charge(input);
  }
}
```

For a call with a key, the first call claims it and runs. Then:

| A later call with the same key            | Answer                                                                           |
| ----------------------------------------- | -------------------------------------------------------------------------------- |
| same caller, tool and arguments, finished | the stored result, with `_meta['frontmcp/idempotency']: { replayed: true }`      |
| same caller and tool, other arguments     | `isError` result, `_meta.code: IDEMPOTENCY_KEY_CONFLICT`                         |
| while the first call still runs           | `isError` result, `_meta.code: IDEMPOTENCY_KEY_IN_PROGRESS`; send it again later |
| after the server running it stopped       | goes on from its checkpoint, or `_meta.code: IDEMPOTENCY_OUTCOME_UNKNOWN`        |
| another caller                            | runs: results are kept per caller                                                |

- The result is stored as the call sends it, after the hooks that run after `execute()` edited the output. A call
  whose tool failed (thrown, `this.fail()`, an `isError` result) frees the key, so the same call can be sent again.
  Once `execute()` returned, the tool never runs again for the key: when the call fails after it (an output the
  `outputSchema` still refuses, or a hook or stage that throws), the error the caller got is stored as a refusal, and
  a repeat gets the same answer (its code, data and any connect page it asks the user to open) until the TTL ends.
  Fix the cause, then call it with a new key. A timed-out call keeps the key until its lease ends (its
  `timeout.executeMs` plus 30 seconds, else 5 minutes), because it may still finish.
- When the store cannot keep the result or the checkpoint of a call whose `execute()` returned (a value JSON cannot
  hold, such as a bigint, in an output kept while the call waits for input), the key keeps a refusal instead, and a
  repeat gets it without running the tool.
- A running call holds a lease, renewed every third of it; its record outlives the lease. When `execute()` returns,
  the call keeps that output on its record as a checkpoint, before the hooks after it run. When the server running the
  call stops (a crash, a killed pod), a repeat after the lease ended takes the call over: with a checkpoint it goes on
  from it (the hooks after `execute()`, then finalize) and keeps that answer, and the tool does not run again; without
  one (the server stopped before `execute()` returned) it answers `IDEMPOTENCY_OUTCOME_UNKNOWN` (`409`), kept for the
  TTL like any refusal, because the tool may have run. Check whether the call took effect, then use a new key. Of two
  repeats that arrive together, one takes the call over and the other gets `IDEMPOTENCY_KEY_IN_PROGRESS`. A server
  that only paused past its lease still answers its own caller, but its result is not kept: the repeat's is. Taking a
  call over uses the store's atomic writes (`SET NX`, compare-and-set) and its TTLs, never two servers' clocks: Redis
  and Upstash expire on the server's clock, SQLite on the machine's.
- A call that asks for input (`this.elicit()` under protocol 2026-07-28, in `execute()` or a hook after it, or an
  elicitation fallback) keeps the key, bound to its arguments, for the call that brings the input. That call goes on
  from the output `execute()` returned: a hook after it gets the answer, and the tool does not run again. The
  checkpoint is a copy (`structuredClone`) taken when `execute()` returned, so a hook that edited the output in place
  before it asked starts again from the output as `execute()` returned it, and its edit is applied once. The
  checkpoint also keeps how many input requests the call had asked when `execute()` returned, so the hooks' requests
  keep their keys on the resume (an `execute()` question is `elicitation-1`, the hook's after it stays
  `elicitation-2`) and each gets its own answer, also when both use the same form.
- Credentials `this.authProviders` handed out during the call are replaced with `[REDACTED]` in what is stored, also
  when a hook after `execute()` added them.
- The caller is the signed-in user, else the verified session. An anonymous call without a session has the key but no
  replay, so nobody else can read its result. A caller a host names in process without a `user.sub` is told apart by the
  `token` and the tenant too, so a new token finds no earlier result. The subject `direct`, which in-process entry points
  give a caller without one, names nobody, also in a token.
- A stored answer belongs to the caller as the version that stored it names them. An update that names a caller in
  another way does not find it, and a call that is sent again then runs again. In a release candidate of 2.0 a stored
  answer was kept by the `extra.userId`, else the `extra.sub`, else the `clientId`, else the session. A caller named by
  one of the first two finds it again. It is not found for another caller of an in-memory server whose `clientId` is
  missing or is not the `user.sub`, nor for a user whose token has no `iss`, nor for a caller a host names in process
  only by a `clientId`, a `token`, a tenant, `extra.user` or a number. Let stored answers expire (their `ttl`) before such an update,
  and never run two versions on one store.
- Arguments are compared by their canonical JSON (key order does not matter).
- The stored result is the answer the first call got, checked by the `outputSchema` once: the first caller and every
  repeat get the same value, also from a schema whose transform gives a new value on each check. A tool with a `ui`
  also keeps the data its UI rendered, so a repeat gets the widget or page rendered from that data again.

## Where results are kept

```typescript
@FrontMcp({
  idempotency: {
    store: { redis: { provider: 'redis', host: 'localhost' } }, // or { sqlite: { path } }, a Worker's store, or false
    ttl: 3600, // default for tools that set `idempotent: true`
  },
})
```

Without `idempotency.store`, the server's `redis` is used, then its `sqlite`, then memory. Memory serves one process
only: run more than one instance with Redis (or SQLite on one machine) so a repeat sent to another instance is
replayed too. Redis and SQLite open on the first call that needs them. A key that `store` does not know stops the
server's start with an error that names it (BC2-357).

The keys start with `mcp:idempotency:<hash of info.name>:`, so servers of different names on one store keep their results
apart, and all instances of a deployment need the same `info.name`. A `store.keyPrefix` you set is used as it is: servers
with the same one replay each other's results. `mcp:idempotency:` is the default of the 2.0 release candidates: a server
with it finds the results they kept (BC2-365).

On Cloudflare Workers, keep the results in D1 or a Durable Object, which every isolate reads:

```typescript
idempotency: {
  store: { type: 'cloudflare-d1' }, // or { type: 'cloudflare-durable-object' }
}
```

`cloudflareD1: { binding, table }` and `cloudflareDurableObject: { binding, name }` name another binding than
`FRONTMCP_DB` and `FRONTMCP_STORE`; `deployments[].storage` in `frontmcp.config` writes them to `wrangler.toml`.
Without the binding the server does not start, and the error names the binding. The results are stored as written, as in Redis, and not encrypted: whoever can
read the database can read them. Of the caller, the key and the arguments only a hash is stored. Cloudflare KV is
refused: it has no compare-and-set, so two isolates could run one call twice. When the platform ends the request of a
running call, a repeat gets `IDEMPOTENCY_KEY_IN_PROGRESS` until the lease ends, then `IDEMPOTENCY_OUTCOME_UNKNOWN`.

A server with no other store its instances share keeps the signed requests and the DPoP proofs (`auth.dpop`) it accepted
in `idempotency.store` too, so each counts once at every isolate. That needs no idempotent tool. In the deployment mode
`distributed` a server that takes any of them, or uploads, and has no such store does not start (since 2.0):
`idempotency: { allowPerInstanceReplay: true }` accepts that each instance remembers its own.

D1 takes a value of up to 2 MB, and a Durable Object one of up to 8 MB. The first caller gets a larger result too, but a
repeat does not: it gets an error, and the tool does not run again until the TTL ends. Keep a large result elsewhere,
such as in R2, and return where it is.

## With the approval plugin

A call the approval plugin refuses never runs, so it claims no key. When the user approves, the client sends the
same call again with the same key: it runs once, and any later repeat gets the stored result.

## Testing

```typescript
const first = await mcp.tools.call('charge_card', { amount: 40, currency: 'EUR' }, { idempotencyKey: 'order-1' });
const repeat = await mcp.tools.call('charge_card', { amount: 40, currency: 'EUR' }, { idempotencyKey: 'order-1' });
expect(repeat.raw._meta).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
```
