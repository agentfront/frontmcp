import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { GuardApp } from './apps/guard';

const port = parseInt(process.env['PORT'] ?? '50342', 10);

// The top-level `redis` shape, which `throttle.storage` does not read: none of its keys is a StorageConfig key, so the
// server refuses to start (BC2-016). `THROTTLE_STORAGE_SHAPE=config` uses the StorageConfig shape instead.
const misshapenStorage = { provider: 'redis', host: 'localhost' } as never;
const storage = process.env['THROTTLE_STORAGE_SHAPE'] === 'config' ? { type: 'memory' as const } : misshapenStorage;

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
  throttle: {
    enabled: true,
    storage,
    global: { maxRequests: 200, windowMs: 10_000, partitionBy: 'global' },
  },
})
export default class Server {}
