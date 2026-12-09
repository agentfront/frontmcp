import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { MemoryApp } from './apps/memory';

const port = parseInt(process.env['PORT'] ?? '3116', 10);

@FrontMcp({
  info: { name: 'Demo E2E Remember', version: '0.1.0' },
  apps: [MemoryApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'public',
    sessionTtl: 3600,
    anonymousScopes: ['anonymous'],
    // The reopenEndedSessions spec starts this server with REMEMBER_E2E_REOPEN_ENDED=false
    ...(process.env['REMEMBER_E2E_REOPEN_ENDED'] === 'false' ? { reopenEndedSessions: false } : {}),
  },
  transport: {
    protocol: { json: true, legacy: true, strictSession: false },
  },
})
export default class Server {}
