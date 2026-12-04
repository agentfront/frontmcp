/**
 * Jobs server whose tool replaces the scope's own tools with `this.scope.tools.replaceAll()`.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ReplaceAllApp } from './apps/replace-all';

const DEFAULT_PORT = 3125;
const parsedPort = Number.parseInt(process.env['PORT'] ?? '', 10);
const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535 ? parsedPort : DEFAULT_PORT;

@FrontMcp({
  info: { name: 'Demo E2E Replace All', version: '0.1.0' },
  apps: [ReplaceAllApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  jobs: { enabled: true },
})
export default class Server {}
