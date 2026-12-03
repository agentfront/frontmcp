import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { GuardApp } from './apps/guard';

const port = parseInt(process.env['PORT'] ?? '50342', 10);

// The top-level `redis` shape, which `throttle.storage` does not read: none of its keys is a StorageConfig key.
const misshapenStorage = { provider: 'redis', host: 'localhost' } as never;

@FrontMcp({
  info: { name: 'Demo E2E Guard Storage Keys', version: '0.1.0' },
  apps: [GuardApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'public',
    sessionTtl: 3600,
    anonymousScopes: ['anonymous'],
  },
  transport: {
    protocol: { json: true, legacy: true, strictSession: false },
  },
  future: { strictThrottleStorage: process.env['STRICT_THROTTLE_STORAGE'] === 'true' },
  throttle: {
    enabled: true,
    storage: misshapenStorage,
    global: { maxRequests: 200, windowMs: 10_000, partitionBy: 'global' },
  },
})
export default class Server {}
