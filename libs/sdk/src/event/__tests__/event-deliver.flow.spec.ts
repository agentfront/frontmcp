import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret, signingKeyOf, verifyWebhookSignature } from '@frontmcp/utils';

import { renewBeforeTerminatedNotice } from '../../__test-utils__/helpers/event-terminated-notice.helpers';
import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, Plugin, type FlowCtxOf } from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { PublicMcpError } from '../../errors';
import { EventDeliverHook } from '../../index';
import { type Scope } from '../../scope/scope.instance';
import { type EventDeliveryOutcome, type EventDeliveryRecord, type EventOutbox } from '../delivery/event-outbox';
import { SUSPEND_AFTER_FAILURES } from '../flows/event-deliver.flow';
import { type EventSubscriptionRecord } from '../subscription/event-subscription.store';
import { type EventSubscriptions } from '../subscription/event-subscriptions';

const SECRET = generateStandardWebhookSecret();
const OLD_SECRET = generateStandardWebhookSecret();
const BODY = JSON.stringify({
  eventId: 'evt_1',
  name: 'order.created',
  timestamp: '2026-11-10T10:00:00.000Z',
  data: {},
});

const orderCreated = event({ name: 'order.created', payloadSchema: { orderId: z.string().optional() } });
const reviewAccess = jest.fn(async () => undefined);
const reviewPosted = event({
  name: 'review.posted',
  payloadSchema: { reviewId: z.string().optional() },
  async authorize() {
    await reviewAccess();
  },
});
const attempts = jest.fn();

@Plugin({ name: 'delivery-audit' })
class DeliveryAuditPlugin {
  @EventDeliverHook.Did('classify')
  recordAttempt(ctx: FlowCtxOf<'events:deliver'>) {
    attempts(ctx.state.required.outcome.result);
  }
}

@App({ id: 'shop', name: 'Shop', events: [orderCreated, reviewPosted] })
class ShopApp {}

interface Received {
  headers: http.IncomingHttpHeaders;
  body: string;
}

