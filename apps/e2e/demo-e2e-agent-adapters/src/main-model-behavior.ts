import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ModelBehaviorApp } from './apps/model-behavior';

const port = parseInt(process.env['PORT'] ?? '3101', 10);

@FrontMcp({
  info: { name: 'Demo E2E Model Behavior', version: '0.1.0' },
  apps: [ModelBehaviorApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'public',
    sessionTtl: 3600,
    anonymousScopes: ['anonymous'],
  },
  transport: {
    protocol: { json: true, legacy: true, strictSession: false },
  },
})
export default class Server {}
