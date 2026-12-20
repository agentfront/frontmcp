/**
 * `contextFrom`: the deployment a call runs in comes from the caller's verified token (its `deployment` claim), so
 * `deploy-service` runs without a prompt for a caller whose token names its pre-approved deployment.
 */
import { ApprovalPlugin } from '@frontmcp/plugin-approval';
import { App, FrontMcp, LogLevel } from '@frontmcp/sdk';

import { opsTools } from './apps/ops/tools';

const port = parseInt(process.env['PORT'] ?? '3123', 10);
const idpProviderUrl = process.env['IDP_PROVIDER_URL'] || 'https://sample-app.frontegg.com';
const expectedAudience = process.env['IDP_EXPECTED_AUDIENCE'] || idpProviderUrl;

@App({
  id: 'ops',
  name: 'Ops',
  plugins: [
    ApprovalPlugin.init({
      storage: { type: 'memory' },
      contextFrom: ({ user }) =>
        typeof user?.['deployment'] === 'string' ? { type: 'deployment', identifier: user['deployment'] } : undefined,
    }),
  ],
  tools: opsTools,
})
class OpsContextApp {}

@FrontMcp({
  info: { name: 'Demo E2E Approval (contextFrom)', version: '0.1.0' },
  apps: [OpsContextApp],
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
  metrics: { enabled: true, auth: 'public' },
})
export default class Server {}
