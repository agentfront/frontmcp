/**
 * A server that writes `auth: { mode: 'public' }`: it starts in production too.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { SecureApp } from './apps/secure';

const port = parseInt(process.env['PORT'] ?? '50700', 10);

@FrontMcp({
  info: { name: 'Demo E2E Secure Defaults', version: '0.1.0' },
  apps: [SecureApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
})
export default class Server {}
