import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { AnonymousRouteApp } from './apps/anonymous-route';

const port = parseInt(process.env['PORT'] ?? '50344', 10);
const countByIp = process.env['UNAUTHENTICATED_IP'] === '1';

@FrontMcp({
  info: { name: 'Demo E2E Guard Anonymous Route', version: '0.1.0' },
  apps: [AnonymousRouteApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  throttle: {
    enabled: true,
    global: {
      maxRequests: 3,
      windowMs: 60_000,
      partitionBy: 'userId',
      ...(countByIp && { unauthenticated: 'ip' as const }),
    },
  },
})
export default class Server {}
