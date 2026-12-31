import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { TransportTestApp } from './apps/transport-test';

const { PORT = '3102', EVENTS_FILE = 'events.sqlite', AWAY_REDIS_PORT = '1' } = process.env;

/** A server with limits on open bodies, events in a SQLite file, and a Redis session store that is not there. */
@FrontMcp({
  info: { name: 'Demo E2E Host Limits', version: '0.1.0' },
  apps: [TransportTestApp],
  logging: { level: LogLevel.Warn },
  http: {
    port: parseInt(PORT, 10),
    maxPendingBodies: 3,
    cors: {
      origin: (origin, callback) => {
        if (origin !== 'https://never.example.com') callback(null, true);
      },
    },
  },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: {
    protocol: { json: true, legacy: true, strictSession: false },
    eventStore: { enabled: true, provider: 'sqlite', sqlite: { path: EVENTS_FILE } },
    persistence: { redis: { provider: 'redis', host: '127.0.0.1', port: parseInt(AWAY_REDIS_PORT, 10) } },
  },
})
export default class Server {}
