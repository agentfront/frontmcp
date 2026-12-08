import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { LongPrefixApp } from './apps/long-prefix';

const port = parseInt(process.env['PORT'] ?? '3120', 10);

@FrontMcp({
  info: { name: 'Demo E2E Remember Long Prefix', version: '0.1.0' },
  apps: [LongPrefixApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
