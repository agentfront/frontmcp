import { CachePlugin } from '@frontmcp/plugins';
import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

import DailyReportTool from './apps/compute/tools/daily-report.tool';

const port = parseInt(process.env['PORT'] ?? '3106', 10);

@App({
  name: 'reports',
  plugins: [
    // Nothing listens on port 1, so the store never answers
    CachePlugin.init({ type: 'redis', config: { host: '127.0.0.1', port: 1, commandTimeout: 200 } }),
  ],
  tools: [DailyReportTool],
})
class ReportsApp {}

@FrontMcp({
  info: { name: 'Demo E2E Cache without its store', version: '0.1.0' },
  apps: [ReportsApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
