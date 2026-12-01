import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ParentApp } from './apps/parent';
import { webRoutes } from './web-routes';

const port = parseInt(process.env['PORT'] ?? '3114', 10);

/** Web-standard routes (#1583) on the node:http host, with no route of the older `handler` style. */
@FrontMcp({
  info: { name: 'Demo E2E Web Routes', version: '0.1.0' },
  apps: [ParentApp],
  logging: { level: LogLevel.Warn },
  http: { port, bodyLimit: 1024, routes: webRoutes },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
})
export default class Server {}
