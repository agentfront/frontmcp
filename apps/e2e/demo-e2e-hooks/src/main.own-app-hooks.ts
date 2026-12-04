/**
 * A server whose billing app installs a plugin that hides `internal_*` tools from `tools/list` and records the calls
 * its hook runs for; the ops app has an `internal_health` tool and no plugin.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { BillingApp, OpsApp } from './apps/own-app-hooks';

const port = parseInt(process.env['PORT'] ?? '3123', 10);

@FrontMcp({
  info: { name: 'Demo E2E Own App Hooks', version: '0.1.0' },
  apps: [BillingApp, OpsApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
})
export default class Server {}
