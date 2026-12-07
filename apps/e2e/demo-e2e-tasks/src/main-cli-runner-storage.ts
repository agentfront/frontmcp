import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { TasksDemoApp } from './apps/tasks-demo';

const port = Number.parseInt(process.env['PORT'] ?? '3131', 10);

// `runner: 'cli'` spawns workers that read the task store, so it needs a store they share. `tasks.storage` auto finds
// no Redis here and resolves to memory: the server refuses to start.
@FrontMcp({
  info: { name: 'Demo E2E Tasks CLI Runner Storage', version: '0.1.0' },
  apps: [TasksDemoApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  tasks: { enabled: true, runner: 'cli', storage: { type: 'auto' } },
})
export default class Server {}
