/**
 * Jobs server for what a run keeps and what its caller sees: logs, progress, step results, timeouts. A workflow
 * that sets no `timeout` gets `jobs.defaultWorkflowTimeoutMs`, 1 s here. `register_workflow` and `update_workflow` are
 * served only when JOBS_ALLOW_DYNAMIC_REGISTRATION=true.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { RunRecordApp } from './apps/run-record';

const DEFAULT_PORT = 3126;
const parsedPort = Number.parseInt(process.env['PORT'] ?? '', 10);
const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535 ? parsedPort : DEFAULT_PORT;

@FrontMcp({
  info: { name: 'Demo E2E Job Run Record', version: '0.1.0' },
  apps: [RunRecordApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  jobs: {
    enabled: true,
    defaultWorkflowTimeoutMs: 1_000,
    allowDynamicRegistration: process.env['JOBS_ALLOW_DYNAMIC_REGISTRATION'] === 'true',
  },
})
export default class Server {}
