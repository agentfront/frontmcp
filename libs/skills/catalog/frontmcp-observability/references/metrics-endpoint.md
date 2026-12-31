---
name: metrics-endpoint
description: Configure the off-by-default /metrics endpoint that exposes process metrics and framework counters in Prometheus text format
---

# /metrics Endpoint (issue #397)

Expose process metrics (CPU, RSS, heap, event-loop lag) and every framework counter (`frontmcp_skills_*_total`, plus any counter emitted via `createCounter()`) as a Prometheus scrape endpoint on the same HTTP listener as `/healthz`. The endpoint is **OFF by default** — turn it on with `metrics: { enabled: true, auth }`: `auth` is required whenever the endpoint is on.

## When to use

- Cluster operators want a `/metrics` URL for Prometheus / Grafana Agent / OpenTelemetry Collector to scrape.
- Kubernetes HPA / Vercel autoscaling needs a pull endpoint instead of an OTel push pipeline.
- On-call engineers need `curl :PORT/metrics | grep event_loop` without installing cluster-side tooling first.
- The host wants both push (via OTel `MeterProvider`) and pull (this endpoint) — they read from the same in-memory counter store, so values stay consistent.

## Enable

```typescript
import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  metrics: { enabled: true, auth: 'public' }, // or 'token' (FRONTMCP_METRICS_TOKEN) / { token }
})
class Server {}
```

Without `auth` the server does not start: `MetricsAuthRequiredError` (`METRICS_AUTH_REQUIRED`) names `metrics.auth` and its values.

Then scrape: `curl http://localhost:3000/metrics` (the default port is `PORT`, else 3000) — Content-Type is the canonical Prometheus `text/plain; version=0.0.4; charset=utf-8`.

`FrontMcpInstance.createFetchHandler(config)` (the Web-standard `(Request) => Response` handler) answers `GET /metrics` too — same body, auth and headers as the Express listener (it needs `@frontmcp/observability` installed, like the Express endpoint).

On Cloudflare Workers `require()` cannot reach bundled modules, so `frontmcp build --target cloudflare` imports `@frontmcp/observability` in the generated worker entry and registers it with `registerOptionalModule()` whenever the `@FrontMcp` source names `metrics` or `observability` and the package is installed, env-gated blocks included (the build warns when the config enables them and the package is missing). Process gauges the runtime does not implement (CPU, event-loop lag, handles) are omitted instead of failing the scrape.

### On a Worker with `createEdgeMcp()`

`createEdgeMcp()` serves the endpoint too, since 2.0, with the same auth and the same startup checks. A Worker that `frontmcp build --target cloudflare` builds hands `@frontmcp/observability` over by itself. An entry of your own has to do it; without it the Worker refuses to start with `MetricsObservabilityMissingError`:

```typescript
import { createEdgeMcp } from '@frontmcp/edge';
import * as observability from '@frontmcp/observability';
import { registerOptionalModule } from '@frontmcp/sdk';

registerOptionalModule('@frontmcp/observability', observability);

export default createEdgeMcp({
  info: { name: 'my-worker', version: '1.0.0' },
  apps: [MyApp],
  auth: { mode: 'public' },
  metrics: { enabled: true, auth: 'token' }, // npx wrangler secret put FRONTMCP_METRICS_TOKEN
});
```

**On every Worker, the numbers are those of one isolate.** Cloudflare runs a Worker in many isolates at once and ends them when it likes. Each isolate counts its own requests from zero, and a scrape is answered by whichever isolate gets it, so two scrapes can show different numbers, and neither is the total. The calls of a session (`sessions: {}`) are counted in the isolate of its Durable Object. For totals, send traces or logs over OTLP and count them in the backend (see `tracing-setup` and `structured-logging`).

## Configuration

```typescript
@FrontMcp({
  metrics: {
    enabled: true,                       // default: false
    path: '/metrics',                    // default: '/metrics'
    format: 'prometheus',                // 'prometheus' | 'json'
    auth: 'token',                       // required: 'public' | 'token' | { token: string }
    tokenEnv: 'FRONTMCP_METRICS_TOKEN',  // env var read at startup when auth: 'token'
    include: ['process', 'skills'],      // optional category filter
    process: {
      eventLoopLag: true,                // mean + p99 event-loop lag gauge
      fdCount: true,                     // Linux /proc/self/fd count
      activeHandles: true,               // libuv handle / request counts
    },
  },
})
```

## What gets emitted

