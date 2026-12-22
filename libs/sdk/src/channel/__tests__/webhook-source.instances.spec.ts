/**
 * Two instances of one server on one SQLite file, the server's own or its `events.store`: a signed request to a webhook
 * channel reaches the channel once, whichever of them gets it, and a request signed for one endpoint takes nothing from
 * another one of the same name.
 */
import 'reflect-metadata';

import * as os from 'node:os';
import * as path from 'node:path';

import { z } from '@frontmcp/lazy-zod';
import { SqliteStorageAdapter } from '@frontmcp/storage-sqlite';
import { mkdtemp, rm } from '@frontmcp/utils';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  App,
  Channel,
  ChannelContext,
  event,
  Job,
  JobContext,
  Workflow,
  type ChannelNotification,
  type ChannelWebhookRequest,
  type FrontMcpConfigInput,
} from '../../common';
import { signWorkflowWebhook } from '../../workflow/trigger/workflow-webhook.signature';

const SECRET = 'channel-instances-secret-0123456789abcdef';

const received: Array<{ channel: string; body: unknown }> = [];
let verifyAnswer = true;

function signedChannel(name: string) {
  @Channel({
    name,
    source: {
      type: 'webhook',
      path: `/hooks/${name}`,
      auth: { type: 'hmac', secret: SECRET },
      verify: () => verifyAnswer,
    },
  })
  class SignedChannel extends ChannelContext {
    async onEvent(payload: unknown): Promise<ChannelNotification> {
      received.push({ channel: name, body: (payload as ChannelWebhookRequest).body });
      return { content: `${name} got it` };
    }
  }
  return SignedChannel;
}

@Job({ name: 'deploy-step', inputSchema: {}, outputSchema: {} })
class DeployStepJob extends JobContext {
  async execute() {
    return {};
  }
}

@Workflow({
  name: 'deploys',
  trigger: 'webhook',
  webhook: { path: '/workflows/webhook/deploys', secret: SECRET },
  steps: [{ id: 'step', jobName: 'deploy-step' }],
})
class DeploysWorkflow {}

const deployed = event({ name: 'deployed', payloadSchema: { ref: z.string() } });

@App({
  id: 'hooks',
  name: 'Hooks',
  channels: [signedChannel('deploys'), signedChannel('alerts')],
  jobs: [DeployStepJob],
  workflows: [DeploysWorkflow],
  events: [deployed],
})
class HooksApp {}

const config: FrontMcpConfigInput = {
  info: { name: 'channel-instances', version: '1.0.0' },
  apps: [HooksApp],
  channels: { enabled: true },
  jobs: { enabled: true },
};

const publishEndpoint = { enabled: true, secret: SECRET };
const stores: Array<[string, (file: string) => Partial<FrontMcpConfigInput>]> = [
  ["the server's own sqlite", (file) => ({ sqlite: { path: file }, events: { publishEndpoint } })],
  ['events.store', (file) => ({ events: { store: { sqlite: { path: file } }, publishEndpoint } })],
];

interface SignedRequest {
  body: string;
  headers: Record<string, string>;
}

function signed(body: string): SignedRequest {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signWorkflowWebhook(SECRET, timestamp, new TextEncoder().encode(body));
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'x-frontmcp-timestamp': timestamp,
      'x-frontmcp-signature': signature,
    },
  };
}

function send({ handler }: TestFetchServer, target: string, { body, headers }: SignedRequest): Promise<Response> {
  return handler(new Request(`http://localhost${target}`, { method: 'POST', headers, body }));
}

describe.each(stores)('a signed webhook channel on two instances that share %s', (_label, configOn) => {
  let directory: string;
  let first: TestFetchServer;
  let second: TestFetchServer;

  beforeEach(async () => {
    received.length = 0;
    verifyAnswer = true;
    directory = await mkdtemp(path.join(os.tmpdir(), 'channel-instances-'));
    const onFile = { ...config, ...configOn(path.join(directory, 'state.sqlite')) };
    first = await createTestFetchServer(onFile);
    second = await createTestFetchServer(onFile);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const { instance } of [first, second]) await instance.shutdown();
    await rm(directory, { recursive: true, force: true });
  });

  it('delivers a request once that the second one gets after the first', async () => {
    const request = signed('{"ref":"main"}');

    expect((await send(first, '/hooks/deploys', request)).status).toBe(200);
    const refused = await send(second, '/hooks/deploys', request);

    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ ok: false, error: 'Unauthorized' });
    expect(received).toEqual([{ channel: 'deploys', body: { ref: 'main' } }]);
  });

  it('delivers a request once that both get at the same moment', async () => {
    for (const ref of ['a', 'b', 'c', 'd', 'e']) {
      const request = signed(JSON.stringify({ ref }));
      const responses = await Promise.all([
        send(first, '/hooks/deploys', request),
        send(second, '/hooks/deploys', request),
      ]);

      expect(responses.map(({ status }) => status).sort()).toEqual([200, 401]);
    }
    expect(received.map(({ body }) => (body as { ref: string }).ref)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('refuses a request on the second one that `verify` refused on the first', async () => {
    const request = signed('{"ref":"main"}');
    verifyAnswer = false;
    expect((await send(first, '/hooks/deploys', request)).status).toBe(401);
    verifyAnswer = true;

    expect((await send(second, '/hooks/deploys', request)).status).toBe(401);
    expect(received).toEqual([]);
  });

  it('takes one signed request at each endpoint: two channels, a workflow of one name, the publish endpoint', async () => {
    const request = signed('{"name":"deployed","data":{"ref":"main"}}');

    expect((await send(first, '/hooks/deploys', request)).status).toBe(200);
    expect((await send(second, '/hooks/alerts', request)).status).toBe(200);
    expect((await send(second, '/workflows/webhook/deploys', request)).status).toBe(202);
    expect((await send(second, '/events/publish', request)).status).toBe(202);
    expect(received.map(({ channel }) => channel)).toEqual(['deploys', 'alerts']);
  });

  it('answers 503 and delivers nothing while the store does not claim the request', async () => {
    const request = signed('{"ref":"main"}');
    jest.spyOn(SqliteStorageAdapter.prototype, 'setIfAbsent').mockRejectedValueOnce(new Error('disk I/O error'));

    const response = await send(first, '/hooks/deploys', request);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      ok: false,
      error: 'The request was not taken; sign it again and retry later',
    });
    expect(received).toEqual([]);
    expect((await send(first, '/hooks/deploys', request)).status).toBe(200);
  });
});
