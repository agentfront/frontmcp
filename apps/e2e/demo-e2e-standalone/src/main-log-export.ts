import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { LogExportApp } from './apps/log-export';

const port = parseInt(process.env['PORT'] ?? '3104', 10);

/** E2E server whose log lines go to the OTLP collector at `LOG_COLLECTOR` only. */
@FrontMcp({
  info: { name: 'Demo E2E Log Export', version: '0.1.0' },
  apps: [LogExportApp],
  logging: { level: LogLevel.Warn, enableConsole: false },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  observability: {
    tracing: false,
    logging: {
      sinks: [
        { type: 'otlp', endpoint: process.env['LOG_COLLECTOR'] ?? 'http://127.0.0.1:4318', flushIntervalMs: 100 },
      ],
    },
  },
})
export default class Server {}
