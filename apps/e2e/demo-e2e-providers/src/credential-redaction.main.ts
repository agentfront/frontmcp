// Tools that answer with a credential they resolved, which 2.0 redacts (e2e/credential-redaction.e2e.spec.ts).
import { FrontMcp } from '@frontmcp/sdk';

import { CredentialRedactionApp } from './apps/credential-redaction';
import { serverConfig } from './config';

const port = parseInt(process.env['PORT'] ?? '3119', 10);

@FrontMcp({
  ...serverConfig,
  apps: [CredentialRedactionApp],
  http: { port },
  authProvidersVault: {
    providers: [
      {
        name: 'github',
        scope: 'global',
        loading: 'lazy',
        origins: ['https://api.github.com'],
        factory: async () => ({ type: 'bearer', token: 'github-e2e-redaction-placeholder' }),
      },
    ],
  },
})
export default class CredentialRedactionServer {}
