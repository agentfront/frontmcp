---
name: health-readiness-endpoints
description: Configure /healthz and /readyz endpoints with custom probes, runtime-aware readiness, and dependency health checks
---

# Health & Readiness Endpoints

FrontMCP provides Kubernetes-style `/healthz` (liveness) and `/readyz` (readiness) endpoints with automatic dependency probing, catalog introspection, and runtime-aware behavior.

## Runtime Availability

| Runtime                    | `/healthz` | `/readyz` | Notes                              |
| -------------------------- | ---------- | --------- | ---------------------------------- |
| Node.js / Bun / Deno       | yes        | yes       | Full support                       |
| Edge / Cloudflare / Vercel | yes        | no        | No persistent connections to probe |
| CLI                        | yes        | no        | No HTTP server in stdio mode       |
| Browser                    | yes        | yes       | Full support                       |

## Default Behavior

Health endpoints are **enabled by default** with zero configuration:

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  // health endpoints are auto-registered:
  // GET /healthz  -> liveness probe
  // GET /readyz   -> readiness probe (Node.js, Bun, Deno, Browser)
  // GET /health   -> legacy alias for /healthz
})
export default class Server {}
```

## Endpoint Responses

### `/healthz` (Liveness)

Lightweight, no I/O. Returns server info and uptime, and `runtime` when `health.includeDetails` is on (the default
outside production).

```json
{
  "status": "ok",
  "server": { "name": "my-server", "version": "1.0.0" },
  "runtime": { "platform": "linux", "runtime": "node", "deployment": "standalone", "env": "development" },
  "uptime": 3600.5
}
```

- **HTTP 200**: Server process is alive
- **HTTP 503**: Server is in a degraded state

### `/readyz` (Readiness)

Deep check: probes all registered dependencies, returns catalog hash and registry counts. Requests that come while the
probes run get the answer of that run.

```json
{
  "status": "ready",
  "totalLatencyMs": 45,
  "catalog": {
    "toolsHash": "a1b2c3d4e5f6...",
    "toolCount": 12,
    "resourceCount": 3,
    "promptCount": 2,
    "skillCount": 1,
    "agentCount": 0
  },
  "probes": {
    "session-store": { "status": "healthy", "latencyMs": 12 },
    "remote:payment-svc": { "status": "healthy", "latencyMs": 25 }
  }
}
```

- **HTTP 200**: All probes pass (`status: "ready"`)
- **HTTP 503**: At least one probe unhealthy (`status: "not_ready"`)

## Auto-Discovered Probes

The health service automatically registers probes for:

- **Session store** (Redis/Upstash) via `TransportService.pingSessionStore()`
- **Remote MCP apps** via the existing `HealthCheckManager` background checks. Until the first check completes the probe is `degraded` (`state: unknown`), so `/readyz` stays 200; a remote that fails 3 checks in a row is `unhealthy` and gives 503. A tool call that the remote answers with an HTTP `5xx` counts as a failed check, and one without an answer (a timeout, a lost connection) starts a check at once; a call the remote refuses does not count.
- **Checks plugins register** with `scope.registerHealthProbe({ name, check })`, while the server starts (from a provider factory) or at any time after it (see `create-plugin-hooks`). Each `/readyz` runs the checks registered by the time it starts; the function `registerHealthProbe` returns removes its check. Up to 1.11.0 the health service only ran the checks registered by the time the scope was ready. `@frontmcp/plugin-skilled-openapi` registers `skilled-openapi`: `healthy` with `details: { state: 'loaded', bundleId, bundleVersion }` once its bundle is loaded, and `unhealthy` (503) with `error: 'no skill bundle is loaded: <reason>'` and `details: { state: 'failed', lastSync }` while loading failed and no bundle is loaded. While a loaded bundle serves and the last sync was refused (a pulled or pushed bundle failed its signature or checks, or is older) or a pull failed, it is `degraded` (still 200) with `details: { state: 'stale', bundleId, bundleVersion, lastSync: { status: 'refused' | 'failed', reason, at, ... } }`; up to 1.11.0 it stayed `healthy`. `lastSync.cacheFallback: true` says a start serves the cached bundle in place of the one it pulled: the pull failed, or the pulled bundle was refused or older than the cached one. A pull that failed on its token has `lastSync.tokenFailure`, the check that refused it (`expired`, `wrong_issuer`, `wrong_audience`, `unknown_key`, `bad_signature`, ...) or `jwks_unavailable`; `error` and the tools' answers don't name it. The check waits for the first load.
- **Workers**: each `@Worker` provider the server started adds `worker:<name>` (see `create-worker`). It is `healthy` while `run()` is running (`details.state: 'running'`) or another process holds the worker's lease (`'standby'`), `degraded` while the server waits to run it again after it returned or threw (`'restarting'`), and `unhealthy` (503) once a `restart: false` worker ended on an error (`'stopped'`). `details` also hold `restarts` and `lastError`, and `error` repeats `lastError` when the status is not `healthy`.
- **Duties**: each `@Duty` provider the server started adds `duty:<name>` (see `create-duty`). It is `healthy` with `details: { holdsLease }` (whether this process holds the duty's lease), and `unhealthy` (503) with `error: 'the lease store cannot be opened: <cause>'` while its lease store cannot be opened; each lease check tries again, and the duty runs once it opens.

The fetch handler (Workers, Vercel Edge, Deno) honours the same `health` settings (`healthzPath`, `readyzPath`, `readyz.enabled`, `enabled: false` gives 404 on `/healthz` and `/readyz` and keeps `/health`, and `keepLegacyRoute: false` turns `/health` off too).

## Custom Probes

Add your own dependency checks via the `health.probes` config:

```typescript
@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MyApp],
  redis: { host: 'localhost' },
  health: {
    probes: [
      {
        name: 'postgres',
        async check() {
          const start = Date.now();
          await pool.query('SELECT 1');
          return { status: 'healthy', latencyMs: Date.now() - start };
        },
      },
      {
        name: 'external-api',
        async check() {
          const res = await fetch('https://api.example.com/ping');
          return { status: res.ok ? 'healthy' : 'unhealthy' };
        },
      },
    ],
  },
})
```

## Configuration Options

```typescript
health: {
  enabled: true,              // default: true
  healthzPath: '/healthz',    // default: '/healthz'
  readyzPath: '/readyz',      // default: '/readyz'
  includeDetails: false,      // default: true in dev, false in production
  readyz: {
    enabled: true,            // auto-determined by runtime when omitted
    timeoutMs: 5000,          // per-probe timeout, default: 5000
  },
  probes: [],                 // custom user-defined probes
}
```

### Probe Result Shape

Each probe must return:

```typescript
interface HealthProbeResult {
  status: 'healthy' | 'degraded' | 'unhealthy';
  latencyMs?: number;
  details?: Record<string, unknown>;
  error?: string;
}
```

## Production Recommendations

- [ ] Set `includeDetails: false` in production to avoid leaking infrastructure topology
- [ ] Set `readyz.timeoutMs` to a value lower than your orchestrator's probe timeout
- [ ] Add custom probes for all external dependencies (databases, APIs, queues)
- [ ] Use the `toolsHash` from `/readyz` to detect config drift across instances
- [ ] Point Kubernetes liveness probe at `/healthz` and readiness probe at `/readyz`
- [ ] Point load balancer health checks at `/health` or `/healthz`

## Kubernetes Example

```yaml
livenessProbe:
  httpGet:
    path: /healthz
    port: 3001
  initialDelaySeconds: 5
  periodSeconds: 10
readinessProbe:
  httpGet:
    path: /readyz
    port: 3001
  initialDelaySeconds: 10
  periodSeconds: 15
  timeoutSeconds: 5
```

## Docker Example

```dockerfile
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:3001/healthz || exit 1
```

## Disabling Health Endpoints

```typescript
@FrontMcp({
  health: { enabled: false },
})
```

`/healthz` and `/readyz` then answer 404, and the legacy `GET /health` keeps answering `{ status: 'ok' }` without running any probe (BC2-021). `health: { enabled: false, keepLegacyRoute: false }` turns `/health` off too, as 1.x did.

## Examples

| Example                                                                              | Level        | Description                                                                                |
| ------------------------------------------------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------ |
| [`basic-health-setup`](../examples/health-readiness-endpoints/basic-health-setup.md) | Basic        | Default health endpoints with Redis session store, showing /healthz and /readyz responses. |
| [`custom-probes`](../examples/health-readiness-endpoints/custom-probes.md)           | Intermediate | Custom database and API probes with Kubernetes deployment configuration.                   |

## Reference

- [Health Checks Documentation](https://frontmcp.dev/reference/deployment/health-and-metrics)
- Related skills: `frontmcp-observability`, `frontmcp-deployment`, `frontmcp-config`
