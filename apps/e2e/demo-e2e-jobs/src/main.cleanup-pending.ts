/**
 * Jobs server whose runs live in the SQLite file `JOBS_SQLITE_PATH`, shared by each instance the test starts after
 * killing the one before: a run's owed cleanup outlives the server that was running it.
 */
import * as os from 'node:os';

import { FrontMcp, LogLevel } from '@frontmcp/sdk';
import { pathJoin } from '@frontmcp/utils';

import { CleanupPendingApp } from './apps/cleanup-pending';

const DEFAULT_PORT = 3127;
const parsedPort = Number.parseInt(process.env['PORT'] ?? '', 10);
const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535 ? parsedPort : DEFAULT_PORT;
const sqlitePath = process.env['JOBS_SQLITE_PATH'] ?? pathJoin(os.tmpdir(), 'frontmcp-cleanup-pending.sqlite');

@FrontMcp({
  info: { name: 'Demo E2E Cleanup Pending', version: '0.1.0' },
  apps: [CleanupPendingApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  sqlite: { path: sqlitePath },
  jobs: { enabled: true },
})
export default class Server {}
