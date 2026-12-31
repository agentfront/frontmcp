/**
 * Jobs server with one schedule, whose runs live in the SQLite file `JOBS_SQLITE_PATH`. `APP_ENDPOINT=1` gives its app
 * an endpoint of its own, and with it a schedule lease of its own.
 */
import * as os from 'node:os';

import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';
import { pathJoin } from '@frontmcp/utils';

import { RecordDeliveryJob } from './apps/triggers/jobs/record-delivery.job';
import { HeartbeatOnScheduleWorkflow } from './apps/triggers/workflows/schedule.workflows';

const DEFAULT_PORT = 3129;
const parsedPort = Number.parseInt(process.env['PORT'] ?? '', 10);
const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535 ? parsedPort : DEFAULT_PORT;
const sqlitePath = process.env['JOBS_SQLITE_PATH'] ?? pathJoin(os.tmpdir(), 'frontmcp-schedule-takeover.sqlite');

@App({
  id: 'heartbeats',
  name: 'Heartbeats',
  standalone: process.env['APP_ENDPOINT'] === '1',
  jobs: [RecordDeliveryJob],
  workflows: [HeartbeatOnScheduleWorkflow],
})
class HeartbeatsApp {}

@FrontMcp({
  info: { name: 'Demo E2E Schedule Takeover', version: '0.1.0' },
  apps: [HeartbeatsApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  sqlite: { path: sqlitePath },
  jobs: { enabled: true },
})
export default class Server {}
