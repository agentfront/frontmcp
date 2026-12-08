/**
 * Two approval gates cover `release`: the server's, whose context is the caller's `org` claim, and the app's, whose
 * context is its `tenant` claim. A denial either gate's store holds in its own context refuses the call, though the
 * server's context is pre-approved.
 */
import { ApprovalPlugin } from '@frontmcp/plugin-approval';
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ReleasesApp } from './apps/gate-contexts';

const port = parseInt(process.env['PORT'] ?? '3124', 10);
const idpProviderUrl = process.env['IDP_PROVIDER_URL'] || 'https://sample-app.frontegg.com';
const expectedAudience = process.env['IDP_EXPECTED_AUDIENCE'] || idpProviderUrl;

@FrontMcp({
  info: { name: 'Demo E2E Approval (gate contexts)', version: '0.1.0' },
  apps: [ReleasesApp],
  plugins: [
    ApprovalPlugin.init({
      storage: { type: 'memory' },
      contextFrom: ({ user }) =>
        typeof user?.['org'] === 'string' ? { type: 'org', identifier: user['org'] } : undefined,
    }),
  ],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'transparent',
    provider: idpProviderUrl,
    providerConfig: { name: 'mock-idp', dcrEnabled: false },
    expectedAudience,
    requiredScopes: [],
    allowAnonymous: false,
  },
})
export default class Server {}
