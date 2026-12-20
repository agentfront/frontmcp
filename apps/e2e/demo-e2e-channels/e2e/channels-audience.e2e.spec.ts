/**
 * E2E: channel audiences on the channels app. On a server with `auth.tenant`, a message for more than one session
 * names who it is for: one without an audience reaches no session, one for a tenant reaches that tenant's sessions
 * only, and `'everyone'` reaches every subscribed session. Without `auth.tenant`, a message without an audience
 * reaches every subscribed session, as before.
 */
import { DirectMcpServer, FrontMcpInstance } from '@frontmcp/sdk';

import { serverConfig } from '../src/config';

type ToolResult = { content?: Array<{ type: string; text?: string }> };

const SESSIONS = {
  'acme-session': { sub: 'ada', tenant: 'acme' },
  'globex-session': { sub: 'bob', tenant: 'globex' },
} as const;

async function startWith(tenant: boolean): Promise<DirectMcpServer> {
  const server = await FrontMcpInstance.createDirect({
    ...serverConfig,
    ...(tenant && { auth: { mode: 'local' as const, tenant: 'org_id' } }),
  });
  for (const [sessionId, caller] of Object.entries(SESSIONS)) {
    await server.callTool('register-test-session', { sessionId, channels: ['status-updates'], caller });
  }
  return server;
}

async function contentsOf(server: DirectMcpServer, sessionId: string): Promise<string[]> {
  const result = (await server.callTool('get-session-notifications', { sessionId })) as ToolResult;
  const text = result.content?.find((part) => part.type === 'text')?.text ?? '{}';
  return (JSON.parse(text) as { notifications: Array<{ content: string }> }).notifications.map(
    (entry) => entry.content,
  );
}

async function send(server: DirectMcpServer, content: string, audience?: unknown): Promise<void> {
  await server.callTool('send-channel-notification', {
    channelName: 'status-updates',
    content,
    ...(audience !== undefined && { audience }),
  });
}

describe('Channel audiences on a server with auth.tenant', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    server = await startWith(true);
  });

  afterEach(async () => {
    await server.dispose();
  });

  it('sends a message without an audience to no session', async () => {
    await send(server, 'for whom?');

    expect(await contentsOf(server, 'acme-session')).toEqual([]);
    expect(await contentsOf(server, 'globex-session')).toEqual([]);
  });

  it("sends a message for one tenant to that tenant's session only", async () => {
    await send(server, 'acme maintenance tonight', { tenantId: 'acme' });

    expect(await contentsOf(server, 'acme-session')).toEqual(['acme maintenance tonight']);
    expect(await contentsOf(server, 'globex-session')).toEqual([]);
  });

  it("sends a message for 'everyone' to every subscribed session", async () => {
    await send(server, 'all systems normal', 'everyone');

    expect(await contentsOf(server, 'acme-session')).toEqual(['all systems normal']);
    expect(await contentsOf(server, 'globex-session')).toEqual(['all systems normal']);
  });
});

describe('Channel audiences on a server without auth.tenant', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    server = await startWith(false);
  });

  afterEach(async () => {
    await server.dispose();
  });

  it('sends a message without an audience to every subscribed session, as before', async () => {
    await send(server, 'deploy done');

    expect(await contentsOf(server, 'acme-session')).toEqual(['deploy done']);
    expect(await contentsOf(server, 'globex-session')).toEqual(['deploy done']);
  });
});
