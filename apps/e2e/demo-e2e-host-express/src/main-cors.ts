/** A server with an origin list and a hook on CORS preflights, on the Express host or (`CORS_HOST=node`) the built-in one. */
import { expressHost } from '@frontmcp/host-express';
import { app, FrontMcp } from '@frontmcp/sdk';

import TenantCorsPlugin from './cors/tenant-cors.plugin';
import { expressServerConfig } from './express-server';

const port = parseInt(process.env['PORT'] ?? '3121', 10);
const onExpress = process.env['CORS_HOST'] !== 'node';

@FrontMcp({
  ...expressServerConfig,
  apps: [...expressServerConfig.apps, app({ id: 'cors', name: 'CORS', plugins: [TenantCorsPlugin] })],
  http: {
    ...expressServerConfig.http,
    port,
    cors: { origin: ['https://app.example'], maxAge: 60 },
    // The Origin check of DNS-rebinding protection lets these through, so CORS decides
    security: {
      dnsRebindingProtection: {
        allowedOrigins: ['https://app.example', 'https://tenant.example', 'https://evil.example'],
      },
    },
    ...(onExpress ? { hostFactory: expressHost() } : {}),
  },
})
export default class Server {}
