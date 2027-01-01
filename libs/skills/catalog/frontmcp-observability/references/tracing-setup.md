---
name: tracing-setup
description: 'Enable OpenTelemetry distributed tracing for all FrontMCP flows with zero configuration.'
tags: [tracing, opentelemetry, spans, setup]
---

# Tracing Setup

Enable automatic distributed tracing for every flow in your FrontMCP server. When enabled, hooks across all SDK flows produce spans (and stage events on those spans) for tool calls, resource reads, HTTP requests, auth flows, transport sessions, and more — with zero code changes.

## How It Works

1. Set `observability: true` in `@FrontMcp` config
2. The SDK auto-loads `@frontmcp/observability` and registers hooks on all SDK flows
3. Every request gets a single W3C trace ID, shared across all spans
4. Without a TracerProvider, all OTel calls are no-ops (zero overhead)

## Enable Tracing

```typescript
import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  observability: true,
})
export default class Server {}
```

## Configure a TracerProvider

Spans only appear when a TracerProvider is configured. Three ways:

### Option A: setupOTel() convenience

```typescript
import { setupOTel } from '@frontmcp/observability';

// Call BEFORE @FrontMcp decorator runs
setupOTel({
  serviceName: 'my-server',
  exporter: 'otlp',
  endpoint: 'http://localhost:4318',
});
```

### Option B: Environment variables

```typescript
@FrontMcp({
  observability: { tracing: true },
})
```

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 \
node server.js
```

A server whose process registered no TracerProvider registers one at startup that sends each span to `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) over OTLP/HTTP (BC2-048); it needs `@opentelemetry/exporter-trace-otlp-http` and `@opentelemetry/sdk-trace` installed, and the exporter reads the other `OTEL_EXPORTER_OTLP_*` variables. `tracing: { exportFromEnv: false }` exports nothing for the variable alone, as 1.x did.

#### On a Cloudflare Worker

The same variables turn the export on in a Worker, with FrontMCP's own exporter: install `@opentelemetry/sdk-trace`, and not `@opentelemetry/exporter-trace-otlp-http`. `frontmcp build --target cloudflare` bundles it when it is installed and the config names `observability`. An entry of your own with `createEdgeMcp()` hands both packages over, because `require()` finds nothing in a Worker's bundle:

```typescript
import * as sdkTrace from '@opentelemetry/sdk-trace';

import { createEdgeMcp } from '@frontmcp/edge';
import * as observability from '@frontmcp/observability';
import { registerOptionalModule } from '@frontmcp/sdk';

registerOptionalModule('@frontmcp/observability', observability);
registerOptionalModule('@opentelemetry/sdk-trace', sdkTrace);

export default createEdgeMcp({
  info: { name: 'my-worker', version: '1.0.0' },
  apps: [MyApp],
  auth: { mode: 'public' },
  observability: { tracing: true },
});
```

Set `OTEL_EXPORTER_OTLP_ENDPOINT` in `[vars]`, and the collector's key with `npx wrangler secret put OTEL_EXPORTER_OTLP_HEADERS` (`x-api-key=...`).

- **Each request sends its own spans** in one `POST` of OTLP/JSON, 0.1 to 0.2 seconds after the last one ended, through the platform's `waitUntil`: the client does not wait. A request that goes on for long sends what it has every 5 seconds, or at 512 spans.
- **A collector that is down costs no call.** An export may take 10 seconds, or less with `OTEL_EXPORTER_OTLP_TIMEOUT` (milliseconds). When the collector was not reached, redirects, or answers `408`, `429`, `502`, `503` or `504`, the spans go with a later request: after 5 seconds, or after the wait its `Retry-After` names, a minute at most. After any other refusal they are dropped. An isolate keeps up to 2,048 spans and 8 million characters, drops the oldest beyond that, and loses what it holds when Cloudflare ends it.
- **Each export is a subrequest**, one for spans and one for an `otlp` log sink, and counts toward the limit of the Worker's plan.
- **An export has a limited size**: one span, or several of up to a million characters together. A text in it has up to 32,768 characters. After a `413` the spans go in smaller exports, so that only a span that is too large by itself is dropped.
- The endpoint needs its scheme, `http://` or `https://`: without it the server logs a warning and exports no traces.
- `OTEL_EXPORTER_OTLP_PROTOCOL` and `_COMPRESSION` have no effect there, and neither does `setupOTel()`, which needs Node.js.

### Option C: Your own OTel SDK

```typescript
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK } from '@opentelemetry/sdk-node';

const sdk = new NodeSDK({
  traceExporter: new OTLPTraceExporter({ url: 'http://localhost:4318/v1/traces' }),
});
sdk.start();
```

## Span Hierarchy

Every request produces a span tree:

```
HTTP Server Span: "POST /mcp"
  ├── event: stage.traceRequest
  ├── event: stage.checkAuthorization
  ├── event: stage.router
  │
  ├── RPC Span: "tools/call"
  │     ├── rpc.system = "mcp"
  │     ├── mcp.session.id = "a3f8..."
  │     ├── event: stage.parseInput
  │     ├── event: stage.findTool
  │     ├── event: stage.validateInput
  │     │
  │     ├── Tool Span: "tool get_weather"
  │     │     ├── mcp.component.type = "tool"
  │     │     ├── enduser.id = "client-42"
  │     │     ├── event: stage.execute.start
  │     │     ├── event: stage.execute.done
  │     │
  │     ├── event: stage.validateOutput
  │     └── event: stage.finalize
  │
  └── event: stage.finalize
```

