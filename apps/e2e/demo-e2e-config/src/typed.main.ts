import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { TypedConfigApp } from './apps/typed';

const port = parseInt(process.env['PORT'] ?? '3119', 10);

/** A ConfigPlugin with a schema whose number and boolean fields come from the environment and `.env`. */
@FrontMcp({
  info: { name: 'Demo E2E Config Typed', version: '0.1.0' },
  apps: [TypedConfigApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
