import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { TransportTestApp } from './apps/transport-test';

/** A server that holds two sessions at most, legacy SSE streams included. */
@FrontMcp({
  info: { name: 'Demo E2E Session Limits', version: '0.1.0' },
  apps: [TransportTestApp],
  logging: { level: LogLevel.Warn },
  http: { port: parseInt(process.env['PORT'] ?? '3102', 10) },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: {
    protocol: { json: true, legacy: true, strictSession: false },
    sessions: { maxSessions: 2 },
  },
})
export default class Server {}
