import { FrontMcpInstance } from '@frontmcp/sdk';

import { bakeryConfig } from './apps/bakery/bakery.config';

const port = parseInt(process.env['PORT'] ?? '3107', 10);
const provider = process.env['IDP_PROVIDER_URL'] ?? 'https://sample-app.frontegg.com';

bakeryConfig()
  .then((config) =>
    FrontMcpInstance.bootstrap({
      ...config,
      http: { port },
      auth: {
        mode: 'transparent',
        provider,
        providerConfig: { name: 'mock-idp', dcrEnabled: false },
        expectedAudience: process.env['IDP_EXPECTED_AUDIENCE'] ?? provider,
        requiredScopes: [],
      },
    }),
  )
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
