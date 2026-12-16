/**
 * A FrontMCP remote that accepts Workload Authorization Grants, for the gateway's `remoteAuth: { mode: 'wag' }`.
 * WAG_PROVIDER_JWKS (JSON) holds the public keys of the gateway's Workload Identity Provider, trusted by one `wag`
 * entry. WAG_DPOP_REQUIRED=1 turns `auth.dpop.required` on, so only DPoP-bound tokens are served.
 */
import { decodeJwt } from 'jose';

import { z } from '@frontmcp/lazy-zod';
import { App, FrontMcp, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

const port = parseInt(process.env['PORT'] ?? '3122', 10);
const providerJwks = process.env['WAG_PROVIDER_JWKS'];
if (!providerJwks) throw new Error('WAG_PROVIDER_JWKS must hold the public keys of the Workload Identity Provider');

/** The issuer of the gateway's Workload Identity Provider, as the gateway's grants name it. */
const WIP_ISSUER = 'https://wip.example';

@Tool({
  name: 'echo',
  description: 'Echoes the message back',
  inputSchema: { message: z.string() },
})
class EchoTool extends ToolContext {
  async execute(input: { message: string }) {
    return { content: [{ type: 'text' as const, text: input.message }] };
  }
}

@Tool({
  name: 'token-info',
  description: 'Names the caller, the scheme its token was accepted with, and the token id',
  inputSchema: {},
})
class TokenInfoTool extends ToolContext {
  async execute() {
    const token = this.authInfo.token;
    if (!token) throw new Error('token-info needs an access token');
    const claims = decodeJwt(token);
    const cnf = claims['cnf'] as { jkt?: string } | undefined;
    // A key-bound token is served only with the DPoP scheme and an unbound one only with Bearer
    const scheme = cnf?.jkt ? 'DPoP' : 'Bearer';
    const info = { sub: this.auth.user.sub, scheme, tokenId: claims.jti ?? null };
    return { content: [{ type: 'text' as const, text: JSON.stringify(info) }] };
  }
}

@App({ id: 'wag-remote', name: 'wag-remote', tools: [EchoTool, TokenInfoTool] })
class WagRemoteApp {}

@FrontMcp({
  info: { name: 'Remote WAG E2E', version: '0.1.0' },
  apps: [WagRemoteApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'local',
    local: { issuer: `http://localhost:${port}` },
    dpop: { required: process.env['WAG_DPOP_REQUIRED'] === '1' },
    assertionGrants: {
      issuers: [{ profile: 'wag', id: 'gateway-wip', issuer: WIP_ISSUER, jwks: JSON.parse(providerJwks) }],
    },
  },
})
export default class WagRemoteServer {}
