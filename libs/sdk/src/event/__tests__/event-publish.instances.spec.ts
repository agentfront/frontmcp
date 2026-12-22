/**
 * Two instances of one server on one store, `events.store` or the server's own: a signed publish request publishes
 * once, whichever of them gets it, also when each has an `events.store` of its own beside the shared one.
 */
import 'reflect-metadata';

import * as os from 'node:os';
import * as path from 'node:path';

import { z } from '@frontmcp/lazy-zod';
import { SqliteStorageAdapter } from '@frontmcp/storage-sqlite';
import { mkdtemp, rm } from '@frontmcp/utils';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, LogLevel, Plugin, type FlowCtxOf, type FrontMcpConfigInput } from '../../common';
import { EventPublishHook } from '../../index';
import { signWorkflowWebhook } from '../../workflow/trigger/workflow-webhook.signature';

const SECRET = 'publish-instances-secret-0123456789abcdef';

const orderCreated = event({ name: 'order.created', payloadSchema: { orderId: z.string() } });

const published = jest.fn();

/** Records what reaches `events:publish`. */
@Plugin({ name: 'publish-audit' })
class PublishAuditPlugin {
  @EventPublishHook.Did('validate')
  recordPublish(ctx: FlowCtxOf<'events:publish'>) {
    published(ctx.rawInput.occurrence.data);
  }
}

@App({ id: 'shop', name: 'Shop', events: [orderCreated] })
class ShopApp {}

/** A signed request that publishes an order. */
function signedOrder(orderId: string): Request {
  const body = JSON.stringify({ name: 'order.created', data: { orderId } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  return new Request('http://localhost/events/publish', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-frontmcp-timestamp': timestamp,
      'x-frontmcp-signature': signWorkflowWebhook(SECRET, timestamp, new TextEncoder().encode(body)),
    },
    body,
  });
}

const publishEndpoint = { enabled: true, secret: SECRET };
/** The config of an instance, from the file both share and one of its own. */
const stores: Array<[string, (file: string, ownFile: string) => Partial<FrontMcpConfigInput>]> = [
  ['events.store', (file) => ({ events: { store: { sqlite: { path: file } }, publishEndpoint } })],
  ["the server's own sqlite", (file) => ({ sqlite: { path: file }, events: { publishEndpoint } })],
  [
    "the server's own sqlite, each with an events.store of its own",
    (file, ownFile) => ({ sqlite: { path: file }, events: { store: { sqlite: { path: ownFile } }, publishEndpoint } }),
  ],
];

describe.each(stores)('a signed publish request on two instances that share %s', (_label, configOn) => {
  let directory: string;
  let first: TestFetchServer;
  let second: TestFetchServer;

  beforeEach(async () => {
    published.mockClear();
    directory = await mkdtemp(path.join(os.tmpdir(), 'publish-instances-'));
    const start = (ownFile: string) =>
      createTestFetchServer({
        info: { name: 'publish-instances', version: '1.0.0' },
        apps: [ShopApp],
        plugins: [PublishAuditPlugin],
        ...configOn(path.join(directory, 'state.sqlite'), path.join(directory, ownFile)),
      });
    first = await start('first.sqlite');
    second = await start('second.sqlite');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const { instance } of [first, second]) await instance.shutdown();
    await rm(directory, { recursive: true, force: true });
  });

  it('publishes once when the second one gets it after the first', async () => {
    const request = signedOrder('o-1');
    const again = request.clone();

    expect((await first.handler(request)).status).toBe(202);
    const refused = await second.handler(again);

    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: 'Unauthorized' });
    expect(published.mock.calls).toEqual([[{ orderId: 'o-1' }]]);
  });

  it('publishes once when both get it at the same moment', async () => {
    for (const orderId of ['a', 'b', 'c', 'd', 'e']) {
      const request = signedOrder(orderId);
      const responses = await Promise.all([first.handler(request.clone()), second.handler(request.clone())]);

      expect(responses.map(({ status }) => status).sort()).toEqual([202, 401]);
    }
    expect(published.mock.calls.map(([data]) => data.orderId)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('answers 503 and publishes nothing while the store does not claim it', async () => {
    const request = signedOrder('o-1');
    const later = request.clone();
    jest.spyOn(SqliteStorageAdapter.prototype, 'setIfAbsent').mockRejectedValueOnce(new Error('disk I/O error'));

    const response = await first.handler(request);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'The request was not taken; sign it again and retry later' });
    expect(published).not.toHaveBeenCalled();
    expect((await first.handler(later)).status).toBe(202);
  });
});

describe('the startup warning about a top-level sqlite nothing uses', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'publish-sqlite-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  /** What a server logs at startup about its top-level `sqlite`. */
  async function warningsWith(config: Partial<FrontMcpConfigInput>): Promise<string[]> {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { instance } = await createTestFetchServer({
      info: { name: 'publish-sqlite', version: '1.0.0' },
      apps: [ShopApp],
      logging: { level: LogLevel.Warn },
      sqlite: { path: path.join(directory, 'state.sqlite') },
      transport: { persistence: false },
      tasks: { enabled: false },
      ...config,
    });
    await instance.shutdown();
    return warn.mock.calls.map((args) => args.join(' ')).filter((line) => line.includes('no subsystem consumes it'));
  }

  it('is left out when the signed publish requests are kept in it', async () => {
    expect(await warningsWith({ events: { publishEndpoint } })).toEqual([]);
  });

  it('is given without a signed publish endpoint', async () => {
    expect(await warningsWith({ events: { enabled: true } })).toHaveLength(1);
  });

  it('is given when they are kept in the SQLite of jobs.store', async () => {
    const jobs = { enabled: true, store: { sqlite: { path: path.join(directory, 'jobs.sqlite') } } };

    expect(await warningsWith({ jobs, events: { publishEndpoint } })).toHaveLength(1);
  });
});
