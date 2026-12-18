/**
 * A gateway whose remote app has `remoteAuth: { mode: 'wag' }`. WAG_PROVIDER_KEY (a private JWK, JSON) is the key of
 * the gateway's own Workload Identity Provider, which signs a short-lived grant for each token request; WAG_REMOTE_PORT
 * is the port of the remote that trusts it. WAG_GATEWAY_DPOP=1 gives the gateway a DPoP key. WAG_GATEWAY_IDENTITY=1 gives
 * each gateway session its own identity, and WAG_GATEWAY_PROTOCOL sets the remote's `protocolVersion`. The
 * `grants-signed` tool reports how many grants the assertion callback signed, and for which audiences.
 */
import { randomUUID } from 'node:crypto';

import { importJWK, SignJWT, type JWK } from 'jose';

import { App, FrontMcp, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3121', 10);
const wagRemotePort = parseInt(process.env['WAG_REMOTE_PORT'] ?? '3122', 10);
const withDpopKey = process.env['WAG_GATEWAY_DPOP'] === '1';
const perCallerIdentity = process.env['WAG_GATEWAY_IDENTITY'] === '1';
const protocolVersion = process.env['WAG_GATEWAY_PROTOCOL'] as 'legacy' | '2026-07-28' | 'auto' | undefined;
const providerJwk = process.env['WAG_PROVIDER_KEY'];
if (!providerJwk) throw new Error('WAG_PROVIDER_KEY must hold the private key of the Workload Identity Provider');

const providerKey = importJWK(JSON.parse(providerJwk) as JWK, 'ES256');
const grantAudiences: string[] = [];
const callerLabels = new Map<string, string>();

/** A short label per gateway session, which the grant names as its subject. */
function callerIdentity(authInfo: { extra?: Record<string, unknown> } | undefined): string {
  const sessionId = authInfo?.extra?.['sessionId'];
  if (typeof sessionId !== 'string') return 'gateway';
  if (!callerLabels.has(sessionId)) callerLabels.set(sessionId, `caller-${callerLabels.size + 1}`);
  return callerLabels.get(sessionId) as string;
}

async function workloadGrant({ audience, identity }: { audience: string; identity: string }) {
  grantAudiences.push(audience);
  const assertion = await new SignJWT({ scope: 'tools:call' })
    .setProtectedHeader({ alg: 'ES256', typ: 'oauth-wag+jwt', kid: 'wip-1' })
    .setIssuer('https://wip.example')
    .setSubject(identity === 'gateway' ? 'agent-gateway' : `agent-${identity}`)
    .setAudience(audience)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('60s')
    .sign(await providerKey);
  return { assertion, identity };
}

@Tool({ name: 'grants-signed', description: 'Reports the grants the assertion callback signed', inputSchema: {} })
class GrantsSignedTool extends ToolContext {
  async execute() {
    return { content: [{ type: 'text' as const, text: JSON.stringify({ audiences: grantAudiences }) }] };
  }
}

@App({ id: 'gateway', name: 'gateway', tools: [GrantsSignedTool] })
class GatewayApp {}

@FrontMcp({
  info: { name: 'Remote WAG Gateway E2E', version: '0.1.0' },
  apps: [
    GatewayApp,
    {
      name: 'wag-remote',
      urlType: 'url',
      url: `http://localhost:${wagRemotePort}/`,
      namespace: 'wag',
      transportOptions: { timeout: 30000, retryAttempts: 1, protocolVersion },
      remoteAuth: {
        mode: 'wag',
        assertion: workloadGrant,
        dpop: withDpopKey,
        identity: perCallerIdentity ? callerIdentity : undefined,
      },
      standalone: false,
    },
  ],
  logging: { level: LogLevel.Warn },
  http: { port },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
  auth: { mode: 'public' },
})
export default class RemoteWagGatewayServer {}