describe('events:deliver', () => {
  let scope: Scope;
  let receiver: http.Server;
  let callback: string;
  let answerWith = 200;
  let beforeAnswer: (() => Promise<unknown>) | undefined;
  const received: Received[] = [];
  let nextSubscription = 1;

  function subscriptions(): EventSubscriptions {
    return scope.events?.subscriptions as EventSubscriptions;
  }

  async function storedSubscription(
    overrides: Partial<EventSubscriptionRecord> = {},
  ): Promise<EventSubscriptionRecord> {
    const now = Date.now();
    const record: EventSubscriptionRecord = {
      id: `sub_${String(nextSubscription++).padStart(4, '0')}`,
      principalKey: 'principal:ada',
      subscriber: { sub: 'ada', roles: [], permissions: [], scopes: [], claims: {} },
      eventName: 'order.created',
      arguments: {},
      argumentsKey: '{}',
      delivery: { mode: 'webhook', url: callback, secret: SECRET },
      dialect: 'sep-3415',
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 3_600_000,
      verifiedAt: now,
      lastAuthorizedAt: now,
      active: true,
      status: {},
      ...overrides,
    };
    await subscriptions().store.upsert(record);
    return record;
  }

  function deliveryTo(subscriptionId: string, overrides: Partial<EventDeliveryRecord> = {}): EventDeliveryRecord {
    const now = Date.now();
    return {
      id: 'dlv_0001',
      kind: 'event',
      subscriptionId,
      eventName: 'order.created',
      body: BODY,
      webhookId: 'msg_stored',
      attempt: 0,
      nextAttemptAt: now,
      firstAttemptAt: now,
      leaseOwner: 'spec',
      leaseUntil: now + 60_000,
      ...overrides,
    };
  }

  function eventOutbox(): EventOutbox {
    const scopeOutbox = scope.events?.outbox;
    if (!scopeOutbox) throw new Error('the scope has no outbox');
    return scopeOutbox;
  }

  function deliver(delivery: EventDeliveryRecord): Promise<EventDeliveryOutcome> {
    return scope.runFlowForOutput('events:deliver', { delivery });
  }

  beforeAll(async () => {
    receiver = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', async () => {
        received.push({ headers: request.headers, body: Buffer.concat(chunks).toString('utf8') });
        await beforeAnswer?.();
        response.writeHead(answerWith).end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    callback = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hooks/mcp`;

    const { instance } = await createTestFetchServer({
      info: { name: 'event-deliver-flow', version: '1.0.0' },
      apps: [ShopApp],
      plugins: [DeliveryAuditPlugin],
      auth: { mode: 'local' } as never,
      events: { webhook: { unsafeAllowLocalCallbacks: true, delivery: { timeoutMs: 2000 } } },
    });
    scope = instance.getScopes()[0] as Scope;
  });

  beforeEach(() => {
    received.length = 0;
    answerWith = 200;
    beforeAnswer = undefined;
    attempts.mockClear();
  });

  afterAll(async () => {
    await scope.dispose();
    await new Promise((resolve) => receiver.close(resolve));
  });

  describe('an acknowledged delivery', () => {
    it('sends the stored body unchanged, signed, with the subscription id', async () => {
      const subscription = await storedSubscription();
      const before = Math.floor(Date.now() / 1000);

      const outcome = await deliver(deliveryTo(subscription.id));

      expect(outcome).toEqual({ result: 'delivered' });
      expect(received).toHaveLength(1);
      const { headers, body } = received[0];
      expect(body).toBe(BODY);
      expect(headers['content-type']).toBe('application/json');
      expect(headers['x-mcp-subscription-id']).toBe(subscription.id);
      expect(headers['webhook-id']).toBe('msg_stored');
      expect(Number(headers['webhook-timestamp'])).toBeGreaterThanOrEqual(before);
      expect(
        verifyWebhookSignature(
          {
            id: headers['webhook-id'] as string,
            timestamp: headers['webhook-timestamp'] as string,
            signature: headers['webhook-signature'] as string,
            body,
          },
          [signingKeyOf(SECRET)],
        ),
      ).toBe('valid');
    });

    it('records the delivery and clears an earlier failure', async () => {
      const subscription = await storedSubscription({
        status: { lastError: 'http_5xx', failedSince: 1000, failures: 3 },
      });
      const before = Date.now();

      await deliver(deliveryTo(subscription.id));

      const stored = await subscriptions().store.get(subscription.id);
      expect(stored?.status).toEqual({ lastDeliveryAt: expect.any(Number) });
      expect(stored?.status.lastDeliveryAt).toBeGreaterThanOrEqual(before);
    });

    it('signs with the replaced secret too, while its grace runs', async () => {
      const rotating = await storedSubscription({
        delivery: {
          mode: 'webhook',
          url: callback,
          secret: SECRET,
          previousSecret: OLD_SECRET,
          previousSecretUntil: Date.now() + 60_000,
        },
      });
      const rotated = await storedSubscription({
        delivery: {
          mode: 'webhook',
          url: callback,
          secret: SECRET,
          previousSecret: OLD_SECRET,
          previousSecretUntil: Date.now() - 1,
        },
      });

      await deliver(deliveryTo(rotating.id));
      await deliver(deliveryTo(rotated.id));

      const signaturesDuringGrace = String(received[0].headers['webhook-signature']).split(' ');
      const signaturesAfterGrace = String(received[1].headers['webhook-signature']).split(' ');
      expect(signaturesDuringGrace).toHaveLength(2);
      expect(signaturesAfterGrace).toHaveLength(1);
      for (const secret of [SECRET, OLD_SECRET]) {
        const check = verifyWebhookSignature(
          {
            id: received[0].headers['webhook-id'] as string,
            timestamp: received[0].headers['webhook-timestamp'] as string,
            signature: received[0].headers['webhook-signature'] as string,
            body: received[0].body,
          },
          [signingKeyOf(secret)],
        );
        expect(check).toBe('valid');
      }
    });

    it('signs each attempt with a fresh timestamp', async () => {
      const subscription = await storedSubscription();
      jest.useFakeTimers({ now: Date.now(), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout'] });

      await deliver(deliveryTo(subscription.id));
      jest.setSystemTime(Date.now() + 5000);
      await deliver(deliveryTo(subscription.id));
      jest.useRealTimers();

      const [first, second] = received.map((request) => Number(request.headers['webhook-timestamp']));
      expect(second - first).toBe(5);
      expect(received[0].headers['webhook-id']).toBe(received[1].headers['webhook-id']);
      expect(received[0].headers['webhook-signature']).not.toBe(received[1].headers['webhook-signature']);
    });
  });

  describe('a refused delivery', () => {
    it.each([410, 413])('is dropped without a retry when the callback answers %d', async (status) => {
      const subscription = await storedSubscription();
      answerWith = status;

      const outcome = await deliver(deliveryTo(subscription.id));

      expect(outcome).toEqual({ result: 'dropped', reason: 'refused' });
      const stored = await subscriptions().store.get(subscription.id);
      expect(stored?.status).toEqual({ lastError: 'http_4xx' });
      expect(stored?.active).toBe(true);
    });
  });

  describe('a failed delivery', () => {
    it.each([
      [500, 'http_5xx'],
      [404, 'http_4xx'],
      [302, 'http_4xx'],
    ])('answers failed with the category for a %d', async (status, category) => {
      const subscription = await storedSubscription();
      answerWith = status;
      const before = Date.now();

      const outcome = await deliver(deliveryTo(subscription.id));

      expect(outcome).toEqual({ result: 'failed', category });
      const stored = await subscriptions().store.get(subscription.id);
      expect(stored?.status).toEqual({ lastError: category, failedSince: expect.any(Number), failures: 1 });
      expect(stored?.status.failedSince).toBeGreaterThanOrEqual(before);
    });

    it('answers failed for a callback nobody listens on', async () => {
      const closed = http.createServer();
      await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
      const { port } = closed.address() as AddressInfo;
      await new Promise((resolve) => closed.close(resolve));
      const subscription = await storedSubscription({
        delivery: { mode: 'webhook', url: `http://127.0.0.1:${port}/hooks/mcp`, secret: SECRET },
      });

      await expect(deliver(deliveryTo(subscription.id))).resolves.toEqual({
        result: 'failed',
        category: 'connection_refused',
      });
    });

    it('keeps the time of the first failure and counts the failures in a row', async () => {
      const subscription = await storedSubscription({
        status: { failedSince: 1000, failures: 4, lastError: 'timeout' },
      });
      answerWith = 503;

      await deliver(deliveryTo(subscription.id));

      await expect(subscriptions().store.get(subscription.id)).resolves.toMatchObject({
        status: { lastError: 'http_5xx', failedSince: 1000, failures: 5 },
      });
    });

    it('suspends the subscription at the twentieth failure in a row, and waits from then on', async () => {
      const subscription = await storedSubscription({
        status: { failedSince: 1000, failures: SUSPEND_AFTER_FAILURES - 1 },
      });
      answerWith = 500;
      const before = Date.now();

      const failing = await deliver(deliveryTo(subscription.id));
      const sentBeforeWaiting = received.length;
      const waiting = await deliver(deliveryTo(subscription.id));

      expect(failing).toEqual({ result: 'failed', category: 'http_5xx' });
      expect(waiting).toEqual({ result: 'waiting' });
      expect(received).toHaveLength(sentBeforeWaiting);
      const stored = await subscriptions().store.get(subscription.id);
      expect(stored?.active).toBe(false);
      expect(stored?.status.failures).toBe(SUSPEND_AFTER_FAILURES);
      expect(stored?.status.suspendedSince).toBeGreaterThanOrEqual(before);
    });
  });

  it('records the answer only on the subscription it was sent for, not on one stored anew under its id meanwhile', async () => {
    const subscription = await storedSubscription();
    const successor = { ...subscription, createdAt: subscription.createdAt + 1, updatedAt: subscription.updatedAt + 1 };
    beforeAnswer = () => subscriptions().store.upsert(successor);
    answerWith = 500;

    await expect(deliver(deliveryTo(subscription.id))).resolves.toEqual({ result: 'failed', category: 'http_5xx' });

    await expect(subscriptions().store.get(subscription.id)).resolves.toEqual(successor);
  });

  describe('a delivery without a live subscription', () => {
    it('is dropped when the subscription is gone', async () => {
      await expect(deliver(deliveryTo('sub_missing'))).resolves.toEqual({ result: 'dropped', reason: 'gone' });
      expect(received).toHaveLength(0);
    });

    it('is dropped when the subscription it was queued for was stored anew under the same id', async () => {
      const recreated = await storedSubscription();
      const queuedFor = recreated.createdAt - 60_000;

      const outcome = await deliver(deliveryTo(recreated.id, { subscriptionCreatedAt: queuedFor }));

      expect(outcome).toEqual({ result: 'dropped', reason: 'gone' });
      expect(received).toHaveLength(0);
      await expect(subscriptions().store.get(recreated.id)).resolves.toEqual(recreated);
      await expect(deliver(deliveryTo(recreated.id, { subscriptionCreatedAt: recreated.createdAt }))).resolves.toEqual({
        result: 'delivered',
      });
    });

    it('is sent to a subscription whose setup is unready, also past its setup lease', async () => {
      const unready = await storedSubscription({ ready: false, updatedAt: Date.now() - 120_000 });

      await expect(deliver(deliveryTo(unready.id))).resolves.toEqual({ result: 'delivered' });
      expect(received).toHaveLength(1);
    });

    it('sends a terminated envelope to the target it carries, and changes no subscription', async () => {
      const envelope = JSON.stringify({ type: 'terminated', error: { code: -32024, message: 'Forbidden', data: {} } });
      const delivery = deliveryTo('sub_removed', {
        kind: 'terminated',
        body: envelope,
        webhookId: 'msg_terminated_1',
        target: { url: callback, secret: SECRET },
      });

      const delivered = await deliver(delivery);
      answerWith = 500;
      const failed = await deliver(delivery);

      expect(delivered).toEqual({ result: 'delivered' });
      expect(failed).toEqual({ result: 'failed', category: 'http_5xx' });
      expect(received[0].body).toBe(envelope);
      expect(received[0].headers['webhook-id']).toBe('msg_terminated_1');
      expect(received[0].headers['x-mcp-subscription-id']).toBe('sub_removed');
    });

    describe('a terminated envelope of a subscription stored anew under the same id', () => {
      const envelope = JSON.stringify({ type: 'terminated', error: { code: -32024, message: 'Forbidden', data: {} } });
      const noticeFor = (subscriptionId: string, subscriptionCreatedAt: number) =>
        deliveryTo(subscriptionId, {
          kind: 'terminated',
          subscriptionCreatedAt,
          body: envelope,
          webhookId: 'msg_terminated_2',
          target: { url: callback, secret: SECRET },
        });

      it('is dropped once a newer lifetime holds the id, also one created in the same millisecond', async () => {
        const renewed = await storedSubscription();
        const sameMillisecond = await storedSubscription({ revision: 'rev-new' });

        await expect(deliver(noticeFor(renewed.id, renewed.createdAt - 60_000))).resolves.toEqual({
          result: 'dropped',
          reason: 'gone',
        });
        await expect(deliver(noticeFor(sameMillisecond.id, sameMillisecond.createdAt))).resolves.toEqual({
          result: 'dropped',
          reason: 'gone',
        });
        expect(received).toHaveLength(0);
        await expect(subscriptions().store.get(renewed.id)).resolves.toEqual(renewed);
      });

      it('is sent while no subscription holds the id', async () => {
        await expect(deliver(noticeFor('sub_ended', Date.now() - 60_000))).resolves.toEqual({ result: 'delivered' });
        expect(received.map((request) => request.body)).toEqual([envelope]);
      });

      it('is sent, not retried, when the subscriptions cannot be read', async () => {
        const read = jest.spyOn(subscriptions().store, 'get').mockRejectedValueOnce(new Error('store unavailable'));

        await expect(deliver(noticeFor('sub_ended', Date.now() - 60_000))).resolves.toEqual({ result: 'delivered' });

        expect(received.map((request) => request.body)).toEqual([envelope]);
        read.mockRestore();
      });
    });
  });

  describe("a queued delivery to a WAG principal's subscription", () => {
    const entry = { entry: 'acme-agents', issuer: 'https://wip.acme.example' };
    const agent = {
      sub: 'wag:acme-agents:agent-7',
      roles: [],
      permissions: [],
      scopes: [],
      claims: {},
      workload: entry,
    };
    const auth = () => scope.auth as unknown as { isWorkloadOwnerLive(owner: unknown): Promise<boolean> };

    it('is sent while the entry is live', async () => {
      const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockResolvedValueOnce(true);
      const subscription = await storedSubscription({ subscriber: agent });

      await expect(deliver(deliveryTo(subscription.id))).resolves.toEqual({ result: 'delivered' });
      expect(live).toHaveBeenCalledWith(expect.objectContaining({ sub: agent.sub, workload: entry }));
      expect(received.map((request) => request.body)).toEqual([BODY]);
      live.mockRestore();
    });

    it('is not sent once the entry is disabled, and its subscription ends with entry_disabled', async () => {
      const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockResolvedValueOnce(false);
      const subscription = await storedSubscription({ subscriber: agent });

      await expect(deliver(deliveryTo(subscription.id))).resolves.toEqual({ result: 'dropped', reason: 'gone' });
      await expect(subscriptions().store.get(subscription.id)).resolves.toBeUndefined();
      for (let waited = 0; received.length === 0 && waited < 2_000; waited += 20) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(received.map((request) => JSON.parse(request.body))).toEqual([
        { type: 'terminated', error: { code: -32024, message: 'Forbidden', data: { reason: 'entry_disabled' } } },
      ]);
      live.mockRestore();
    });

    it('ends only the snapshot that was refused: a refresh stored during the check is kept and checked next', async () => {
      const subscription = await storedSubscription({ subscriber: agent });
      const refreshed = { ...subscription, updatedAt: subscription.updatedAt + 1 };
      const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockImplementationOnce(async () => {
        await subscriptions().store.upsert(refreshed);
        return false;
      });

      await expect(deliver(deliveryTo(subscription.id))).resolves.toEqual({
        result: 'waiting',
        reason: 'owner-unchecked',
      });
      await expect(subscriptions().store.get(subscription.id)).resolves.toEqual(refreshed);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(received).toHaveLength(0);
      live.mockRestore();
    });

    it('is not sent when its subscription is removed while the entry is checked', async () => {
      const subscription = await storedSubscription({ subscriber: agent });
      const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockImplementationOnce(async () => {
        await subscriptions().store.delete(subscription.id);
        return true;
      });

      await expect(deliver(deliveryTo(subscription.id))).resolves.toEqual({ result: 'dropped', reason: 'gone' });
      expect(received).toHaveLength(0);
      live.mockRestore();
    });

    it('is neither sent nor ended, and waits for its owner to be checked, when the registry cannot be read', async () => {
      const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockRejectedValueOnce(new Error('registry down'));
      const subscription = await storedSubscription({ subscriber: agent });

      await expect(deliver(deliveryTo(subscription.id))).resolves.toEqual({
        result: 'waiting',
        reason: 'owner-unchecked',
      });
      await expect(subscriptions().store.get(subscription.id)).resolves.toBeDefined();
      expect(received).toHaveLength(0);
      live.mockRestore();
    });

    describe('that waited for its owner to be checked', () => {
      const waitedSince = () => ({ eventName: 'review.posted', ownerWaitSince: Date.now() - 60_000 });
      const checkedLongAgo = () => ({
        subscriber: agent,
        eventName: 'review.posted',
        lastAuthorizedAt: Date.now() - 600_000,
      });

      beforeEach(() => reviewAccess.mockReset().mockResolvedValue(undefined));

      it("is not sent once the event's authorize() refuses the owner, and its subscription ends", async () => {
        const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockResolvedValueOnce(true);
        reviewAccess.mockRejectedValueOnce(
          new PublicMcpError('the reviewer lost access', 'REVIEW_ACCESS_REVOKED', 403),
        );
        const subscription = await storedSubscription(checkedLongAgo());

        await expect(deliver(deliveryTo(subscription.id, waitedSince()))).resolves.toEqual({
          result: 'dropped',
          reason: 'gone',
        });
        await expect(subscriptions().store.get(subscription.id)).resolves.toBeUndefined();
        for (let waited = 0; received.length === 0 && waited < 2_000; waited += 20) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(received.map((request) => JSON.parse(request.body))).toEqual([
          { type: 'terminated', error: { code: -32024, message: 'Forbidden', data: { reason: 'Access revoked' } } },
        ]);
        live.mockRestore();
      });

      it('sends its terminated envelope only to the lifetime it ended, not to one subscribed again before it is sent', async () => {
        const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockResolvedValueOnce(true);
        reviewAccess.mockRejectedValueOnce(
          new PublicMcpError('the reviewer lost access', 'REVIEW_ACCESS_REVOKED', 403),
        );
        const subscription = await storedSubscription(checkedLongAgo());
        const renewed = { ...subscription, createdAt: subscription.createdAt + 1, lastAuthorizedAt: Date.now() };
        const noticeSettled = renewBeforeTerminatedNotice(eventOutbox(), subscriptions().store, renewed);

        await expect(deliver(deliveryTo(subscription.id, waitedSince()))).resolves.toEqual({
          result: 'dropped',
          reason: 'gone',
        });
        await noticeSettled();

        expect(received).toHaveLength(0);
        await expect(subscriptions().store.get(subscription.id)).resolves.toEqual(renewed);
        live.mockRestore();
      });

      it('keeps waiting, not dropped, when a refresh replaced the snapshot authorize() refused', async () => {
        const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockResolvedValueOnce(true);
        const subscription = await storedSubscription(checkedLongAgo());
        const refreshed = { ...subscription, updatedAt: subscription.updatedAt + 1, lastAuthorizedAt: Date.now() };
        reviewAccess.mockImplementationOnce(async () => {
          await subscriptions().store.upsert(refreshed);
          throw new PublicMcpError('the reviewer lost access', 'REVIEW_ACCESS_REVOKED', 403);
        });

        await expect(deliver(deliveryTo(subscription.id, waitedSince()))).resolves.toEqual({
          result: 'waiting',
          reason: 'owner-unchecked',
        });
        await expect(subscriptions().store.get(subscription.id)).resolves.toEqual(refreshed);
        expect(received).toHaveLength(0);

        // The next attempt checks the refresh, authorized just now, and sends
        live.mockResolvedValueOnce(true);
        await expect(deliver(deliveryTo(subscription.id, waitedSince()))).resolves.toEqual({ result: 'delivered' });
        expect(reviewAccess).toHaveBeenCalledTimes(1);
        live.mockRestore();
      });

      it('is not sent with the settings of a refresh stored while authorize() granted the old snapshot', async () => {
        const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockResolvedValue(true);
        const subscription = await storedSubscription(checkedLongAgo());
        const refreshed = {
          ...subscription,
          updatedAt: subscription.updatedAt + 1,
          revision: 'refreshed',
          delivery: { ...subscription.delivery, secret: OLD_SECRET },
        };
        reviewAccess.mockImplementationOnce(async () => {
          await subscriptions().store.upsert(refreshed);
        });

        await expect(deliver(deliveryTo(subscription.id, waitedSince()))).resolves.toEqual({
          result: 'waiting',
          reason: 'owner-unchecked',
        });
        expect(received).toHaveLength(0);

        // The next attempt checks the refresh itself, then sends with its settings
        await expect(deliver(deliveryTo(subscription.id, waitedSince()))).resolves.toEqual({ result: 'delivered' });
        expect(reviewAccess).toHaveBeenCalledTimes(2);
        expect(received).toHaveLength(1);
        live.mockRestore();
      });

      it('keeps waiting while authorize() cannot answer', async () => {
        const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockResolvedValueOnce(true);
        reviewAccess.mockRejectedValueOnce(new Error('policy service down'));
        const subscription = await storedSubscription(checkedLongAgo());

        await expect(deliver(deliveryTo(subscription.id, waitedSince()))).resolves.toEqual({
          result: 'waiting',
          reason: 'owner-unchecked',
        });
        expect(received).toHaveLength(0);
        live.mockRestore();
      });

      it('is checked by authorize() in a request of the owner', async () => {
        const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockResolvedValueOnce(true);
        const requests = scope.providers.get(FrontMcpContextStorage);
        const checkedAs = jest.fn();
        reviewAccess.mockImplementationOnce(async () => checkedAs(requests.getStore()?.authInfo));
        const subscription = await storedSubscription({ ...checkedLongAgo(), principalKey: `principal:${agent.sub}` });

        await expect(deliver(deliveryTo(subscription.id, waitedSince()))).resolves.toEqual({ result: 'delivered' });

        const workload = { ...entry, subject: 'agent-7' };
        expect(checkedAs).toHaveBeenCalledTimes(1);
        expect(checkedAs.mock.calls[0][0]).toMatchObject({
          clientId: agent.sub,
          extra: { principal: { kind: 'machine', sub: agent.sub, workload } },
        });
        live.mockRestore();
      });

      it('is sent once authorize() grants, and the check is noted', async () => {
        const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockResolvedValueOnce(true);
        const subscription = await storedSubscription(checkedLongAgo());
        const before = Date.now();

        await expect(deliver(deliveryTo(subscription.id, waitedSince()))).resolves.toEqual({ result: 'delivered' });
        expect(reviewAccess).toHaveBeenCalledTimes(1);
        const stored = await subscriptions().store.get(subscription.id);
        expect(stored?.lastAuthorizedAt).toBeGreaterThanOrEqual(before);
        live.mockRestore();
      });

      it('is not checked against the event again within reauthorizeEveryMs, nor without a wait', async () => {
        const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockResolvedValue(true);
        const recent = await storedSubscription({ subscriber: agent, eventName: 'review.posted' });
        const old = await storedSubscription(checkedLongAgo());

        await expect(deliver(deliveryTo(recent.id, waitedSince()))).resolves.toEqual({ result: 'delivered' });
        await expect(deliver(deliveryTo(old.id, { eventName: 'review.posted' }))).resolves.toEqual({
          result: 'delivered',
        });
        expect(reviewAccess).not.toHaveBeenCalled();
        live.mockRestore();
      });
    });

    it('is not checked against the registry for a person-owned subscription', async () => {
      const live = jest.spyOn(auth(), 'isWorkloadOwnerLive');
      const subscription = await storedSubscription();

      await expect(deliver(deliveryTo(subscription.id))).resolves.toEqual({ result: 'delivered' });
      expect(live).not.toHaveBeenCalled();
      live.mockRestore();
    });
  });

  it('runs the hooks of a plugin on each attempt', async () => {
    const subscription = await storedSubscription();

    await deliver(deliveryTo(subscription.id));

    expect(attempts).toHaveBeenCalledWith('delivered');
  });
});
