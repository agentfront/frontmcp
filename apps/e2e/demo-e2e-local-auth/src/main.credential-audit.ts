// A local-mode server with authProvidersVault.audit (e2e/local-auth-credential-audit.e2e.spec.ts).
// AUDIT_IDENTIFIERS=clear logs identifiers as they are.
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ConnectBindingApp } from './apps/connect-binding';
import { CredentialAuditApp } from './apps/credential-audit';

const port = parseInt(process.env['PORT'] ?? '3162', 10);
const signInKeys = new Set(['sk-test-alice', 'sk-test-bob']);

@FrontMcp({
  info: { name: 'Demo E2E Local Auth (credential audit)', version: '0.1.0' },
  apps: [ConnectBindingApp, CredentialAuditApp],
  logging: { level: LogLevel.Info },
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
    audit: process.env['AUDIT_IDENTIFIERS'] === 'clear' ? { identifiers: 'clear' } : true,
    source: {
      get: async ({ provider }) =>
        provider === 'ledger' ? { type: 'bearer', token: 'ledger-e2e-source-placeholder' } : null,
    },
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
      {
        name: 'crm',
        scope: 'user',
        loading: 'lazy',
        origins: ['https://crm.example.com'],
        factory: async () => ({ type: 'bearer', token: 'crm-e2e-factory-placeholder' }),
        refresh: async () => ({ type: 'bearer', token: 'crm-e2e-refreshed-placeholder' }),
      },
      {
        name: 'ledger',
        scope: 'user',
        loading: 'lazy',
        origins: ['https://ledger.example.com'],
        factory: async () => null,
      },
      {
        name: 'broken',
        scope: 'user',
        loading: 'lazy',
        origins: ['https://broken.example.com'],
        factory: async () => {
          throw new Error('upstream refused api_key=broken-e2e-factory-placeholder');
        },
      },
      {
        name: 'notes',
        scope: 'user',
        loading: 'lazy',
        origins: ['https://notes.example.com'],
        factory: async () => null,
      },
    ],
  },
  transport: {
    protocol: { sse: true, streamable: true, json: true, stateless: false, legacy: false, strictSession: false },
  },
})
export default class Server {}
