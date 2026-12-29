/**
 * A server that writes `auth: { mode: 'public' }`: it starts in production too, with the default server-wide throttle
 * unless `THROTTLE_OFF` turns it off, `STORAGE_MEMORY` sets `storage.memory`, `EGRESS_ALLOW_PRIVATE` lets
 * `this.fetch()` reach private addresses, `EGRESS_ALLOW` and `EGRESS_DENY` (comma lists) set `fetch.egress.allow` and
 * `deny`, `EGRESS_STRICT` sets `fetch.egress.strict`, `PROVIDER_ORIGIN` adds two auth providers, one listing that origin, and `PLUGIN_STORES` adds ApprovalPlugin
 * and ResultHandlesPlugin on their default storage, `STATELESS_ONLY` makes MCP 2026-07-28 the fallback revision,
 * `STATELESS_API` keeps no sessions, `REPORT_ROUTE` serves `GET /report` to signed-in callers, `SQLITE_PATH` sets
 * `sqlite` (`SQLITE_SECRET` its encryption) and turns elicitation on, and `REDIS_PORT` sets `redis`.
 */
import { ApprovalPlugin } from '@frontmcp/plugin-approval';
import { ResultHandlesPlugin } from '@frontmcp/plugin-result-handles';
import { FrontMcp, LogLevel, type ServerRequest, type ServerResponse } from '@frontmcp/sdk';

import { SecureApp } from './apps/secure';

const port = parseInt(process.env['PORT'] ?? '50700', 10);
const providerOrigin = process.env['PROVIDER_ORIGIN'];
const egressEntries = (name: string) => process.env[name]?.split(',').filter(Boolean);
const egress = {
  ...(process.env['EGRESS_ALLOW_PRIVATE'] === 'true' && { allowPrivate: true }),
  ...(egressEntries('EGRESS_ALLOW') && { allow: egressEntries('EGRESS_ALLOW') }),
  ...(egressEntries('EGRESS_DENY') && { deny: egressEntries('EGRESS_DENY') }),
  ...(process.env['EGRESS_STRICT'] === 'true' && { strict: true }),
};

const reportRoute = {
  method: 'GET' as const,
  path: '/report',
  auth: true,
  handler: (_request: ServerRequest, response: ServerResponse) => {
    response.json({ ok: true });
  },
};

function bearerProvider(name: string, origins?: string[]) {
  return {
    name,
    scope: 'global' as const,
    loading: 'lazy' as const,
    factory: async () => ({ type: 'bearer' as const, token: `${name}-token` }),
    ...(origins && { origins }),
  };
}

@FrontMcp({
  info: { name: 'Demo E2E Secure Defaults', version: '0.1.0' },
  apps: [SecureApp],
  logging: { level: LogLevel.Warn },
  http: { port, ...(process.env['REPORT_ROUTE'] === 'true' && { routes: [reportRoute] }) },
  auth: { mode: 'public' },
  ...(process.env['THROTTLE_OFF'] === 'true' && { throttle: { enabled: false } }),
  ...(process.env['STATELESS_ONLY'] === 'true' && { transport: { defaultProtocolVersion: '2026-07-28' as const } }),
  ...(process.env['STATELESS_API'] === 'true' && { transport: { protocol: 'stateless-api' as const } }),
  ...(process.env['SQLITE_PATH'] && {
    sqlite: {
      path: process.env['SQLITE_PATH'],
      ...(process.env['SQLITE_SECRET'] && { encryption: { secret: process.env['SQLITE_SECRET'] } }),
    },
    elicitation: { enabled: true },
  }),
  ...(process.env['REDIS_PORT'] && { redis: { host: '127.0.0.1', port: Number(process.env['REDIS_PORT']) } }),
  ...(Object.keys(egress).length > 0 && { fetch: { egress } }),
  ...(providerOrigin && {
    authProvidersVault: { providers: [bearerProvider('listed', [providerOrigin]), bearerProvider('unlisted')] },
  }),
  ...(process.env['PLUGIN_STORES'] === 'true' && { plugins: [ApprovalPlugin.init(), ResultHandlesPlugin.init()] }),
  ...(process.env['STORAGE_MEMORY'] && {
    storage: { memory: process.env['STORAGE_MEMORY'] as 'warn' | 'acknowledged' | 'error' },
  }),
})
export default class Server {}
