import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

import { discovered } from './discovered.generated';
import ListedEchoTool from './echo.tool';

const port = parseInt(process.env['PORT'] ?? '3119', 10);

@App({ name: 'calc', tools: [ListedEchoTool], discover: discovered })
class CalcApp {}

@FrontMcp({
  info: { name: 'Demo E2E Discovery', version: '0.1.0' },
  apps: [CalcApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
