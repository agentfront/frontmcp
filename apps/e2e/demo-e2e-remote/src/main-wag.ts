import { randomUUID } from 'node:crypto';

import { generateKeyPair, SignJWT } from 'jose';

import { FrontMcp, LogLevel } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3121', 10);
const wagRemotePort = parseInt(process.env['WAG_REMOTE_PORT'] ?? '3120', 10);
const withDpopKey = process.env['WAG_GATEWAY_DPOP'] === '1';

// The gateway's own Workload Identity Provider: a key that signs a short-lived grant for each token request.
const providerKey = generateKeyPair('ES256');

async function workloadGrant({ audience }: { audience: string }): Promise<string> {
  const { privateKey } = await providerKey;
  return new SignJWT({ scope: 'tools:call' })
    .setProtectedHeader({ alg: 'ES256', typ: 'oauth-wag+jwt', kid: 'wip-1' })
    .setIssuer('https://wip.example')
    .setSubject('agent-gateway')
    .setAudience(audience)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('60s')
    .sign(privateKey);
}

@FrontMcp({
  info: { name: 'Remote WAG Gateway E2E', version: '0.1.0' },
  apps: [
    {
      name: 'wag-remote',
      urlType: 'url',
      url: `http://localhost:${wagRemotePort}/mcp`,
      namespace: 'wag',
      transportOptions: { timeout: 30000, retryAttempts: 1 },
      remoteAuth: { mode: 'wag', assertion: workloadGrant, dpop: withDpopKey },
      standalone: false,
    },
  ],
  logging: { level: LogLevel.Warn },
  http: { port },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
  auth: { mode: 'public' },
})
export default class RemoteWagGatewayServer {}
