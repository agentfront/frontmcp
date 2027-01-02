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

| A later call with the same key            | Answer                                                                             |
| ----------------------------------------- | ---------------------------------------------------------------------------------- |
| same caller, tool and arguments, finished | the stored result, with `_meta['frontmcp/idempotency']: { replayed: true }`        |
| same caller and tool, other arguments     | `isError` result, `_meta.code: IDEMPOTENCY_KEY_CONFLICT`                           |
| while the first call still runs           | `isError` result, `_meta.code: IDEMPOTENCY_KEY_IN_PROGRESS`; send it again later   |
| after the server running it stopped       | goes on from its checkpoint, or `_meta.code: IDEMPOTENCY_OUTCOME_UNKNOWN`          |
| finished, its result no longer kept       | `isError` result, `_meta.code: IDEMPOTENCY_RESULT_NOT_KEPT`; the tool does not run |
| finished, its key forgotten               | runs: only past the limits below, and ten minutes after the call finished          |
| another caller                            | runs: results are kept per caller                                                  |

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
  TTL like any refusal, because the tool may have run. Check whether the call took effect, then use a new key. A
  checkpoint has the limits of a result: one that they leave out answers `IDEMPOTENCY_RESULT_NOT_KEPT` instead. Of two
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
    maxKeysPerCaller: 10_000, // the default of a shared store, as the four below
    maxBytesPerCaller: 32 * 1024 * 1024,
    maxResultBytes: 1024 * 1024,
    maxKeys: 500_000,
    maxBytes: 4 * 1024 ** 3,
  },
})
```

What is kept is limited, in every store and for all tools together: for one caller, and for all of them.

- A key is never forgotten while its call runs, nor within ten minutes after it finished, so a repeat in that time does
  not run the tool again. Past a limit of keys, the oldest key that finished earlier is forgotten before its TTL ends,
  and a call with that key runs again. When there is none, the new call is refused with `IDEMPOTENCY_LIMIT_REACHED`
  (`429`, with the option in `_meta.limit`) and the tool does not run: send the same call with the same key later.
- Past a limit of bytes, results go and their keys stay: a repeat gets `IDEMPOTENCY_RESULT_NOT_KEPT` (`409`), and the tool
  does not run again.
- A key older than ten minutes stays for its TTL only while fewer keys than a limit come after it: as many calls with a
  key of their own as half of `maxKeys` forget it, and so do `maxKeysPerCaller` of the same caller. A refused call
  forgets none.

| Option              | Default                                                     | What it limits                                                                         |
| ------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `maxKeysPerCaller`  | 10000, in memory 2000                                       | the keys of one signed-in caller                                                       |
| `maxBytesPerCaller` | 32 MiB, in memory 8 MiB; at least 65536                     | the longer results of one signed-in caller; its oldest go, however recent              |
| `maxKeys`           | 500000, in memory 20000                                     | all keys                                                                               |
| `maxBytes`          | 4 GiB, in memory 128 MiB                                    | all that is kept; the oldest results go after ten minutes, else the new one isn't kept |
| `maxResultBytes`    | 1 MiB; at most 512 MiB and a quarter of `maxBytesPerCaller` | the largest result kept                                                                |

- `maxBytes` counts what the server notes of a key too: 3072 bytes for each of `maxKeys`, with a result of up to 1024
  bytes in it, and the rest is for longer results. It has to hold the keys and eight results of `maxResultBytes`. With
  the defaults, a server that keeps results in memory needs up to 128 MiB of heap for them, next to the
  outputs of the calls that run, and a shared store holds up to 4 GiB of keys and values, next to what the store itself adds.
  Setting only `maxKeys` or only `maxBytes` moves the default of the other to fit, and `maxResultBytes` those of
  `maxBytesPerCaller` and `maxBytes`.
- A result is measured as JSON with the characters outside ASCII escaped. One longer than 1024 bytes counts in steps of
  4096, so 32 MiB hold 8192 results of 1 to 4 KiB.
- A caller here is a signed-in user, or an application whatever its token. Callers without a sign-in have no limit of
  their own, as each could open another session: together they get half of `maxKeys` and `maxBytes`, and take nothing of
  the half of those with one. With the defaults in memory, that half is full after 10000 calls with a new key within ten
  minutes: until the oldest of them is ten minutes old, further ones are refused with `IDEMPOTENCY_LIMIT_REACHED`.
- The first caller gets a result above `maxResultBytes` too, and a repeat gets `IDEMPOTENCY_RESULT_NOT_KEPT`; so does the
  call that brings the input a call with such an output waits for.
- Raise `maxKeysPerCaller` for an application that sends more keys than that in ten minutes, and `maxKeys` for a server
  that gets more than half of it in ten minutes.

A value outside these ranges stops the server's start.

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

A result of more than a few KB is stored in parts of 16 KiB, so D1's maximum of 2 MB for a value does not limit it. Each
part is a statement, which D1 counts. Keep a large result elsewhere, such as in R2, and return where it is.

## With the approval plugin

A call the approval plugin refuses never runs, so it claims no key. When the user approves, the client sends the
same call again with the same key: it runs once, and any later repeat gets the stored result.

## Testing

```typescript
const first = await mcp.tools.call('charge_card', { amount: 40, currency: 'EUR' }, { idempotencyKey: 'order-1' });
const repeat = await mcp.tools.call('charge_card', { amount: 40, currency: 'EUR' }, { idempotencyKey: 'order-1' });
expect(repeat.raw._meta).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
```
