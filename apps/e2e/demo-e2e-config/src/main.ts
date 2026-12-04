import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ConfigApp } from './apps/config';

const port = parseInt(process.env['PORT'] ?? '3119', 10);

@FrontMcp({
  info: { name: 'Demo E2E Config', version: '0.1.0', description: 'Reads configuration from the environment.' },
  apps: [ConfigApp],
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
