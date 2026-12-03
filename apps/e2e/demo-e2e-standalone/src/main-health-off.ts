import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ParentApp } from './apps/parent';

const port = parseInt(process.env['PORT'] ?? '3104', 10);
const keepLegacyRoute = process.env['HEALTH_KEEP_LEGACY_ROUTE'];

/** E2E server with `health.enabled: false`; `HEALTH_KEEP_LEGACY_ROUTE` sets `health.keepLegacyRoute`. */
@FrontMcp({
  info: { name: 'Demo E2E Health Off', version: '0.1.0' },
  apps: [ParentApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  health: {
    enabled: false,
    ...(keepLegacyRoute === 'true' || keepLegacyRoute === 'false'
      ? { keepLegacyRoute: keepLegacyRoute === 'true' }
      : {}),
  },
})
export default class Server {}
