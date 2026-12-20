import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { GuardApp } from './apps/guard';

const port = parseInt(process.env['PORT'] ?? '50343', 10);
const countByIp = process.env['UNAUTHENTICATED_IP'] === '1';

@FrontMcp({
  info: { name: 'Demo E2E Guard Unauthenticated', version: '0.1.0' },
  apps: [GuardApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'local' },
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
