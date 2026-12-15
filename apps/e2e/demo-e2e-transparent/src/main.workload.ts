// A transparent server in front of an upstream authorization server that redeems Workload Authorization Grants
// (e2e/workload-tokens.e2e.spec.ts). The upstream marks its workload tokens with a claim of its own, WORKLOAD_CLAIM,
// and qualifies their subject with the provider; tokens of a second upstream issuer verify with the same keys.
import { FrontMcp, LogLevel, type PrincipalResolver } from '@frontmcp/sdk';

import { WorkloadApp } from './apps/workload';

const port = parseInt(process.env['PORT'] ?? '3110', 10);
const upstream = process.env['IDP_PROVIDER_URL'] ?? 'http://127.0.0.1:3111';
const secondIssuer = process.env['IDP_SECOND_ISSUER'] ?? `${upstream}/second`;
const workloadClaim = process.env['WORKLOAD_CLAIM'] ?? 'workload_client';

/**
 * Marks as machines the tokens that carry `claim`, a claim the upstream authorization server itself sets on the
 * tokens it issues for a Workload Authorization Grant, never one it copies from the grant (`platform`, `gty`,
 * `agent_id`). A token without it keeps the principal FrontMCP detected.
 */
function workloadPrincipal(claim: string): PrincipalResolver {
  return (claims) => {
    const value = claims[claim];
    return typeof value === 'string' && value !== '' ? { kind: 'machine' } : undefined;
  };
}

@FrontMcp({
  info: { name: 'Demo E2E Transparent (workload tokens)', version: '0.1.0' },
  apps: [WorkloadApp],
  // Info, for the line logged when the upstream's metadata lists the WAG profile
  logging: { level: LogLevel.Info },
  http: { port },
  auth: {
    mode: 'transparent',
    provider: upstream,
    providerConfig: { name: 'wag-upstream', dcrEnabled: false, additionalIssuers: [secondIssuer] },
    expectedAudience: process.env['IDP_EXPECTED_AUDIENCE'] ?? upstream,
    requiredScopes: [],
    allowAnonymous: false,
    principal: workloadPrincipal(workloadClaim),
  },
  authProvidersVault: {
    // The probe's credential is the identity, which the tool reads back to the tests
    redactToolResults: false,
    providers: [
      {
        name: 'identity-probe',
        scope: 'session',
        loading: 'lazy',
        factory: async (context) => (context.sessionId ? { type: 'bearer', token: context.sessionId } : null),
      },
    ],
  },
  // Over MCP 2026-07-28 no request has a verified session, so session-scoped storage is keyed by the caller
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
