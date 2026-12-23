// A local-mode server whose authProvidersVault provider has a connect page (e2e/local-auth-connect-binding.e2e.spec.ts).
// REQUIRE_SIGNED_IN_BROWSER=false and CONFIRMATION_CODE=true|false set the two options of #1694; without CONFIRMATION_CODE
// the server uses the default. TENANT=true sets auth.tenant and signs in sk-tenant-a and sk-tenant-b as the same subject in
// two tenants; TENANT=aud reads the tenant from `aud`.
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ConnectBindingApp } from './apps/connect-binding';

const confirmationCode = process.env['CONFIRMATION_CODE'];
const port = parseInt(process.env['PORT'] ?? '3161', 10);
const signInKeys = new Set([
  'sk-test-alice',
  'sk-test-bob',
  'sk-test-carol',
  'sk-test-dave',
  'sk-test-erin',
  'sk-test-frank',
]);
const tenantKeys: Record<string, string> = { 'sk-tenant-a': 'tenant-a', 'sk-tenant-b': 'tenant-b' };
const withTenants = process.env['TENANT'] === 'true';
const tenantFromAudience = process.env['TENANT'] === 'aud';

@FrontMcp({
  info: { name: 'Demo E2E Local Auth (connect binding)', version: '0.1.0' },
  apps: [ConnectBindingApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  elicitation: { enabled: true },
  auth: {
    mode: 'local',
    requireRegisteredClients: false,
    connect: { requireSignedInBrowser: process.env['REQUIRE_SIGNED_IN_BROWSER'] !== 'false' },
    ...(withTenants && { tenant: 'org' }),
    ...(tenantFromAudience && { tenant: 'aud' }),
    login: {
      title: 'Sign in with your API key',
      fields: { apiKey: { type: 'password', label: 'API Key', required: true } },
      subject: { fromField: 'apiKey', strategy: 'per-account' },
    },
    authenticate: async (input) => {
      const apiKey = input.fields['apiKey'] ?? '';
      const org = withTenants ? tenantKeys[apiKey] : undefined;
      if (org) return { ok: true, sub: 'shared-user', claims: { org } };
      return signInKeys.has(apiKey) ? { ok: true } : { ok: false, message: 'Invalid API key', retryField: 'apiKey' };
    },
  },
  authProvidersVault: {
    ...(confirmationCode !== undefined && { confirmationCode: confirmationCode === 'true' }),
    providers: [
      {
        name: 'ticketing',
        scope: 'user',
        loading: 'lazy',
        origins: ['https://tickets.example.com'],
        factory: async () => null,
        connect: {
          label: 'Ticketing API key',
          verify: async ({ value }) =>
            value.startsWith('tk_')
              ? { ok: true, credential: { type: 'api_key', key: value, headerName: 'X-Api-Key' } }
              : { ok: false, message: "That isn't a ticketing API key." },
        },
      },
    ],
  },
  transport: {
    protocol: { sse: true, streamable: true, json: true, stateless: false, legacy: false, strictSession: false },
  },
})
export default class Server {}
