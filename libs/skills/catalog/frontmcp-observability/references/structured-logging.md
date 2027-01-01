---
name: structured-logging
description: 'Add structured JSON logging with trace correlation and configurable sinks (stdout, winston, pino, OTLP).'
tags: [logging, structured, json, sinks, ndjson, winston, pino, redaction]
---

# Structured Logging

Add structured JSON logging that enriches every log entry with `trace_id`, `span_id`, `request_id`, and `session_id_hash`. Logs flow through configurable sinks — stdout (NDJSON), winston, pino, OTLP, console, or custom callbacks.

## How It Works

```
this.logger.info('message', { userId: 123 })
    │
    ├── ConsoleLogTransport (dev console — pretty colored output)
    │
    └── StructuredLogTransport (enriches with trace context)
          ├── StdoutSink → NDJSON to stdout (Docker/K8s collects)
          ├── OtlpSink → OTLP HTTP to Coralogix/Datadog/Logz.io
          ├── WinstonSink → forward to winston instance
          ├── PinoSink → forward to pino instance
          └── CallbackSink → custom handler function
```

## Enable Structured Logging

```typescript
@FrontMcp({
  observability: {
    tracing: true,
    logging: true,          // Default: StdoutSink (NDJSON)
  },
})
```

`logging: true`, or a `logging` object without `sinks`, writes each entry as one JSON object per line on stdout
(stderr over stdio, the console in a browser); `sinks: []` writes nothing. The server's own console lines still print
as well: set `logging: { enableConsole: false }` on the server for NDJSON alone. Up to 1.11.2, `logging: true` wrote
nothing.

## Log Entry Format

Every `this.logger.info()` call produces:

```json
{
  "timestamp": "2026-04-03T10:15:30.123Z",
  "level": "info",
  "severity_number": 9,
  "message": "processing user request",
  "trace_id": "abcdef1234567890abcdef1234567890",
  "span_id": "1234567890abcdef",
  "request_id": "req-uuid-001",
  "session_id_hash": "a3f8b2c1d4e5f6a7",
  "scope_id": "my-app",
  "flow_name": "tools:call-tool",
  "elapsed_ms": 42,
  "prefix": "MyTool",
  "attributes": { "userId": 123 }
}
```

`prefix` is the logger's name (`logger.child('MyTool')`), after the server's `logging.prefix` when one is set (`billing-edge:MyTool`).

## Configure Sinks

```typescript
observability: {
  logging: {
    sinks: [
      { type: 'stdout' },                                    // NDJSON to stdout
      { type: 'console' },                                   // console.log (browser-safe)
      { type: 'otlp', endpoint: 'http://collector:4318' },   // OTLP to any backend
      { type: 'winston', logger: winstonInstance },           // Forward to winston
      { type: 'pino', logger: pinoInstance },                 // Forward to pino
      { type: 'callback', fn: (entry) => queue.push(entry) },// Custom handler
    ],
    redactFields: ['password', 'token', 'secret', 'authorization'],
    includeStacks: process.env.NODE_ENV !== 'production',
    staticFields: { service: 'my-server', env: 'production' },
  },
}
```

## Sink Types

| Type       | Output                       | Environment      | Use Case                             |
| ---------- | ---------------------------- | ---------------- | ------------------------------------ |
| `stdout`   | NDJSON to `process.stdout`   | Node.js          | 12-factor apps, Docker, K8s          |
| `console`  | `console.log/warn/error`     | Browser, Node.js | Local dev, browser apps              |
| `otlp`     | OTLP HTTP POST to `/v1/logs` | Node.js, Workers | Coralogix, Datadog, Logz.io, Grafana |
| `winston`  | Forward to winston instance  | Node.js          | Existing winston setup               |
| `pino`     | Forward to pino instance     | Node.js          | Existing pino setup                  |
| `callback` | User-provided function       | Any              | Custom integrations                  |

The `otlp` sink posts to `<endpoint>/v1/logs` and does not follow a redirect: set `endpoint` to the collector's final URL (`https://` where it redirects from `http://`). An export that the collector does not take is reported on the console, with the scheme and host of `endpoint` alone and without the sink's `headers`. Its entries go again with a later export when the collector was not reached, redirects, or answers `408`, `429`, `502`, `503` or `504`: after 5 seconds, or after the wait its `Retry-After` names, a minute at most. After any other refusal they are dropped.

