// DPoP proofs and signed requests accepted once, remembered in the store the STORE_TYPE variable names.
import 'reflect-metadata';

import { env } from 'cloudflare:workers';

import { createEdgeMcp } from '@frontmcp/edge';
import { App, event, Tool, ToolContext, z } from '@frontmcp/sdk';

const {
  STORE_TYPE: type,
  ISSUER_JWKS: jwks,
  PUBLISH_SECRET: secret,
} = env as unknown as {
  STORE_TYPE: 'cloudflare-d1' | 'cloudflare-durable-object';
  ISSUER_JWKS: { keys: Array<Record<string, string>> };
  PUBLISH_SECRET: string;
};

const orderCreated = event({ name: 'order.created', payloadSchema: { orderId: z.string() } });

@Tool({ name: 'whoami', description: 'Answers the subject of the caller', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { sub: this.auth.user.sub };
  }
}

@App({ id: 'cf-replay-app', name: 'cf-replay-app', tools: [WhoAmITool], events: [orderCreated] })
class CfReplayApp {}

const mcp = createEdgeMcp({
  info: { name: 'cf-replay-fixture', version: '1.0.0' },
  apps: [CfReplayApp],
  http: { entryPath: '/mcp' },
  auth: {
    mode: 'transparent',
    provider: 'https://idp.example.com',
    providerConfig: { jwks },
    requireAudience: false,
    dpop: { required: true },
  },
  tasks: { enabled: false },
  events: { enabled: true, publishEndpoint: { enabled: true, secret } },
  idempotency: { store: { type } },
});

export default mcp;
export const FrontMcpStore = mcp.StorageDurableObject;
