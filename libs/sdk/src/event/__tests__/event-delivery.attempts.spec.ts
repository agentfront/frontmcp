/** The attempts of a webhook delivery, with the hooks of a plugin in them. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import * as utils from '@frontmcp/utils';
import { type OutboundResult } from '@frontmcp/utils';

import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, Plugin, type FrontMcpConfigInput } from '../../common';
import { EventDeliverHook } from '../../index';
import { type Scope } from '../../scope/scope.instance';
import type EventRegistry from '../event.registry';

jest.setTimeout(30_000);

jest.mock('@frontmcp/utils', () => ({ ...jest.requireActual('@frontmcp/utils'), sendOutboundRequest: jest.fn() }));

const audited: string[] = [];
const orderCreated = event({ name: 'order.created', payloadSchema: { text: z.string() } });

@Plugin({ name: 'order-audit' })
class OrderAuditPlugin {
  @EventDeliverHook.Did('loadSubscription')
  async loaded() {
    await new Promise((resolve) => setImmediate(resolve));
    audited.push('attempt');
  }
}

@App({ id: 'shop', name: 'Shop', events: [orderCreated] })
class ShopApp {}

describe('the attempts of a delivery', () => {
  const sendOutbound = jest.mocked(utils.sendOutboundRequest);
  const answered = (status: number): OutboundResult => ({
    answered: true,
    status,
    body: '',
    bodyTruncated: false,
    headers: {},
  });
  const sentTo = () => sendOutbound.mock.calls.map(([{ url }]) => url.split('/').at(-1));
  let scope: Scope;
  const registry = () => scope.events as EventRegistry & Required<Pick<EventRegistry, 'publisher' | 'subscriptions'>>;

  beforeEach(async () => {
    audited.length = 0;
    sendOutbound.mockReset().mockResolvedValue(answered(200));
    const { instance } = await createTestFetchServer({
      info: { name: 'shop', version: '1.0.0' },
      apps: [ShopApp],
      plugins: [OrderAuditPlugin],
      auth: { mode: 'local' },
      events: { webhook: { delivery: { concurrency: 1, backoffMs: 10 } } },
    } as unknown as FrontMcpConfigInput);
    scope = instance.getScopes()[0] as Scope;
  });

  afterEach(() => scope.dispose());

  async function subscribe(owner: string): Promise<void> {
    const now = Date.now();
    await registry().subscriptions.store.upsert({
      id: `sub_${owner}`,
      principalKey: `principal:${owner}`,
      subscriber: { sub: owner, roles: [], permissions: [], scopes: [], claims: {} },
      eventName: 'order.created',
      arguments: {},
      argumentsKey: '{}',
      delivery: {
        mode: 'webhook',
        url: `https://hooks.example.com/${owner}`,
        secret: utils.generateStandardWebhookSecret(),
      },
      dialect: 'sep-3415',
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 3_600_000,
      verifiedAt: now,
      lastAuthorizedAt: now,
      active: true,
      status: {},
    });
  }

  async function allDelivered(): Promise<void> {
    for (let waited = 0; (await registry().outbox?.depth()) && waited < 5_000; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await expect(registry().outbox?.depth()).resolves.toBe(0);
  }

  it('makes another one after an attempt that failed', async () => {
    sendOutbound.mockResolvedValueOnce(answered(503));
    await subscribe('ada');

    await registry().publisher.publish(orderCreated, { text: 'an order' });
    await allDelivered();

    expect(sentTo()).toEqual(['ada', 'ada']);
    expect(audited).toHaveLength(2);
  });

  it('makes the next delivery once the hooks of an attempt returned', async () => {
    await subscribe('ada');
    await subscribe('ben');

    await registry().publisher.publish(orderCreated, { text: 'an order' });
    await allDelivered();

    expect(sentTo().sort()).toEqual(['ada', 'ben']);
    expect(audited).toHaveLength(2);
  });
});
