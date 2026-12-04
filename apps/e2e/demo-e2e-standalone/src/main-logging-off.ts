import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ParentApp } from './apps/parent';

const port = parseInt(process.env['PORT'] ?? '3104', 10);

/** E2E server with logging off: it prints nothing, the line saying where it listens included. */
@FrontMcp({
  info: { name: 'Demo E2E Logging Off', version: '0.1.0' },
  apps: [ParentApp],
  logging: { level: LogLevel.Off },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
})
export default class Server {}
