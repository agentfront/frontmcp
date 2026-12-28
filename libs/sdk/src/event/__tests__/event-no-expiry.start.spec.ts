/** `events.subscriptions.allowNoExpiry` when a server starts, and when a build reads it without its stores. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

const orderCreated = event({ name: 'order.created', payloadSchema: { orderId: z.string() } });

@App({ id: 'shop', name: 'Shop', events: [orderCreated] })
class ShopApp {}

const config = (store?: Record<string, unknown>) =>
  ({
    info: { name: 'no-expiry', version: '1.0.0' },
    apps: [ShopApp],
    auth: { mode: 'local' },
    events: { subscriptions: { allowNoExpiry: true }, store },
  }) as FrontMcpConfigInput;

describe('subscriptions without expiry', () => {
  const savedSecret = process.env['MCP_EVENTS_SECRET'];

  beforeAll(() => {
    process.env['MCP_EVENTS_SECRET'] = 'an-events-secret-for-specs';
  });

  afterAll(() => {
    if (savedSecret === undefined) delete process.env['MCP_EVENTS_SECRET'];
    else process.env['MCP_EVENTS_SECRET'] = savedSecret;
  });

  it.each([
    ['no store', undefined],
    ['a store in memory', { keyPrefix: 'app:' }],
  ])('stop the start with %s, as they would end with the process', async (_label, store) => {
    await expect(createTestFetchServer(config(store))).rejects.toThrow(
      'events.subscriptions.allowNoExpiry needs events.store.redis or events.store.sqlite, or on Cloudflare Workers ' +
        "events.store.type: 'cloudflare-d1' or 'cloudflare-durable-object'",
    );
  });

  it('start with a store that outlives the process', async () => {
    const { instance } = await createTestFetchServer(config({ sqlite: { path: ':memory:' } }));

    expect(instance.getScopes()).toHaveLength(1);
    await instance.shutdown();
  });

  it.each([
    ['no store', undefined],
    ['a D1 database', { type: 'cloudflare-d1' }],
    ['a Durable Object', { type: 'cloudflare-durable-object' }],
  ])('are read by a build with %s, which opens no store and needs no binding', async (_label, store) => {
    const instance = await FrontMcpInstance.createForManifest(config(store));

    expect(instance.getScopes()).toHaveLength(1);
    await instance.shutdown();
  });
});
