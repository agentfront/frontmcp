import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { TelemetryFixesApp } from './apps/telemetry-fixes';

const port = parseInt(process.env['PORT'] ?? '3104', 10);

/** `metrics.auth`: the token in `FRONTMCP_METRICS_TOKEN` when set, none with `METRICS_AUTH=unset`, else `'public'`. */
function metricsAuth() {
  if (process.env['METRICS_AUTH'] === 'unset') return {};
  return { auth: process.env['FRONTMCP_METRICS_TOKEN'] ? ('token' as const) : ('public' as const) };
}

/**
 * E2E server for tracing, the request's trace context, warnings at the default level and `/metrics`.
 * With `FRONTMCP_METRICS_TOKEN` set, `/metrics` asks for it as a bearer token.
 */
@FrontMcp({
  info: { name: 'Demo E2E Telemetry', version: '0.1.0' },
  apps: [TelemetryFixesApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
  observability: { tracing: { startupReport: false } },
  metrics: { enabled: true, ...metricsAuth() },
})
export default class Server {}