| Category           | Examples                                                                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Process gauges     | `frontmcp_process_resident_memory_bytes`, `frontmcp_process_heap_bytes`, `frontmcp_process_uptime_seconds`, `frontmcp_process_cpu_seconds_total{mode}`                                                                                |
| Node.js gauges     | `frontmcp_nodejs_eventloop_lag_seconds{quantile}`, `frontmcp_nodejs_active_handles`, `frontmcp_nodejs_active_requests`, `frontmcp_nodejs_open_fds` (Linux only)                                                                       |
| Framework counters | `frontmcp_skills_bundle_pulls_total`, `frontmcp_skills_signature_*_total`, `frontmcp_skills_replay_*_total`, `frontmcp_skills_audit_*_total`                                                                                          |
| Built-in counters  | `frontmcp_http_requests_total{transport, status}`, `frontmcp_session_opened_total{transport}`, `frontmcp_tool_calls_total{tool, client, outcome}`, `frontmcp_tool_errors_total{tool, code}`, `frontmcp_auth_rejections_total{status}` |
| Answer cost        | `frontmcp_tool_answer_bytes_total`, `frontmcp_tool_answer_estimated_tokens_total`, `frontmcp_tool_answer_duplicated_bytes_total`, each `{tool, client}`                                                                               |
| Event-loop stalls  | `frontmcp_event_loop_stall_seconds_total{cause, entry}` with `observability.stalls` on (see `stall-detection`), served under the `process` category                                                                                   |
| Custom counters    | Anything emitted via `createCounter('my_total').inc()` from `@frontmcp/observability`                                                                                                                                                 |

### Built-in counters

FrontMCP counts its own traffic, since 2.0. Every label has a bounded set of values: a registered tool's full name, the client platform, an error code, a transport, an HTTP status. No user id, session id or tool argument is ever a label.

| Counter                          | Labels                      | Counts                                                                                                                                    | Category   |
| -------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| `frontmcp_http_requests_total`   | `transport`, `status`       | Requests to the MCP endpoint, by transport (`streamable-http`, `mcp-20260728`, `legacy-sse`, ..., `unknown`) and the HTTP status answered | `http`     |
| `frontmcp_session_opened_total`  | `transport`                 | MCP sessions opened on this instance, a session restored from the session store included; a stateless transport opens none                | `sessions` |
| `frontmcp_tool_calls_total`      | `tool`, `client`, `outcome` | Tool calls from clients, `outcome` `ok` or `error` (a thrown error, `this.fail()`, an `isError` result, or an output off its schema)      | `tools`    |
| `frontmcp_tool_errors_total`     | `tool`, `code`              | The failed ones, by the code the client gets (`INVALID_INPUT`, `INVALID_OUTPUT`, a `ToolError`'s own code, ...); see below for `OTHER`    | `tools`    |
| `frontmcp_auth_rejections_total` | `status`                    | Requests to the MCP endpoint refused with 401 or 403                                                                                      | `auth`     |

A call to a tool no app has is answered before the tool is known, so it is counted by `frontmcp_http_requests_total` only. A request refused with an error counts the status of that refusal (a 401 also in `frontmcp_auth_rejections_total`). A call that answers `input_required` is not counted: its retry with the client's input is. `frontmcp_tool_errors_total` keeps up to 20 codes per tool; a later new code, or one that is not a short identifier (a remote tool's `_meta.code` can be anything), counts as `OTHER`. As for the answer cost, calls a tool makes with `this.callTool()` are not counted, and `client` is the detected platform. Each counter is kept while `metrics.enabled` is `true` and `include` is unset, empty or names its category. The tool counters are kept in the `countCall` stage of `tools:call-tool`, the HTTP and auth counters in the `metrics` stage of `http:request`.

```text
frontmcp_http_requests_total{status="200",transport="streamable-http"} 42
frontmcp_tool_calls_total{client="claude",outcome="error",tool="reports:big-report"} 1
frontmcp_tool_errors_total{code="INVALID_INPUT",tool="reports:big-report"} 1
```

### Answer cost

