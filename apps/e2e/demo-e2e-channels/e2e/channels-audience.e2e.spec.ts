/**
 * E2E: a channel message with an audience reaches the sessions of the callers it names, over HTTP. Two clients of two
 * tenants are signed in to one server; a message that names no audience still reaches both. A reply that fails tells
 * the client an error id in production.
 */
import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { z } from '@frontmcp/lazy-zod';
import { Client, StreamableHTTPClientTransport } from '@frontmcp/protocol/client';
import {
  App,
  Channel,
  ChannelContext,
  FrontMcpInstance,
  LogLevel,
  ScopeEntry,
  Tool,
  ToolContext,
  type ChannelNotification,
} from '@frontmcp/sdk';

const ISSUER = 'https://idp.example.com';

@Channel({ name: 'orders', source: { type: 'manual' } })
class OrdersChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    return { content: String(payload) };
  }
}

@Channel({ name: 'support', source: { type: 'manual' }, twoWay: true })
class SupportChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    return { content: String(payload) };
  }

  override async onReply(): Promise<void> {
    throw new Error('connect ECONNREFUSED 10.0.0.7');
  }
}

@Channel({ name: 'acme-news', source: { type: 'manual' }, audience: { tenantId: 'acme' } })
class AcmeNewsChannel extends ChannelContext {
  async onEvent(payload: unknown): Promise<ChannelNotification> {
    return { content: String(payload) };
  }
}

@Tool({
  name: 'announce',
  inputSchema: { channel: z.string(), text: z.string(), tenantId: z.string().optional() },
})
class AnnounceTool extends ToolContext {
  async execute({ channel, text, tenantId }: { channel: string; text: string; tenantId?: string }) {
    const options = tenantId === undefined ? {} : { audience: { tenantId } };
    await this.get(ScopeEntry).channelNotifications?.send(channel, text, {}, options);
    return { ok: true };
  }
}

@App({ id: 'shop', name: 'Shop', channels: [OrdersChannel, SupportChannel, AcmeNewsChannel], tools: [AnnounceTool] })
class ShopApp {}

describe('the audience of a channel message, over HTTP', () => {
  let server: http.Server;
  let signToken: (subject: string, tenant: string) => Promise<string>;
  const clients: Client[] = [];

  beforeAll(async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    signToken = (subject, tenant) =>
      new SignJWT({ org: tenant })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(ISSUER)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey);
    const handler = (await FrontMcpInstance.createHandler({
      info: { name: 'channel-audience', version: '1.0.0' },
      apps: [ShopApp],
      channels: { enabled: true },
      auth: {
        mode: 'transparent',
        provider: ISSUER,
        providerConfig: { jwks: { keys: [jwk] } },
        requireAudience: false,
        tenant: 'org',
      },
      logging: { level: LogLevel.Off },
    } as never)) as http.RequestListener;
    server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function signIn(subject: string, tenant: string) {
    const received: string[] = [];
    const client = new Client(
      { name: 'channel-client', version: '1.0.0' },
      { capabilities: { experimental: { 'claude/channel': {} } } },
    );
    client.fallbackNotificationHandler = async ({ method, params }) => {
      if (method === 'notifications/claude/channel') received.push(String(params?.['content']));
    };
    clients.push(client);
    const headers = { authorization: `Bearer ${await signToken(subject, tenant)}` };
    const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
    return { client, received };
  }

  async function until(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  }

  it('decides which of two tenants gets it, and a message without one reaches both', async () => {
    const ada = await signIn('ada', 'acme');
    const bob = await signIn('bob', 'globex');
    const announce = (args: Record<string, unknown>) => ada.client.callTool({ name: 'announce', arguments: args });

    await announce({ channel: 'orders', text: 'for globex', tenantId: 'globex' });
    await announce({ channel: 'acme-news', text: 'for acme' });
    await announce({ channel: 'orders', text: 'for all' });
    await until(() => ada.received.includes('for all') && bob.received.includes('for all'));

    expect(ada.received).toEqual(['for acme', 'for all']);
    expect(bob.received).toEqual(['for globex', 'for all']);
  });

  it('is answered in production without the text of a reply that failed', async () => {
    const { client } = await signIn('ada', 'acme');
    const nodeEnv = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';

    const answer = await client
      .callTool({ name: 'channel-reply', arguments: { channel_name: 'support', text: 'hello' } })
      .finally(() => (process.env['NODE_ENV'] = nodeEnv));

    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer.content)).toMatch(/Failed to send reply to channel .*error ID: err_/);
    expect(JSON.stringify(answer.content)).not.toContain('10.0.0.7');
  });
});
