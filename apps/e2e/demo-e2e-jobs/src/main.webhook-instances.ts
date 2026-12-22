/**
 * One instance of a server with webhook workflows, whose runs live in the SQLite file of `JOBS_SQLITE_PATH`: the e2e
 * starts two of them on one file.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { WebhooksApp } from './apps/triggers';

const DEFAULT_PORT = 3128;
const parsedPort = Number.parseInt(process.env['PORT'] ?? '', 10);
const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535 ? parsedPort : DEFAULT_PORT;
const sqlitePath = process.env['JOBS_SQLITE_PATH'];
if (!sqlitePath) throw new Error('JOBS_SQLITE_PATH must name the SQLite file the instances share');

@FrontMcp({
  info: { name: 'Demo E2E Webhook Instances', version: '0.1.0' },
  apps: [WebhooksApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  sqlite: { path: sqlitePath },
  jobs: { enabled: true },
})
export default class Server {}
