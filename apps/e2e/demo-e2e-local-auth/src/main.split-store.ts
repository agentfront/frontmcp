/**
 * `splitByApp` server whose apps each sign users in with their own local auth, and keep their sign-ins and their
 * users' secrets in one shared SQLite store. The logins name the same subject, so only the app tells the people apart.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { DeskApp, LedgerApp, PayrollApp } from './apps/split-store';

const parsedPort = parseInt(process.env['PORT'] ?? '3176', 10);
const port = Number.isNaN(parsedPort) ? 3176 : parsedPort;

@FrontMcp({
  info: { name: 'Demo E2E Local Auth (split store)', version: '0.1.0' },
  splitByApp: true,
  apps: [DeskApp, PayrollApp, LedgerApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  transport: {
    sessionMode: 'stateful',
    protocol: { sse: true, streamable: true, json: true, stateless: false, legacy: false, strictSession: false },
  },
})
export default class Server {}
