/**
 * E2E: two processes of one server on one SQLite file. A signed request to a webhook channel is delivered once in both
 * of them together, whether they get it one after the other or at the same moment; requests signed apart are each
 * delivered.
 */
import * as os from 'node:os';
import * as path from 'node:path';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';
import { bytesToHex, hmacSha256, mkdtemp, rm } from '@frontmcp/utils';

import { SIGNED_DEPLOY_HOOK_SECRET } from '../src/apps/channels/channels/signed-deploy.channel';

const encoder = new TextEncoder();
const SESSION = 'hook-instances';

interface SignedRequest {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
}

/** A request to the signed deploy channel for `version`, signed now. */
function signedRequest(version: string): SignedRequest {
  const body = JSON.stringify({ status: 'succeeded', version });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = hmacSha256(encoder.encode(SIGNED_DEPLOY_HOOK_SECRET), encoder.encode(`${timestamp}.${body}`));
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-frontmcp-timestamp': timestamp,
      'x-frontmcp-signature': `v1=${bytesToHex(digest)}`,
    },
    body,
  };
}

describe('Signed webhook channel of a server with two instances', () => {
  let directory: string;
  const servers: TestServer[] = [];
  const clients: McpTestClient[] = [];

  beforeAll(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'channels-webhook-instances-'));
    for (let index = 0; index < 2; index++) {
      const server = await TestServer.start({
        command: 'npx tsx apps/e2e/demo-e2e-channels/src/webhook-instances.main.ts',
        project: 'demo-e2e-channels',
        env: { CHANNELS_SQLITE_PATH: path.join(directory, 'state.sqlite') },
        startupTimeout: 60_000,
      });
      servers.push(server);
      clients.push(await McpTestClient.create({ baseUrl: server.info.baseUrl, publicMode: true }).buildAndConnect());
    }
  }, 120_000);

  beforeEach(async () => {
    for (const client of clients) await client.tools.call('register-test-session', { sessionId: SESSION });
  });

  afterEach(async () => {
    for (const client of clients) await client.tools.call('unregister-test-session', { sessionId: SESSION });
  });

  afterAll(async () => {
    for (const client of clients) await client.disconnect();
    for (const server of servers) await server.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const send = (index: number, request: SignedRequest) =>
    fetch(`${servers[index].info.baseUrl}/hooks/signed-deploy`, request);

  /** What the channel delivered in both processes; a request is answered once its notification was sent. */
  async function delivered(): Promise<string[]> {
    const contents: string[] = [];
    for (const client of clients) {
      const result = await client.tools.call('get-session-notifications', { sessionId: SESSION });
      const { notifications } = result.json<{ notifications: Array<{ content: string }> }>();
      contents.push(...notifications.map(({ content }) => content));
    }
    return contents.sort();
  }

  it('delivers a request once that the second instance gets after the first', async () => {
    const request = signedRequest('1.0.0');

    expect((await send(0, request)).status).toBe(200);
    const refused = await send(1, request);

    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ ok: false, error: 'Unauthorized' });
    expect(await delivered()).toEqual(['Signed deploy succeeded: 1.0.0']);
  });

  it('delivers a request once that both instances get at the same moment', async () => {
    const versions = Array.from({ length: 10 }, (_, index) => `2.0.${index}`);

    for (const version of versions) {
      const request = signedRequest(version);
      const responses = await Promise.all([send(0, request), send(1, request), send(0, request), send(1, request)]);
      expect(responses.map(({ status }) => status).sort()).toEqual([200, 401, 401, 401]);
    }

    expect(await delivered()).toEqual(versions.map((version) => `Signed deploy succeeded: ${version}`));
  });

  it('delivers on each instance the requests signed apart', async () => {
    expect((await send(0, signedRequest('3.0.0'))).status).toBe(200);
    expect((await send(1, signedRequest('3.0.1'))).status).toBe(200);

    expect(await delivered()).toEqual(['Signed deploy succeeded: 3.0.0', 'Signed deploy succeeded: 3.0.1']);
  });
});