A span shows the start of a long text, with its full length behind it: up to 200 characters of its own name, 4,000 of the name or URI of a tool, prompt or resource and of an error's message and stack, and 32,768 of another attribute that the instrumentation sets. What your code sets with `this.telemetry` stays as it is, except for the errors it records.

## Fine-Grained Control

```typescript
observability: {
  tracing: {
    httpSpans: true,           // HTTP request spans
    executionSpans: true,      // Tool/resource/prompt/agent spans
    fetchSpans: true,          // Outbound ctx.fetch() spans
    flowStageEvents: true,     // Add stage events (e.g. stage.execute.start) on the parent span
    transportSpans: true,      // SSE/HTTP transport spans
    authSpans: true,           // An `auth session:verify` span per HTTP request, with frontmcp.auth.result
    oauthSpans: true,          // OAuth flow spans
    elicitationSpans: true,    // Elicitation spans
    hookSpans: false,          // Emit a NEW child span per hook (verbose; default off)
    startupReport: true,       // Emit a frontmcp.startup span once the server is ready
  },
}
```

- A failed call ends its spans with status ERROR and the message the client sees in production, and an `exception` event of the error's code (`PUBLIC_ERROR`), the error `this.fail()` was given included. A plain `Error` (thrown by a hook, say) is recorded as the client receives it: the masked `Internal FrontMCP error. Please contact support with error ID: err_…` message and `SERVER_ERROR`; the request log's `error` is `{ type: 'GenericServerError', message, code: 'SERVER_ERROR', error_id }` with the error ID the client and the server's error log carry.
- ES-module projects (`"type": "module"`) record the same: the SDK's ESM build loads observability's CommonJS build, which brings a second copy of the SDK classes, and `McpError`, `PublicMcpError`, `InternalMcpError`, `FlowControl`, `DynamicPlugin`, `GuardError` and `AuthorityDeniedError` recognise the other copy's instances by a process-wide brand (`instanceof` works across copies; an error keeps one error ID whichever copy converts it). In 1.9.3 an ES-module project recorded every failure as `GenericServerError` with an error ID the client never saw.
- A request's trace comes from its `traceparent` header, else from a `traceparent` in the JSON-RPC request's `params._meta` (the only carrier over stdio), else `x-frontmcp-trace-id`; without any, the server starts a new trace.
- `this.fetch()` in a tool sends a `traceparent` naming its `GET` client span (or, with `fetchSpans: false`, the running span) as the parent, so the service called nests under it. A `traceparent` you set yourself is kept.
- The client span's `url.full` names the scheme, host, path and query names of the request, with `REDACTED` in place of each query value and of a user name and password (`https://api.example.com/items?cursor=REDACTED`), and no fragment. When the request fails, the spans of the call leave those values out of their status and `exception` event too.
- With `NODE_ENV=development` and no TracerProvider registered, FrontMCP registers one that prints each span to the console.
- `authSpans` records how each HTTP request authenticated: an `auth session:verify` span inside its `POST /` span, with `frontmcp.auth.result` set to `authorized`, `anonymous`, `unauthorized`, `forbidden` or `error`. Up to 1.11.2 it recorded nothing.

### `flowStageEvents` vs `hookSpans` — what's the difference?

- `flowStageEvents: true` (default) — the plugin's hooks attach **events** (`addEvent('stage.execute.start')`, etc.) onto the existing parent span (e.g. the tool span). One span per request stage; many events per span. Cheap, easy to read.
- `hookSpans: true` (default off) — the plugin emits a **separate child span** (`hook <stage>`, with `frontmcp.hook.owner`) for each hook a plugin, app or entry runs, inside its flow's span. Produces a much deeper, noisier trace and is intended for low-level debugging of the SDK pipeline itself. Most users should leave this off.

In other words: events live inside an existing span; hook spans add their own spans to the tree.

## Local Development

### otel-desktop-viewer

```bash
brew install ymtdzzz/tap/otel-desktop-viewer
otel-desktop-viewer  # UI at :8000, OTLP on :4317
```

### Jaeger

```bash
docker run -d --name jaeger \
  -p 16686:16686 -p 4317:4317 -p 4318:4318 \
  jaegertracing/all-in-one:latest
# UI at http://localhost:16686
```

## Examples

| Example                                                                 | Level        | Description                                                                                            |
| ----------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------ |
| [`basic-tracing`](../examples/tracing-setup/basic-tracing.md)           | Basic        | Enable auto-tracing and see spans printed to your terminal.                                            |
| [`production-tracing`](../examples/tracing-setup/production-tracing.md) | Intermediate | Full production observability — traces to OTLP, structured logs to stdout, per-request log collection. |

> See all examples in [`examples/tracing-setup/`](../examples/tracing-setup/)

## Reference

- [Observability Guide](https://frontmcp.dev/reference/server/observability)
- Related skills: `frontmcp-config`, `frontmcp-deployment`
