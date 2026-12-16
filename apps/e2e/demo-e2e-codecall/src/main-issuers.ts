import { CodeCallPlugin } from '@frontmcp/plugins';
import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

import UsersListTool from './apps/crm/tools/users-list.tool';

const port = parseInt(process.env['PORT'] ?? '3111', 10);
const issuer = process.env['CODECALL_E2E_ISSUER'] ?? 'https://auth.codecall-e2e.test';
const partnerIssuer = process.env['CODECALL_E2E_PARTNER_ISSUER'] ?? 'https://partner.codecall-e2e.test';
const jwks = JSON.parse(process.env['CODECALL_E2E_JWKS'] ?? '{"keys":[]}');

/** CodeCall with keep, for callers signed in with a token of `CODECALL_E2E_ISSUER` or of the partner issuer. */
@App({
  name: 'CRM',
  plugins: [
    CodeCallPlugin.init({
      mode: 'codecall_only',
      vm: { preset: 'secure', runtime: 'interpreter', timeoutMs: 20000 },
      keep: { ttlSeconds: 60, maxBytes: 1024 * 1024, storage: { type: 'memory' } },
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
  auth: {
    mode: 'transparent',
    provider: issuer,
    providerConfig: { jwks, additionalIssuers: [partnerIssuer] },
    requireAudience: false,
  },
})
export default class Server {}
