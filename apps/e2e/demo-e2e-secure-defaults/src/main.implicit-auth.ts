/**
 * A server with no `auth`: it starts in development and refuses to start in production.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { SecureApp } from './apps/secure';

const port = parseInt(process.env['PORT'] ?? '50701', 10);

@FrontMcp({
  info: { name: 'Demo E2E Implicit Auth', version: '0.1.0' },
  apps: [SecureApp],
  logging: { level: LogLevel.Warn },
  http: { port },
})
export default class Server {}
