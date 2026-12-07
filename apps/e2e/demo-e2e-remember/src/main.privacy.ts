import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { PrivacyApp } from './apps/privacy';

const port = parseInt(process.env['PORT'] ?? '3117', 10);

@FrontMcp({
  info: { name: 'Demo E2E Remember Privacy', version: '0.1.0' },
  apps: [PrivacyApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
