import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, type FrontMcpConfigInput } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { type EventDeliveryOutcome, type EventDeliveryRecord } from '../delivery/event-outbox';
import { type EventSubscriptionRecord } from '../subscription/event-subscription.store';
import { type EventSubscriptions } from '../subscription/event-subscriptions';

const SECRET = generateStandardWebhookSecret();
const orderCreated = event({ name: 'order.created', payloadSchema: { orderId: z.string() } });

@App({ id: 'shop', name: 'Shop', events: [orderCreated] })
class ShopApp {}

/**
 * With `auth.tenant`, a webhook subscription stored before owner keys had the tenant (no `tenantKeyed`) is ended the
 * first time it would be served: nothing more is sent to it, and its callback is told access ended.
 */
describe('webhook subscriptions stored before owner keys had the tenant', () => {
  let receiver: http.Server;
  let callback: string;
  const received: Array<{ type?: string; name?: string }> = [];
  let nextSubscription = 1;

  async function startScope(tenant?: string): Promise<Scope> {
    const { instance } = await createTestFetchServer({
      info: { name: 'event-tenant-keys', version: '1.0.0' },
      apps: [ShopApp],
      auth: { mode: 'local', ...(tenant && { tenant }) } as never,
      events: { webhook: { unsafeAllowLocalCallbacks: true } },
    } as FrontMcpConfigInput);
    return instance.getScopes()[0] as Scope;
  }

  const subscriptionsOf = (scope: Scope) => scope.events?.subscriptions as EventSubscriptions;

  async function stored(scope: Scope, overrides: Partial<EventSubscriptionRecord> = {}) {
    const now = Date.now();
    const record: EventSubscriptionRecord = {
      id: `sub_${String(nextSubscription++).padStart(4, '0')}`,
      principalKey: 'principal:https://idp.example#nour',
      subscriber: { sub: 'nour', roles: [], permissions: [], scopes: [], claims: {} },
      eventName: 'order.created',
      arguments: {},
      argumentsKey: '{}',
      delivery: { mode: 'webhook', url: callback, secret: SECRET },
      dialect: 'sep-3415',
      createdAt: now,
      updatedAt: now,
      expiresAt: null,
      verifiedAt: now,
      lastAuthorizedAt: now,
      active: true,
      status: {},
      ...overrides,
    };
    await subscriptionsOf(scope).store.upsert(record);
    return record;
  }

  async function settled(): Promise<typeof received> {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return received;
  }

  beforeAll(async () => {
    receiver = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        received.push(body ? (JSON.parse(body) as { type?: string; name?: string }) : {});
        response.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    callback = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hooks/mcp`;
  });

  beforeEach(() => {
    received.length = 0;
  });

  afterAll(async () => {
    await new Promise((resolve) => receiver.close(resolve));
  });

  describe('with auth.tenant', () => {
    let scope: Scope;

    beforeAll(async () => {
      scope = await startScope('org_id');
    });

    afterAll(async () => {
      await scope.dispose();
    });

    it('marks only what it stores now, and takes one without the mark as stored before', async () => {
      const subscriptions = subscriptionsOf(scope);
      expect(subscriptions.keysByTenant).toBe(true);
      expect(await subscriptions.isStoredWithoutTenant({})).toBe(true);
      expect(await subscriptions.isStoredWithoutTenant({ tenantKeyed: true })).toBe(false);
    });

    it('ends a subscription without the mark when an event is published, and delivers the event to none of it', async () => {
      const legacy = await stored(scope);
      const current = await stored(scope, { tenantKeyed: true });

      await scope.events?.publisher?.publish('order.created', { orderId: 'o-1' });

      await expect(subscriptionsOf(scope).store.get(legacy.id)).resolves.toBeUndefined();
      await expect(subscriptionsOf(scope).store.get(current.id)).resolves.toBeDefined();
      const types = (await settled()).map((body) => body.type ?? body.name);
      expect(types.filter((type) => type === 'terminated')).toHaveLength(1);
      expect(types.filter((type) => type === 'order.created')).toHaveLength(1);
    });

    it('drops a delivery queued for a subscription without the mark, and ends it', async () => {
      const legacy = await stored(scope);
      const delivery: EventDeliveryRecord = {
        id: 'dlv_legacy',
        kind: 'event',
        subscriptionId: legacy.id,
        eventName: 'order.created',
        body: JSON.stringify({ eventId: 'evt_1', name: 'order.created', data: { orderId: 'o-2' } }),
        webhookId: 'msg_legacy',
        attempt: 0,
        nextAttemptAt: Date.now(),
        firstAttemptAt: Date.now(),
        leaseOwner: 'spec',
        leaseUntil: Date.now() + 60_000,
      };

      const outcome: EventDeliveryOutcome = await scope.runFlowForOutput('events:deliver', { delivery });

      expect(outcome).toMatchObject({ result: 'dropped', reason: 'gone' });
      await expect(subscriptionsOf(scope).store.get(legacy.id)).resolves.toBeUndefined();
      expect((await settled()).some((body) => body.name === 'order.created')).toBe(false);
    });
    it('still serves the other subscriptions when ending one without the mark fails', async () => {
      const store = subscriptionsOf(scope).store;
      const legacy = await stored(scope);
      const current = await stored(scope, { tenantKeyed: true });
      const marked = (await store.listByEvent('order.created')).filter((record) => record.tenantKeyed).length;
      const failing = jest.spyOn(store, 'delete').mockRejectedValueOnce(new Error('store unavailable'));

      try {
        await scope.events?.publisher?.publish('order.created', { orderId: 'o-4' });
        const types = (await settled()).map((body) => body.type ?? body.name);
        expect(types.filter((type) => type === 'order.created')).toHaveLength(marked);
        expect(types).not.toContain('terminated');
        await expect(store.get(legacy.id)).resolves.toBeDefined();
        await expect(store.get(current.id)).resolves.toBeDefined();
      } finally {
        failing.mockRestore();
        await store.delete(legacy.id);
        await store.delete(current.id);
      }
    });

    it('fails the delivery attempt when ending a subscription without the mark fails, so the outbox tries again', async () => {
      const store = subscriptionsOf(scope).store;
      const legacy = await stored(scope);
      const failing = jest.spyOn(store, 'delete').mockRejectedValueOnce(new Error('store unavailable'));
      const delivery: EventDeliveryRecord = {
        id: 'dlv_failing',
        kind: 'event',
        subscriptionId: legacy.id,
        eventName: 'order.created',
        body: JSON.stringify({ eventId: 'evt_2', name: 'order.created', data: { orderId: 'o-5' } }),
        webhookId: 'msg_failing',
        attempt: 0,
        nextAttemptAt: Date.now(),
        firstAttemptAt: Date.now(),
        leaseOwner: 'spec',
        leaseUntil: Date.now() + 60_000,
      };

      try {
        await expect(scope.runFlowForOutput('events:deliver', { delivery })).rejects.toThrow('store unavailable');
        await expect(store.get(legacy.id)).resolves.toBeDefined();
        expect((await settled()).some((body) => body.name === 'order.created')).toBe(false);
      } finally {
        failing.mockRestore();
        await store.delete(legacy.id);
      }
    });
  });

  describe('without auth.tenant', () => {
    let scope: Scope;

    beforeAll(async () => {
      scope = await startScope();
    });

    afterAll(async () => {
      await scope.dispose();
    });

    it('stores and serves subscriptions as before', async () => {
      const subscriptions = subscriptionsOf(scope);
      expect(subscriptions.keysByTenant).toBe(false);
      const record = await stored(scope);

      await scope.events?.publisher?.publish('order.created', { orderId: 'o-3' });

      await expect(subscriptions.store.get(record.id)).resolves.toBeDefined();
      expect((await settled()).map((body) => body.name)).toContain('order.created');
    });

    it('ends one of an owner whose token has no issuer, unless its key says so', async () => {
      const { store } = subscriptionsOf(scope);
      const owner = { sub: 'nour', principalIssuer: '' };
      const earlier = await stored(scope, { owner, principalKey: 'principal:nour' });
      const again = await stored(scope, { owner, principalKey: 'issuerless-principal:nour' });
      const ofTheHost = await stored(scope, { owner: { sub: 'nour' }, principalKey: 'principal:nour' });

      for (const orderId of ['o-6', 'o-7']) await scope.events?.publisher?.publish('order.created', { orderId });

      const kept = (await store.listByEvent('order.created')).map(({ id }) => id);
      expect([earlier, again, ofTheHost].map(({ id }) => kept.includes(id))).toEqual([false, true, true]);
      const types = (await settled()).map((body) => body.type ?? body.name);
      expect(types.filter((type) => type === 'terminated')).toHaveLength(1);
      expect(types.filter((type) => type === 'order.created')).toHaveLength(kept.length * 2);
    });
  });
});