One export holds one entry, or several of up to a million characters together. A text in it (a message, a stack, an attribute) has up to 32,768 characters; the rest of a longer one is cut off. An entry has up to 128 attributes of its own, and `droppedAttributesCount` is the number of the others. After a `413` the entries go in smaller exports, so that only an entry that is too large by itself is dropped.

While the collector is slow or away, up to 5,000 entries wait in the sink. It keeps at most 8 million characters, those being sent included. It drops the oldest beyond that, and the console names how many.

Give a sink with `headers` an `https://` endpoint. With `http://` to another machine the sink still sends, for a collector in the same private network, and warns at startup that the headers go unencrypted.

On a Cloudflare Worker, which has no timer that outlives a request, each request sends its own entries 0.1 to 0.2 seconds after its last one, through the platform's `waitUntil`: the client does not wait. `batchSize` and `flushIntervalMs` are the number of entries and the time after which a request that is still logging sends what it has. Entries to be sent again, and those logged outside a request, go with a later request. An isolate keeps up to 5,000 entries and 8 million characters, drops the oldest beyond that, and names how many. Set the key as a secret (`npx wrangler secret put`), and hand `@frontmcp/observability` over in an entry of your own (see `tracing-setup`).

## Field Redaction

Sensitive fields are replaced with `[REDACTED]` before reaching any sink:

```typescript
logging: {
  redactFields: ['password', 'token', 'secret', 'authorization', 'cookie'],
}
```

Redaction is recursive (nested objects, and objects in lists, lists of lists included), five levels deep, and case-insensitive. A list counts as a level, as an object does, and an object or list nested deeper than that becomes `'[TRUNCATED]'` (up to 1.12.0 it was passed on unchecked). An object is redacted and logged the way `JSON.stringify()` writes it: what its `toJSON()` returns, and the members of a class instance. An `Error` with a redacted member keeps its name and message. An object whose `toJSON()` or getter throws is left out of the line. `redactFields()` is exported from `@frontmcp/utils` (and still from `@frontmcp/observability`); `CallRecorderPlugin` uses the same redaction, at any depth.

## CodeCall Audit Events

If `CodeCallPlugin` is installed, it emits a structured audit event at every meaningful point in a
script execution. The plugin registers the bridge itself, so the events reach your normal log
output at `info` under the `codecall:audit` prefix with no wiring.

Event families, all carrying `executionId` for correlation:

- `codecall:execution:start` / `:success` / `:failure` / `:timeout`
- `codecall:tool:call:start` / `:success` / `:failure`
- `codecall:security:self-reference` / `:access-denied` / `:ast-blocked`
- `codecall:search:performed` / `codecall:describe:performed` / `codecall:invoke:performed`

No event carries script source, tool arguments, tool results, or query text — a script is reduced
to `scriptHash` + `scriptLength`, a query to `queryLength`. Do not add those fields when building
on this; the omission is what makes the events safe to emit at `info`.

To route events elsewhere, subscribe rather than parsing logs:

```typescript
import { AUDIT_EVENT_TYPES, AuditLoggerService, type AuditEvent } from '@frontmcp/plugin-codecall';

const audit = scope.providers.get(AuditLoggerService);
const unsubscribe = audit.subscribe((event: AuditEvent) => myShipper.send(event));
```

Fan-out is synchronous and on the execution hot path — hand off to a queue, never do network I/O
inside the listener. Note the file transport writes only the message, so structured fields are
dropped there; use the structured transport or subscribe directly.

**Over stdio:** stdout carries the MCP JSON-RPC frames, so nothing else may be written there.
`runStdio()` redirects the stdout-bound `console` methods to stderr, and the NDJSON `stdout` sink
defaults to stderr when `FRONTMCP_STDIO` is set. Never configure a sink with an explicit
`stream: process.stdout` on a stdio server — an explicit stream overrides the guard.

## Examples

| Example                                                                        | Level        | Description                                                                                                                    |
| ------------------------------------------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| [`stdout-logging`](../examples/structured-logging/stdout-logging.md)           | Basic        | Enable NDJSON structured logging to stdout with automatic trace correlation and field redaction.                               |
| [`winston-integration`](../examples/structured-logging/winston-integration.md) | Intermediate | Forward FrontMCP structured log entries to your existing winston logger. Each entry includes trace_id and span_id as metadata. |

> See all examples in [`examples/structured-logging/`](../examples/structured-logging/)

## Reference

- [Observability Guide](https://frontmcp.dev/reference/server/observability)
- Related skills: `frontmcp-observability`, `frontmcp-production-readiness`
