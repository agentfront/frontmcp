import 'reflect-metadata';

import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { CalcApp } from '../../src/calc.app';
import { SecurityProbeApp } from './probe.app';

// The server the security suite runs: your app, the probe app, and tokens from the suite's test identity provider.
// Keep its auth, plugins and stores in step with src/main.ts, so the suite checks what you ship.
const port = parseInt(process.env['PORT'] ?? '3101', 10);

@FrontMcp({
  info: { name: 'security-suite', version: '0.0.0' },
  apps: [CalcApp, SecurityProbeApp],
  http: { port },
  logging: { level: LogLevel.Debug },
  auth: {
    mode: 'transparent',
    provider: process.env['IDP_PROVIDER_URL'] ?? 'http://localhost',
    providerConfig: { name: 'security-suite-idp', dcrEnabled: false },
    expectedAudience: process.env['IDP_EXPECTED_AUDIENCE'],
    requiredScopes: [],
    allowAnonymous: false,
  },
})
export default class SecurityServer {}
