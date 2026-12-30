/**
 * E2E: two apps with an endpoint each, one event name and one events store. Under `future.eventKeysByApp` the event of
 * one app is delivered to the subscriptions made at that app's endpoint only; without it the apps share them.
 */
import * as http from 'node:http';
import { type AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { z } from '@frontmcp/lazy-zod';
import { Client, StreamableHTTPClientTransport } from '@frontmcp/protocol/client';
import { App, event, FrontMcpInstance, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';
import { WebhookReceiver } from '@frontmcp/testing';
import { base64urlEncode, generateStandardWebhookSecret, mkdtemp, randomBytes, rm } from '@frontmcp/utils';

const ISSUER = 'https://idp.example.com';
const reportReady = event({ name: 'report.ready', payloadSchema: { text: z.string() } });

@Tool({ name: 'finish_report', inputSchema: { text: z.string() } })
class FinishReportTool extends ToolContext {
  async execute({ text }: { text: string }) {
    const { matched } = await this.events.publish(reportReady, { text });
    return { matched };
  }
}

@App({ id: 'desk', name: 'desk', events: [reportReady], tools: [FinishReportTool] })
class DeskApp {}

@App({ id: 'partners', name: 'partners', events: [reportReady], tools: [FinishReportTool] })
class PartnersApp {}

describe('events of apps with an endpoint of their own, over HTTP', () => {
  const secret = generateStandardWebhookSecret();
  const secretBefore = process.env['MCP_EVENTS_SECRET'];
  let directory: string;
  let receiver: WebhookReceiver;
  let server: http.Server;
  let token: string;
  let jwk: object;
  const clients: Client[] = [];

  beforeAll(async () => {
    // A value made for this run: the store refuses to keep webhook secrets without one
    process.env['MCP_EVENTS_SECRET'] = base64urlEncode(randomBytes(32));
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    token = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setSubject('ada')
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
    receiver = new WebhookReceiver({ secrets: [secret] });
    await receiver.start();
  });

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'demo-e2e-events-apps-'));
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });

  afterAll(async () => {
    await receiver.stop();
    if (secretBefore === undefined) delete process.env['MCP_EVENTS_SECRET'];
    else process.env['MCP_EVENTS_SECRET'] = secretBefore;
  });

  async function serve(eventKeysByApp: boolean): Promise<void> {
    const handler = (await FrontMcpInstance.createHandler({
      info: { name: 'reports', version: '1.0.0' },
      apps: [DeskApp, PartnersApp],
      splitByApp: true,
      auth: {
        mode: 'transparent',
        provider: ISSUER,
        providerConfig: { jwks: { keys: [jwk] } },
        requireAudience: false,
      },
      events: {
        store: { sqlite: { path: path.join(directory, 'events.sqlite') } },
        webhook: { unsafeAllowLocalCallbacks: true },
      },
      future: { eventKeysByApp },
      logging: { level: LogLevel.Off },
    } as never)) as http.RequestListener;
    server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  }

  async function connectTo(app: string): Promise<Client> {
    const client = new Client({ name: `${app}-client`, version: '1.0.0' }, { capabilities: {} });
    clients.push(client);
    const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/${app}`);
    const requestInit = { headers: { authorization: `Bearer ${token}` } };
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit }));
    return client;
  }

  it.each([
    { eventKeysByApp: true, matchedElsewhere: 0 },
    { eventKeysByApp: false, matchedElsewhere: 1 },
  ])('with eventKeysByApp: $eventKeysByApp, the other app reaches $matchedElsewhere of them', async (expected) => {
    await serve(expected.eventKeysByApp);
    const desk = await connectTo('desk');
    const partners = await connectTo('partners');
    const subscription = { name: 'report.ready', arguments: {}, delivery: { url: receiver.url, secret } };
    await desk.request({ method: 'events/subscribe', params: subscription } as never, z.looseObject({}) as never);
    const finish = async (client: Client) =>
      (await client.callTool({ name: 'finish_report', arguments: { text: 'done' } })).structuredContent;

    expect(await finish(desk)).toEqual({ matched: 1 });
    expect(await finish(partners)).toEqual({ matched: expected.matchedElsewhere });
  });
});
