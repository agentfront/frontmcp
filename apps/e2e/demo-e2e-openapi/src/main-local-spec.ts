import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { LocalSpecApp } from './apps/local-spec';

const port = parseInt(process.env['PORT'] ?? '3124', 10);

@FrontMcp({
  info: { name: 'Demo E2E OpenAPI Local Spec', version: '0.1.0' },
  apps: [LocalSpecApp],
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
})
export default class Server {}
