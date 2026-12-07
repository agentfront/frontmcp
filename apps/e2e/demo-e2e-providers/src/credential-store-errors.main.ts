// A vault store that fails on demand, with ON_STORE_ERROR as authProvidersVault.onStoreError (credential-store-errors.e2e).
import { FrontMcp } from '@frontmcp/sdk';

import { BreakableStore, CredentialStoreErrorsApp, factoryRuns } from './apps/credential-store-errors';
import { serverConfig } from './config';

const port = parseInt(process.env['PORT'] ?? '3121', 10);
const onStoreError = process.env['ON_STORE_ERROR'] === 'fail' ? 'fail' : undefined;

@FrontMcp({
  ...serverConfig,
  apps: [CredentialStoreErrorsApp],
  http: { port },
  logging: {},
  authProvidersVault: {
    audit: true,
    storage: { adapter: new BreakableStore({ enableSweeper: false }) },
    ...(onStoreError && { onStoreError }),
    providers: [
      {
        name: 'crm',
        scope: 'global',
        loading: 'lazy',
        factory: async () => {
          factoryRuns.count += 1;
          return { type: 'bearer', token: 'crm-e2e-store-token-placeholder' };
        },
      },
    ],
  },
})
export default class CredentialStoreErrorsServer {}
