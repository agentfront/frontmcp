// Credential factories, a refresh and a source that throw with a credential in their message (credential-errors.e2e).
import { FrontMcp } from '@frontmcp/sdk';

import { CredentialErrorsApp } from './apps/credential-errors';
import { serverConfig } from './config';

const port = parseInt(process.env['PORT'] ?? '3120', 10);

function upstreamError(message: string): Error {
  return Object.assign(new Error(message), { code: 'E_UPSTREAM', status: 401 });
}

@FrontMcp({
  ...serverConfig,
  apps: [CredentialErrorsApp],
  http: { port },
  logging: {},
  authProvidersVault: {
    source: {
      get: async ({ provider }) => {
        if (provider === 'ledger') throw upstreamError('ledger store refused password=ledger-e2e-source-placeholder');
        return null;
      },
    },
    providers: [
      {
        name: 'crm',
        scope: 'global',
        loading: 'lazy',
        factory: async () => {
          throw upstreamError('CRM refused api_key=crm-e2e-factory-placeholder');
        },
      },
      { name: 'ledger', scope: 'global', loading: 'lazy', factory: async () => null },
      {
        name: 'billing',
        scope: 'global',
        loading: 'lazy',
        refreshableByCaller: true,
        factory: async () => ({ type: 'bearer', token: 'billing-e2e-refresh-placeholder' }),
        refresh: async () => {
          throw upstreamError('refresh of billing-e2e-refresh-placeholder refused');
        },
      },
    ],
  },
})
export default class CredentialErrorsServer {}
