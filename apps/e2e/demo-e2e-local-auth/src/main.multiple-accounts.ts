// A local-mode server whose authProvidersVault provider `crm` keeps several accounts per user, one per connection
// (#1678), each connected on its own connect page (e2e/local-auth-multiple-accounts.e2e.spec.ts).
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { MultipleAccountsApp } from './apps/multiple-accounts';

const port = parseInt(process.env['PORT'] ?? '3162', 10);
const signInKeys = new Set(['sk-test-alice', 'sk-test-bob']);

@FrontMcp({
  info: { name: 'Demo E2E Local Auth (multiple accounts)', version: '0.1.0' },
  apps: [MultipleAccountsApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'local',
    requireRegisteredClients: false,
    login: {
      title: 'Sign in with your API key',
      fields: { apiKey: { type: 'password', label: 'API Key', required: true } },
      subject: { fromField: 'apiKey', strategy: 'per-account' },
    },
    authenticate: async (input) =>
      signInKeys.has(input.fields['apiKey'] ?? '')
        ? { ok: true }
        : { ok: false, message: 'Invalid API key', retryField: 'apiKey' },
  },
  authProvidersVault: {
    providers: [
      {
        name: 'crm',
        scope: 'user',
        loading: 'lazy',
        connections: true,
        origins: ['https://crm.example.com'],
        factory: async () => null,
        connect: {
          label: 'CRM API key',
          verify: async ({ value }) =>
            value.startsWith('ck_')
              ? { ok: true, credential: { type: 'api_key', key: value, headerName: 'X-Api-Key' } }
              : { ok: false, message: "That isn't a CRM API key." },
        },
      },
    ],
  },
  transport: {
    protocol: { sse: true, streamable: true, json: true, stateless: false, legacy: false, strictSession: false },
  },
})
export default class Server {}
