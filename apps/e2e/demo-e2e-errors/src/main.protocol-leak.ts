import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ErrorsApp } from './apps/errors';
import { ProtocolLeakPlugin } from './protocol-leak/protocol-leak.plugin';

const port = parseInt(process.env['PORT'] ?? '3115', 10);

@FrontMcp({
  info: { name: 'Demo E2E Protocol Leak', version: '0.1.0' },
  apps: [ErrorsApp],
  plugins: [ProtocolLeakPlugin],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
})
export default class Server {}
