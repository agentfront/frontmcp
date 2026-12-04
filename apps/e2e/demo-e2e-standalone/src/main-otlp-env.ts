import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ParentApp } from './apps/parent';

const port = parseInt(process.env['PORT'] ?? '3104', 10);
const exportFromEnv = process.env['TRACING_EXPORT_FROM_ENV'];

/**
 * E2E server with tracing on and no TracerProvider registered, for `OTEL_EXPORTER_OTLP_ENDPOINT`;
 * `TRACING_EXPORT_FROM_ENV` sets `observability.tracing.exportFromEnv`.
 */
@FrontMcp({
  info: { name: 'Demo E2E OTLP Env', version: '0.1.0' },
  apps: [ParentApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  observability: {
    tracing: {
      startupReport: false,
      ...(exportFromEnv === 'true' || exportFromEnv === 'false' ? { exportFromEnv: exportFromEnv === 'true' } : {}),
    },
  },
})
export default class Server {}
