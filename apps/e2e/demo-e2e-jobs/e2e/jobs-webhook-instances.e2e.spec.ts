/**
 * E2E: two processes of one server on one SQLite file. A signed webhook request starts one run in both of them
 * together, whether they get it one after the other or at the same moment; requests signed apart each start their own.
 */
import * as os from 'node:os';
import * as path from 'node:path';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';
import { bytesToHex, hmacSha256, mkdtemp, randomBytes, rm } from '@frontmcp/utils';

const encoder = new TextEncoder();
const DEPLOY_SECRET = bytesToHex(randomBytes(32));

interface SignedRequest {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
}

/** A request to the deploy webhook for `ref`, signed now. */
function signedRequest(ref: string): SignedRequest {
  const body = JSON.stringify({ ref });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = bytesToHex(hmacSha256(encoder.encode(DEPLOY_SECRET), encoder.encode(`${timestamp}.${body}`)));
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-frontmcp-timestamp': timestamp,
      'x-frontmcp-signature': `v1=${signature}`,
    },
    body,
  };
}

describe('Webhook workflows of a server with two instances', () => {
  let directory: string;
  const servers: TestServer[] = [];
  const clients: McpTestClient[] = [];

  beforeAll(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'jobs-webhook-instances-'));
    for (let index = 0; index < 2; index++) {
      const server = await TestServer.start({
        command: 'npx tsx apps/e2e/demo-e2e-jobs/src/main.webhook-instances.ts',
        project: 'demo-e2e-jobs',
        env: {
          DEPLOY_WEBHOOK_SECRET: DEPLOY_SECRET,
          RELEASE_WEBHOOK_SECRET: bytesToHex(randomBytes(32)),
          JOBS_SQLITE_PATH: path.join(directory, 'state.sqlite'),
        },
        startupTimeout: 60_000,
      });
      servers.push(server);
      clients.push(await McpTestClient.create({ baseUrl: server.info.baseUrl, publicMode: true }).buildAndConnect());
    }
  }, 120_000);

  afterAll(async () => {
    for (const client of clients) await client.disconnect();
    for (const server of servers) await server.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const send = (index: number, request: SignedRequest) => fetch(`${servers[index].info.baseUrl}/hooks/deploy`, request);

  /** The refs the job recorded in both processes, once `count` are there and no more came for a while. */
  async function refsOf(matches: (ref: string) => boolean, count: number): Promise<string[]> {
    const deadline = Date.now() + 10_000;
    const read = async () => {
      const refs: string[] = [];
      for (const client of clients) {
        const result = await client.tools.call('get-deliveries', {});
        const { deliveries } = result.json<{ deliveries: Array<{ ref: string }> }>();
        refs.push(...deliveries.map(({ ref }) => ref).filter(matches));
      }
      return refs.sort();
    };
    while ((await read()).length < count) {
      if (Date.now() > deadline) throw new Error(`fewer than ${count} deliveries arrived`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    return read();
  }

  it('starts one run for a request the second instance gets after the first', async () => {
    const request = signedRequest('one-after-the-other');

    expect((await send(0, request)).status).toBe(202);
    const refused = await send(1, request);

    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: 'Unauthorized' });
    expect(await refsOf((ref) => ref === 'one-after-the-other', 1)).toEqual(['one-after-the-other']);
  });

  it('starts one run for a request both instances get at the same moment', async () => {
    const refs = Array.from({ length: 10 }, (_, index) => `at-once-${index}`);

    for (const ref of refs) {
      const request = signedRequest(ref);
      const responses = await Promise.all([send(0, request), send(1, request), send(0, request), send(1, request)]);
      expect(responses.map(({ status }) => status).sort()).toEqual([202, 401, 401, 401]);
    }

    expect(await refsOf((ref) => ref.startsWith('at-once-'), refs.length)).toEqual(refs);
  });

  it('starts a run on each instance for requests signed apart', async () => {
    expect((await send(0, signedRequest('apart-0'))).status).toBe(202);
    expect((await send(1, signedRequest('apart-1'))).status).toBe(202);

    expect(await refsOf((ref) => ref.startsWith('apart-'), 2)).toEqual(['apart-0', 'apart-1']);
  });
});
