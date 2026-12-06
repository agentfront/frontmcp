import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { TaskCancelApp } from './apps/task-cancel';

const port = parseInt(process.env['PORT'] ?? '3162', 10);

/** A task server where each caller may run one task at a time, so a slot released twice would show. */
@FrontMcp({
  info: { name: 'Demo E2E Protocol 2026 Task Cancel', version: '0.1.0' },
  apps: [TaskCancelApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'local', allowDefaultPublic: false, anonymousScopes: ['anonymous'] },
  elicitation: { enabled: true },
  tasks: {
    enabled: true,
    defaultTtlMs: 60_000,
    maxTtlMs: 300_000,
    defaultPollIntervalMs: 50,
    maxConcurrentPerSession: 1,
  },
})
export default class Server {}
