import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { PrecedenceApp } from './apps/precedence';

const port = parseInt(process.env['PORT'] ?? '3119', 10);

/** A ConfigPlugin without a schema, whose .env and environment both set APP_NAME in the e2e spec. */
@FrontMcp({
  info: { name: 'Demo E2E Config Precedence', version: '0.1.0' },
  apps: [PrecedenceApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
