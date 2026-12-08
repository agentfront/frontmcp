// A server with elicitation on, for the elicitation forms of e2e/standard-schema-elicitation.e2e.spec.ts (#1841)
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ApprovalApp } from './apps/approval';

const port = parseInt(process.env['PORT'] ?? '3121', 10);

@FrontMcp({
  info: { name: 'Demo E2E Standard Schema (elicitation)', version: '0.1.0' },
  apps: [ApprovalApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  elicitation: { enabled: true },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
