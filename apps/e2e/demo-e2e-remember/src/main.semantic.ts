import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { SemanticApp } from './apps/semantic';

const port = parseInt(process.env['PORT'] ?? '3118', 10);

@FrontMcp({
  info: { name: 'Demo E2E Remember Semantic', version: '0.1.0' },
  apps: [SemanticApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
