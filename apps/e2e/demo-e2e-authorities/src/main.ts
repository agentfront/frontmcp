import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { AuthoritiesApp } from './apps/authorities';

const port = parseInt(process.env['PORT'] ?? '3140', 10);
const authMode = process.env['AUTH_MODE'] ?? 'transparent';
const idpProviderUrl = process.env['IDP_PROVIDER_URL'] || 'https://sample-app.frontegg.com';
const expectedAudience = process.env['IDP_EXPECTED_AUDIENCE'] || idpProviderUrl;

const authConfig =
  authMode === 'public'
    ? { mode: 'public' as const }
    : {
        mode: 'transparent' as const,
        provider: idpProviderUrl,
        providerConfig: { name: 'mock-idp', dcrEnabled: false },
        expectedAudience,
        requiredScopes: [],
        allowAnonymous: false,
        // TENANT_REQUIRED: '1' keeps the 1.15 tenantRequired: true, 'default' sets only auth.tenant, '0' opts out
        ...(process.env['TENANT_REQUIRED'] === '1' && { tenant: 'tenantId', tenantRequired: true }),
        ...(process.env['TENANT_REQUIRED'] === 'default' && { tenant: 'tenantId' }),
        ...(process.env['TENANT_REQUIRED'] === '0' && { tenant: 'tenantId', tenantRequired: false }),
      };

@FrontMcp({
  info: { name: 'Demo E2E Authorities', version: '0.1.0' },
  apps: [AuthoritiesApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: authConfig,
  authorities: {
    claimsMapping: {
      roles: 'roles',
      permissions: 'permissions',
      tenantId: 'tenantId',
    },
    profiles: {
      admin: { roles: { any: ['admin', 'superadmin'] } },
      agent: { roles: { any: ['agent', 'admin'] } },
      authenticated: {
        attributes: { conditions: [{ path: 'user.sub', op: 'exists', value: true }] },
      },
      editor: { permissions: { any: ['content:write', 'content:publish'] } },
      matchTenant: {
        attributes: {
          conditions: [{ path: 'claims.tenantId', op: 'eq', value: { fromInput: 'tenantId' } }],
        },
      },
    },
    // The OAuth scopes that would grant a refused call, named in its refusal
    scopeMapping: { roles: { admin: ['admin:all'] } },
  },
})
export default class Server {}
