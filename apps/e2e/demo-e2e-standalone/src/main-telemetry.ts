import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { TelemetryFixesApp } from './apps/telemetry-fixes';

const port = parseInt(process.env['PORT'] ?? '3104', 10);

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
  metrics: { enabled: true, auth: process.env['FRONTMCP_METRICS_TOKEN'] ? 'token' : 'public' },
})
export default class Server {}
