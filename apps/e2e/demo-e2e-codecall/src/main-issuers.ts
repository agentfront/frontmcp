import { CodeCallPlugin } from '@frontmcp/plugins';
import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

import UsersListTool from './apps/crm/tools/users-list.tool';

const port = parseInt(process.env['PORT'] ?? '3111', 10);
const issuer = process.env['CODECALL_E2E_ISSUER'] ?? 'https://auth.codecall-e2e.test';
const partnerIssuer = process.env['CODECALL_E2E_PARTNER_ISSUER'] ?? 'https://partner.codecall-e2e.test';
const jwks = JSON.parse(process.env['CODECALL_E2E_JWKS'] ?? '{"keys":[]}');
const sqlitePath = process.env['CODECALL_E2E_SQLITE'];
const userIdClaim = process.env['CODECALL_E2E_USER_ID_CLAIM'];
const storage = sqlitePath ? { type: 'sqlite' as const, sqlite: { path: sqlitePath } } : { type: 'memory' as const };

/** CodeCall with keep for both issuers' callers; `CODECALL_E2E_SQLITE` adds SQLite state and a budget of 5 calls. */
@App({
  name: 'CRM',
  plugins: [
    CodeCallPlugin.init({
      mode: 'codecall_only',
      vm: { preset: 'secure', runtime: 'interpreter', timeoutMs: 20000 },
      keep: { ttlSeconds: 60, maxBytes: 1024 * 1024, storage, namespace: 'codecall-kept' },
      ...(sqlitePath && {
        budgets: {
          limits: [{ name: 'calls', counts: 'toolCalls', limit: 5, windowSeconds: 3600, onExceeded: 'denied' }],
          storage,
          namespace: 'codecall-budgets',
        },
      }),
    }),
  ],
  tools: [UsersListTool],
})
class CrmWithKeepApp {}

@FrontMcp({
  info: { name: 'Demo E2E CodeCall (two issuers)', version: '0.1.0' },
  apps: [CrmWithKeepApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  ...(userIdClaim && { authorities: { claimsMapping: { userId: userIdClaim } } }),
  auth: {
    mode: 'transparent',
    provider: issuer,
    providerConfig: { jwks, additionalIssuers: [partnerIssuer] },
    requireAudience: false,
  },
})
export default class Server {}