Each `tools/call` answer a client receives adds to three counters, labelled `tool` (the tool's full name, `reports:big-report`) and `client`:

- `frontmcp_tool_answer_bytes_total`: UTF-8 bytes of the answer as JSON (`content`, `structuredContent` and `_meta`), as sent after the answer budget and the client profile.
- `frontmcp_tool_answer_estimated_tokens_total`: those bytes / 4, rounded up per answer. A rough estimate that fits English text and JSON; a tokenizer gives other numbers.
- `frontmcp_tool_answer_duplicated_bytes_total`: bytes of text content that is exactly the JSON of `structuredContent`, so sent twice. A client profile with `structured: 'only'` or `'text'` removes them (see the client profiles reference in `frontmcp-config`).

`client` is the platform detected from the client's `clientInfo` (`codex`, `claude-code`, `claude`, `openai`, `cursor`, `generic-mcp`, …, `unknown`), never the raw name, so a client cannot create new label values. Answers a tool gets from `this.callTool()` are not counted. The counters are kept only while `metrics.enabled` is `true` and `include` is unset, empty or names `tools`.

```text
frontmcp_tool_answer_bytes_total{client="codex",tool="reports:big-report"} 65912
frontmcp_tool_answer_estimated_tokens_total{client="codex",tool="reports:big-report"} 16478
frontmcp_tool_answer_duplicated_bytes_total{client="codex",tool="reports:big-report"} 0
```

The counting runs in the `meterAnswer` stage of `tools:call-tool`, which a plugin can hook.

A gauge the runtime cannot measure is left out rather than reported as `0`: a Cloudflare Worker, which has no process, serves none of the process gauges. Up to 1.9.2 a Worker listed five `frontmcp_process_*` gauges, all `0`.

## Token auth

```typescript
metrics: {
  enabled: true,
  auth: 'token',
  tokenEnv: 'FRONTMCP_METRICS_TOKEN',
}
```

Fails fast at startup with `MetricsTokenNotConfiguredError` when the env var is unset — a token-gated endpoint never silently downgrades to public.

| Request                           | Status |
| --------------------------------- | ------ |
| no `Authorization` header         | 401    |
| `Authorization: Bearer <wrong>`   | 403    |
| `Authorization: Bearer <correct>` | 200    |

## Off-by-default rationale

Process metrics, framework counter names, and tool vocabularies can hint at deployment scale and feature usage (e.g. `frontmcp_skills_signature_failures_total` reveals a signing infra exists). Recommendations:

- **Internet-exposed deployments**: use `auth: 'token'` or terminate at a sidecar/ingress with a network ACL.
- **Cluster-local deployments**: `auth: 'public'` matches the Prometheus / Kubernetes convention.

## Add custom counters

```typescript
import { createCounter } from '@frontmcp/observability';

const cacheHits = createCounter('my_cache_hits_total', 'Cache hits by tier');

// In a tool / provider:
cacheHits.inc(1, { tier: 'l1' });
```

The next scrape will include:

```text
# TYPE my_cache_hits_total counter
my_cache_hits_total{tier="l1"} 1
```

Keep label values bounded (status codes, enum members, tool names) — unbounded values blow up the timeseries count.

## Path conflict guard

`metrics.path` MUST NOT collide with MCP transport paths (`/mcp`, `/sse`, `/messages`). The service constructor throws `MetricsPathConflictError` at startup if it detects an overlap. `createFetchHandler()` and `createEdgeMcp()` also throw `MetricsPathConflictError` when `metrics.path` equals its MCP entry path (`http.entryPath`, `/` when unset), since the metrics route would otherwise answer the MCP `GET` that opens the event stream, or when it sits at or under the path of a `splitByApp` or `standalone` app (`<entryPath>/<appId>`), such as `/metrics` with an app whose id is `metrics`.

## Common Patterns

| Pattern           | Correct                                                                         | Incorrect                                                     | Why                                                                                                           |
| ----------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Enable endpoint   | `metrics: { enabled: true, auth: 'token' }`                                     | Omit `metrics:` and hope it's on                              | The endpoint is opt-in; default is OFF for security                                                           |
| Internet exposure | `metrics: { enabled: true, auth: 'token', tokenEnv: 'FRONTMCP_METRICS_TOKEN' }` | `metrics: { enabled: true, auth: 'public' }` on a public host | `auth: 'public'` is for cluster-local convention only                                                         |
| Custom counters   | `createCounter('foo_total').inc(1, { status: 'ok' })`                           | `prom-client` `new Counter({...})`                            | The framework reads from `@frontmcp/observability`'s in-memory store; only `createCounter()` flows through it |
| Label cardinality | `{ status: 'ok' \| 'error' }`                                                   | `{ user_id: '<jwt-sub>' }`                                    | Unbounded label values blow up the timeseries count                                                           |

## Verification Checklist

### Configuration

- [ ] `metrics: { enabled: true, auth }` is set in `@FrontMcp({ ... })`
- [ ] For internet-exposed deployments, `auth: 'token'` + `tokenEnv` are set AND the env var is exported in the deployment
- [ ] `metrics.path` does NOT start with `/mcp`, `/sse`, or `/messages`
- [ ] If using `include[]`, every category name is from the enum (`process` | `tools` | `resources` | `http` | `storage` | `skills` | `auth` | `sessions` | `events`). FrontMCP counts the `skills` counters, the `tools` answer-cost counters and the `events` counters (`frontmcp_events_*`; up to 1.12.0 no category covered them, so `include` dropped them) itself (no request, error or duration counters), so `http` and the rest match the counters you create with their prefixes (`frontmcp_http_`, …)

### Runtime

- [ ] `curl http://<host>:<port>/metrics` returns 200 with Content-Type `text/plain; version=0.0.4; charset=utf-8`
- [ ] On Node, output contains at least one `frontmcp_process_*` gauge (proves the process-stats collector ran; a Cloudflare Worker serves none)
- [ ] Output contains every `frontmcp_skills_*_total` counter incremented since startup
- [ ] After a `tools/call`, output contains `frontmcp_tool_answer_bytes_total{client="…",tool="…"}` (unless `include` leaves `tools` out)
- [ ] When `auth: 'token'`, requests without `Authorization: Bearer …` return 401 and wrong tokens return 403
- [ ] Default `@FrontMcp({})` (no `metrics:` key) → `GET /metrics` returns 404 (route was never registered)

## Troubleshooting

| Problem                                                 | Cause                                                                                                          | Solution                                                                                             |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `GET /metrics` returns 404                              | `metrics.enabled` is `false` (default)                                                                         | Set `metrics: { enabled: true, auth: 'token' }`                                                      |
| Server throws `MetricsAuthRequiredError` at boot        | `metrics.enabled` is `true` and `metrics.auth` is not set                                                      | Set `auth` to `'token'`, `{ token: '...' }` or `'public'`                                            |
| Server throws `MetricsTokenNotConfiguredError` at boot  | `auth: 'token'` set but the env var is empty                                                                   | Export the env var, or switch `auth` to `'public'` / `{ token: '...' }`                              |
| Server throws `MetricsPathConflictError` at boot        | `metrics.path` starts with `/mcp`, `/sse`, or `/messages`                                                      | Pick a non-MCP path like `/metrics` or `/internal/metrics`                                           |
| A Worker throws `MetricsObservabilityMissingError`      | `require()` cannot reach a package inside the bundle                                                           | Call `registerOptionalModule('@frontmcp/observability', observability)` in the entry (see above)     |
| A Worker's counters jump or start again at 0            | Another isolate answered the scrape                                                                            | Expected: count in the OTLP backend for totals                                                       |
| Custom `createCounter()` values missing from the scrape | Counter was created on a different `@frontmcp/observability` module instance (e.g. duplicated in node_modules) | Ensure single `@frontmcp/observability` install via `yarn dedupe` / `npm ls @frontmcp/observability` |
| OTel push pipeline and `/metrics` show different values | Counters created outside `createCounter()` (e.g. raw `prom-client`) bypass the in-memory store                 | Use `createCounter()` from `@frontmcp/observability` for everything; both paths read the same store  |

## Examples

| Example                                                                              | Level | Description                                                                  |
| ------------------------------------------------------------------------------------ | ----- | ---------------------------------------------------------------------------- |
| [`enable-metrics-endpoint`](../examples/metrics-endpoint/enable-metrics-endpoint.md) | Basic | Turn on the /metrics endpoint behind a bearer token and scrape it with curl. |

## Accessing This Skill

This skill is available over MCP under `skill://frontmcp-observability/SKILL.md` per SEP-2640. This reference page is served at `skill://frontmcp-observability/references/metrics-endpoint.md`.

## Reference

- Docs: https://frontmcp.dev/reference/deployment/health-and-metrics#metrics
- Issue tracker: https://github.com/agentfront/frontmcp/issues/397
- SDK exports: `MetricsService`, `registerMetricsRoutes`, `MetricsObservabilityMissingError` (`metrics.enabled` without `@frontmcp/observability` installed), `MetricsPathConflictError`, `MetricsTokenNotConfiguredError`
- Observability exports: `renderPrometheusExposition`, `renderJsonExposition`, `ProcessStatsCollector`, `PROMETHEUS_CONTENT_TYPE`, and `getCounterHelp()`: the description a counter was created with (`createCounter(name, description)`), which `/metrics` prints as its `# HELP` line
