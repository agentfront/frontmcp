import 'reflect-metadata';

import { mkdtemp, rm } from 'node:fs/promises';
import * as http from 'node:http';
import { type AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret, signingKeyOf, verifyWebhookSignature } from '@frontmcp/utils';

import { renewBeforeTerminatedNotice } from '../../__test-utils__/helpers/event-terminated-notice.helpers';
import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { type LocalPrimaryAuth } from '../../auth/instances/instance.local-primary-auth';
import { App, event, Plugin, type FlowCtxOf } from '../../common';
import { FrontMcpContextStorage } from '../../context';
import { isLongLivedProcess } from '../../duty/lease-store';
import { PublicMcpError } from '../../errors';
import { EventDeliverHook } from '../../index';
import { type Scope } from '../../scope/scope.instance';
import { type EventDeliveryOutcome, type EventDeliveryRecord, type EventOutbox } from '../delivery/event-outbox';
import { SUSPEND_AFTER_FAILURES, SUSPEND_AFTER_MS, SUSPEND_AFTER_WAITING } from '../flows/event-deliver.flow';
import { type EventSubscriptionRecord } from '../subscription/event-subscription.store';
import { type EventSubscriptions } from '../subscription/event-subscriptions';

jest.mock('../../duty/lease-store', () => {
  const actual = jest.requireActual('../../duty/lease-store');
  return { ...actual, isLongLivedProcess: jest.fn(actual.isLongLivedProcess) };
});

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

  function subscriptions(of = scope): EventSubscriptions {
    return of.events?.subscriptions as EventSubscriptions;
  }

  async function storedSubscription(
    overrides: Partial<EventSubscriptionRecord> = {},
    of = scope,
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
    await subscriptions(of).store.upsert(record);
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

  function eventOutbox(of = scope): EventOutbox {
    const scopeOutbox = of.events?.outbox;
    if (!scopeOutbox) throw new Error('the scope has no outbox');
    return scopeOutbox;
  }

  function deliver(
    delivery: EventDeliveryRecord,
    signal?: AbortSignal,
    freeSlot?: () => void,
  ): Promise<EventDeliveryOutcome> {
    return scope.runFlowForOutput('events:deliver', { delivery, signal, freeSlot });
  }

  async function scopeWith(delivery: { timeoutMs?: number }, storePath?: string): Promise<Scope> {
    const { instance } = await createTestFetchServer({
      info: { name: 'event-deliver-flow', version: '1.0.0' },
      apps: [ShopApp],
      plugins: [DeliveryAuditPlugin],
      auth: { mode: 'local' } as never,
      events: {
        webhook: { unsafeAllowLocalCallbacks: true, delivery },
        ...(storePath && { store: { sqlite: { path: storePath } } }),
      },
    });
    return instance.getScopes()[0] as Scope;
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

    scope = await scopeWith({ timeoutMs: 2000 });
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

  it('waits, neither sent nor ended, while the owner of its subscription could not be checked', async () => {
    const mayKeep = jest
      .spyOn(scope.auth as unknown as LocalPrimaryAuth, 'checkAssertedOwner')
      .mockRejectedValueOnce(new Error('database down'));
    const subscription = await storedSubscription();

    await expect(deliver(deliveryTo(subscription.id))).resolves.toEqual({
      result: 'waiting',
      reason: 'owner-unchecked',
    });
    await expect(subscriptions().store.get(subscription.id)).resolves.toBeDefined();
    expect(received).toHaveLength(0);
    await expect(deliver(deliveryTo(subscription.id))).resolves.toEqual({ result: 'delivered' });
    mayKeep.mockRestore();
  });

  describe('while the host is asked for the entry of the person an ID-JAG named', () => {
    const idJagEntry = { issuer: 'https://acme.idp.example', entry: 'entry-1' };
    const person = { sub: 'crm:U1', roles: [], permissions: [], scopes: [], claims: {}, idJagEntry };

    /** Attempt a delivery to their subscription, which is `stored` anew before the host answers; then attempt it again. */
    async function deliverWhile(stored: (subscription: EventSubscriptionRecord) => EventSubscriptionRecord) {
      const subscription = await storedSubscription({ subscriber: person });
      const next = stored(subscription);
      const check = jest
        .spyOn(scope.auth as unknown as LocalPrimaryAuth, 'checkAssertedOwner')
        .mockImplementationOnce(async () => {
          await subscriptions().store.upsert(next);
          return { mayStay: true };
        })
        .mockResolvedValue({ mayStay: true });
      const queued = deliveryTo(subscription.id, { subscriptionCreatedAt: subscription.createdAt });
      const first = await deliver(queued);
      const sentAtFirst = received.length;
      const second = await deliver(queued);
      check.mockRestore();
      return { first, sentAtFirst, second };
    }

    it('is dropped when its subscription ends and is subscribed to again', async () => {
      const outcomes = await deliverWhile((ended) => ({ ...ended, createdAt: ended.createdAt + 1 }));
      const dropped = { result: 'dropped', reason: 'replaced' };
      expect(outcomes).toEqual({ first: dropped, sentAtFirst: 0, second: dropped });
      expect(received).toHaveLength(0);
    });

    it('waits when its subscription is refreshed, and is then signed with the new secret', async () => {
      const outcomes = await deliverWhile((old) => ({
        ...old,
        updatedAt: old.updatedAt + 1,
        delivery: { ...old.delivery, secret: OLD_SECRET },
      }));
      expect(outcomes).toEqual({
        first: { result: 'waiting', reason: 'owner-unchecked' },
        sentAtFirst: 0,
        second: { result: 'delivered' },
      });
      const [{ headers, body }] = received;
      const message = {
        id: headers['webhook-id'] as string,
        timestamp: headers['webhook-timestamp'] as string,
        signature: headers['webhook-signature'] as string,
        body,
      };
      expect(verifyWebhookSignature(message, [signingKeyOf(OLD_SECRET)])).toBe('valid');
    });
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

    it('does not end the failures in a row before it', async () => {
      const status = { failures: 9, failedSince: Date.now() - 60_000 };
      const subscription = await storedSubscription({ status });
      answerWith = 413;

      const outcome = await deliver(deliveryTo(subscription.id));

      expect(outcome).toEqual({ result: 'dropped', reason: 'refused' });
      const stored = await subscriptions().store.get(subscription.id);
      expect(stored?.status).toEqual({ ...status, lastError: 'http_4xx' });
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

      expect(outcome).toEqual({ result: 'failed', category, failures: 1 });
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
        failures: 1,
      });
    });

    it('keeps the time of the first failure and counts the failures in a row', async () => {
      const subscription = await storedSubscription({
        status: { failedSince: 1000, failures: 4, lastError: 'timeout' },
      });
      answerWith = 503;

      await deliver(deliveryTo(subscription.id));

      await expect(subscriptions().store.get(subscription.id)).resolves.toMatchObject({
        active: true,
        status: { lastError: 'http_5xx', failedSince: 1000, failures: 5 },
      });
    });

    it('does not suspend the subscription for more than twenty failures within 15 minutes', async () => {
      const subscription = await storedSubscription();
      answerWith = 503;

      for (let attempt = 0; attempt < SUSPEND_AFTER_FAILURES + 5; attempt++) {
        await expect(deliver(deliveryTo(subscription.id))).resolves.toMatchObject({ result: 'failed' });
      }

      await expect(subscriptions().store.get(subscription.id)).resolves.toMatchObject({
        active: true,
        status: { failures: SUSPEND_AFTER_FAILURES + 5 },
      });
    });

    // The records of 1.15.9 and of 2.0.0-rc.2 have both fields too, written by the rule of twenty failures alone
    it.each([
      ['is suspended by the next failure', 'once it failed for 15 minutes', SUSPEND_AFTER_MS, false],
      ['stays active after the next failure', 'while it failed for less', SUSPEND_AFTER_MS / 3, true],
    ])('a stored subscription with 19 failures %s %s', async (_outcome, _when, failingForMs, active) => {
      const failedSince = Date.now() - failingForMs;
      const status = { lastError: 'http_5xx', failedSince, failures: SUSPEND_AFTER_FAILURES - 1 } as const;
      const subscription = await storedSubscription({ status });
      answerWith = 500;

      await deliver(deliveryTo(subscription.id));

      await expect(subscriptions().store.get(subscription.id)).resolves.toMatchObject({
        active,
        status: { failedSince, failures: SUSPEND_AFTER_FAILURES },
      });
    });

    it.each([
      ['has no time of the first failure', undefined],
      ['has one to come, of a process whose clock is ahead', Date.now() + 86_400_000],
    ])('counts the 15 minutes from the next failure where the status %s', async (_name, failedSince) => {
      const subscription = await storedSubscription({ status: { failedSince, failures: SUSPEND_AFTER_FAILURES } });
      answerWith = 500;
      const before = Date.now();

      await deliver(deliveryTo(subscription.id));

      const stored = await subscriptions().store.get(subscription.id);
      expect(stored?.active).toBe(true);
      expect(stored?.status.failedSince).toBeGreaterThanOrEqual(before);
      expect(stored?.status.failedSince).toBeLessThanOrEqual(Date.now());
    });

    const MINUTE = 60_000;
    const DAY = 86_400_000;
    const MANY = SUSPEND_AFTER_WAITING + 1;
    it.each([
      ['suspends', 'the fifth failure in a row after a minute with 251', 4, MINUTE, MANY, MINUTE, false],
      ['does not suspend', 'the same with 250', 4, MINUTE, SUSPEND_AFTER_WAITING, MINUTE, true],
      ['does not suspend', 'the fourth failure', 3, MINUTE, MANY, MINUTE, true],
      ['does not suspend', 'many failures within a minute', 50, MINUTE - 5_000, MANY, MINUTE, true],
      ['does not suspend', 'many whose first is to come by the clock', 50, -DAY, MANY, MINUTE, true],
      [
        'does not suspend',
        'failures of the day before, and others for less than a minute with 251',
        5,
        DAY,
        MANY,
        MINUTE - 1,
        true,
      ],
    ])(
      '%s the subscription at %s of its deliveries waiting',
      async (_does, _name, failures, agoMs, waiting, failingMs, active) => {
        const status = { failures, failedSince: Date.now() - agoMs };
        const subscription = await storedSubscription({ status });
        const waitingCount = jest.spyOn(eventOutbox(), 'waitingCount').mockReturnValue(waiting);
        const failingForMs = jest.spyOn(eventOutbox(), 'failingForMs').mockReturnValue(failingMs);
        answerWith = 503;

        const { id: subscriptionId, createdAt: subscriptionCreatedAt } = subscription;
        await deliver(deliveryTo(subscriptionId, { subscriptionCreatedAt }));
        const askedFor = [waitingCount, failingForMs].flatMap(({ mock }) => mock.calls.map(([asked]) => asked));
        for (const spy of [waitingCount, failingForMs]) spy.mockRestore();

        await expect(subscriptions().store.get(subscription.id)).resolves.toMatchObject({ active });
        for (const asked of askedFor) expect(asked).toMatchObject({ subscriptionId, subscriptionCreatedAt });
      },
    );

    it.each([
      ['its first request', 1],
      ['its first four requests', 4],
    ])(
      'gets all of 400 events at once although %s failed, and five the day before with no delivery since',
      async (_which, failing) => {
        const { id } = await storedSubscription({ status: { failures: 5, failedSince: Date.now() - DAY } });
        beforeAnswer = async () => {
          answerWith = received.length <= failing ? 503 : 200;
        };

        for (let index = 0; index < 400; index++) {
          const webhookId = `msg_${index}`;
          await eventOutbox().enqueue({
            kind: 'event',
            subscriptionId: id,
            eventName: 'order.created',
            body: BODY,
            webhookId,
          });
        }
        for (let look = 0; look < 1_000 && (await eventOutbox().depth()) > 0; look++) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }

        expect(new Set(received.map(({ headers }) => headers['webhook-id'])).size).toBe(400);
        expect(received).toHaveLength(400 + failing);
        await expect(subscriptions().store.get(id)).resolves.toMatchObject({ active: true });
      },
      30_000,
    );

    it('gets all of 300 events that waited over a minute for their owner, although the first request then failed', async () => {
      const slow = await storedSubscription();
      const { id } = await storedSubscription({ status: { failures: 5, failedSince: Date.now() - DAY } });
      const queue = (subscriptionId: string, webhookId: string) =>
        eventOutbox().enqueue({
          kind: 'event',
          subscriptionId,
          principalKey: slow.principalKey,
          eventName: 'order.created',
          body: BODY,
          webhookId,
        });
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => (release = resolve));
      beforeAnswer = () => released;
      for (let index = 0; index < 4; index++) await queue(slow.id, `msg_slow_${index}`);
      while (received.length < 4) await new Promise((resolve) => setTimeout(resolve, 10));
      for (let index = 0; index < 300; index++) await queue(id, `msg_${index}`);
      while (eventOutbox().waitingCount({ subscriptionId: id }) < 300)
        await new Promise((resolve) => setTimeout(resolve, 10));
      beforeAnswer = async () => {
        const isFirst = received.length === 5;
        if (!isFirst) await new Promise((resolve) => setTimeout(resolve, 20));
        answerWith = isFirst ? 503 : 200;
      };
      const ahead = Date.now() + MINUTE + 10_000 - performance.now();
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => Math.round(ahead + performance.now()));

      release();
      for (let look = 0; look < 1_000 && (await eventOutbox().depth()) > 0; look++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      clock.mockRestore();

      expect(received).toHaveLength(4 + 300 + 1);
      await expect(subscriptions().store.get(id)).resolves.toMatchObject({ active: true });
    }, 30_000);

    it('suspends the subscription at the twentieth failure where no process is long-lived', async () => {
      const subscription = await storedSubscription({ status: { failures: SUSPEND_AFTER_FAILURES - 2 } });
      jest.mocked(isLongLivedProcess).mockReturnValue(false);
      answerWith = 503;

      await deliver(deliveryTo(subscription.id));
      await expect(subscriptions().store.get(subscription.id)).resolves.toMatchObject({ active: true });
      await deliver(deliveryTo(subscription.id));

      await expect(subscriptions().store.get(subscription.id)).resolves.toMatchObject({
        active: false,
        status: { failures: SUSPEND_AFTER_FAILURES },
      });
      jest.mocked(isLongLivedProcess).mockReturnValue(true);
    });

    it('counts no failure when the stop of the process ends the attempt', async () => {
      const subscription = await storedSubscription({ status: { failures: 3 } });
      let release: () => void = () => undefined;
      const stop = new AbortController();
      beforeAnswer = () => {
        stop.abort();
        return new Promise<void>((resolve) => (release = resolve));
      };

      await expect(deliver(deliveryTo(subscription.id), stop.signal)).resolves.toEqual({ result: 'waiting' });

      await expect(subscriptions().store.get(subscription.id)).resolves.toMatchObject({ status: { failures: 3 } });
      release();
    });

    it('does not hold up the stop of a server whose store stays while the callback of a failing subscription hangs', async () => {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'event-deliver-'));
      const secret = jest.replaceProperty(process, 'env', { ...process.env, MCP_EVENTS_SECRET: SECRET });
      const stopping = await scopeWith({}, path.join(directory, 'events.sqlite'));
      secret.restore();
      const { id } = await storedSubscription({ status: { failures: 9 } }, stopping);
      const outbox = eventOutbox(stopping);
      const send = () =>
        outbox.enqueue({
          kind: 'event',
          subscriptionId: id,
          eventName: 'order.created',
          body: BODY,
          webhookId: 'msg_1',
        });
      const arrivals = async (count: number) => {
        while (received.length < count) await new Promise((resolve) => setTimeout(resolve, 10));
      };
      answerWith = 503;
      await send();
      await arrivals(1);
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => (release = resolve));
      beforeAnswer = () => released;
      await send();
      await arrivals(2);

      const stoppedAt = Date.now();
      await stopping.dispose();

      // An attempt has 10 seconds
      expect(Date.now() - stoppedAt).toBeLessThan(5_000);
      release();
      await rm(directory, { recursive: true, force: true });
    }, 30_000);

    it('starts the row anew after an acknowledged delivery', async () => {
      const subscription = await storedSubscription({
        status: { failedSince: 1000, failures: SUSPEND_AFTER_FAILURES - 1 },
      });
      const before = Date.now();

      await deliver(deliveryTo(subscription.id));
      answerWith = 500;
      await deliver(deliveryTo(subscription.id));

      const stored = await subscriptions().store.get(subscription.id);
      expect(stored).toMatchObject({ active: true, status: { failures: 1 } });
      expect(stored?.status.failedSince).toBeGreaterThanOrEqual(before);
    });

    it('starts the row anew after a refresh, which leaves only the time of the old one', async () => {
      const subscription = await storedSubscription({ status: { lastError: 'http_5xx', failedSince: 1000 } });
      answerWith = 500;
      const before = Date.now();

      for (let attempt = 0; attempt < SUSPEND_AFTER_FAILURES; attempt++) await deliver(deliveryTo(subscription.id));

      const stored = await subscriptions().store.get(subscription.id);
      expect(stored).toMatchObject({ active: true, status: { failures: SUSPEND_AFTER_FAILURES } });
      expect(stored?.status.failedSince).toBeGreaterThanOrEqual(before);
    });

    it('leaves a subscription suspended that an earlier version suspended after a few seconds', async () => {
      const suspendedSince = Date.now() - 60_000;
      const status = {
        lastError: 'http_5xx',
        failedSince: suspendedSince - 2_000,
        failures: SUSPEND_AFTER_FAILURES,
        suspendedSince,
      } as const;
      const subscription = await storedSubscription({ active: false, status });

      await expect(deliver(deliveryTo(subscription.id))).resolves.toEqual({ result: 'waiting', suspendedSince });

      expect(received).toHaveLength(0);
      await expect(subscriptions().store.get(subscription.id)).resolves.toMatchObject({ active: false, status });
    });

    it('keeps the deliveries of a suspended subscription for its refresh, and drops them when it ends instead', async () => {
      const suspended = { active: false, status: { suspendedSince: Date.now() } };
      const [refreshed, ended] = [await storedSubscription(suspended), await storedSubscription(suspended)];
      const queued = { kind: 'event', eventName: 'order.created', webhookId: 'msg_kept' } as const;
      // The first as a record without the time its subscription was stored
      for (const [{ id }, subscriptionCreatedAt] of [[refreshed], [ended, ended.createdAt]] as const) {
        await eventOutbox().enqueue({ ...queued, subscriptionId: id, subscriptionCreatedAt, body: BODY });
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      const attempts = jest.spyOn(scope, 'runFlowForOutput');
      await eventOutbox().sweep();
      await new Promise((resolve) => setTimeout(resolve, 50));
      // They only wait: the sweep looks at their subscriptions
      expect(attempts).not.toHaveBeenCalled();
      attempts.mockRestore();
      expect(received).toHaveLength(0);
      await expect(eventOutbox().depth()).resolves.toBe(2);

      await subscriptions().store.upsert({ ...refreshed, active: true, status: {}, updatedAt: Date.now() });
      await subscriptions().store.delete(ended.id);
      await eventOutbox().sweep();
      for (let look = 0; look < 100 && (await eventOutbox().depth()) > 0; look++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      await expect(eventOutbox().depth()).resolves.toBe(0);
      expect(received.map(({ headers }) => headers['x-mcp-subscription-id'])).toEqual([refreshed.id]);
    });

    it('drops those of an ended subscription while a newer one with its id is suspended, and keeps those of that one', async () => {
      const ended = await storedSubscription({ active: false, status: { suspendedSince: Date.now() } });
      const newer = { ...ended, createdAt: ended.createdAt + 1 };
      const queue = ({ id, createdAt }: EventSubscriptionRecord) =>
        eventOutbox().enqueue({
          kind: 'event',
          eventName: 'order.created',
          webhookId: 'msg_kept',
          subscriptionId: id,
          subscriptionCreatedAt: createdAt,
          body: BODY,
        });
      const ofEnded = await queue(ended);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await subscriptions().store.upsert(newer);
      const ofNewer = await queue(newer);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await expect(eventOutbox().depth()).resolves.toBe(2);

      await eventOutbox().sweep();
      await new Promise((resolve) => setTimeout(resolve, 50));

      await expect(eventOutbox().isPending(ofEnded)).resolves.toBe(false);
      await expect(eventOutbox().isPending(ofNewer)).resolves.toBe(true);
      expect(received).toHaveLength(0);
    });

    it('suspends the subscription after twenty failures over 15 minutes', async () => {
      const subscription = await storedSubscription({
        status: { failedSince: Date.now() - SUSPEND_AFTER_MS, failures: SUSPEND_AFTER_FAILURES - 1 },
      });
      answerWith = 500;
      const before = Date.now();

      const failing = await deliver(deliveryTo(subscription.id));
      const sentBeforeWaiting = received.length;
      const waiting = await deliver(deliveryTo(subscription.id));

      expect(failing).toEqual({ result: 'failed', category: 'http_5xx', failures: SUSPEND_AFTER_FAILURES });
      expect(waiting).toEqual({ result: 'waiting', suspendedSince: expect.any(Number) });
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

      expect(outcome).toEqual({ result: 'dropped', reason: 'replaced' });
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
          reason: 'replaced',
        });
        await expect(deliver(noticeFor(sameMillisecond.id, sameMillisecond.createdAt))).resolves.toEqual({
          result: 'dropped',
          reason: 'replaced',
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

    it('waits for a refresh when its subscription is suspended while the entry is checked', async () => {
      const subscription = await storedSubscription({ subscriber: agent });
      const suspendedSince = Date.now() - 1_000;
      const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockImplementationOnce(async () => {
        await subscriptions().store.upsert({ ...subscription, active: false, status: { suspendedSince } });
        return true;
      });

      await expect(deliver(deliveryTo(subscription.id))).resolves.toEqual({ result: 'waiting', suspendedSince });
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
          reason: 'replaced',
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

      it('is not checked against the event again within reauthorizeEveryMs', async () => {
        const live = jest.spyOn(auth(), 'isWorkloadOwnerLive').mockResolvedValue(true);
        const recent = await storedSubscription({ subscriber: agent, eventName: 'review.posted' });

        await expect(deliver(deliveryTo(recent.id, waitedSince()))).resolves.toEqual({ result: 'delivered' });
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

  describe('a delivery attempted long after its publish', () => {
    const LONG_AGO_MS = 600_000;
    const retry = { eventName: 'review.posted', attempt: 1 };

    beforeEach(() => reviewAccess.mockReset().mockResolvedValue(undefined));

    const reviewSubscription = (checkedMsAgo: number, overrides: Partial<EventSubscriptionRecord> = {}) =>
      storedSubscription({ eventName: 'review.posted', lastAuthorizedAt: Date.now() - checkedMsAgo, ...overrides });

    it.each([
      ['a retry', retry, 1_000],
      ['a retry long after the last check', retry, LONG_AGO_MS],
      ['a first attempt that was cut short', { ...retry, attempt: 0 }, LONG_AGO_MS],
    ])(
      "is not sent on %s once the event's authorize() refuses the owner, and the subscription ends",
      async (_label, overrides, checkedMsAgo) => {
        reviewAccess.mockRejectedValueOnce(
          new PublicMcpError('the reviewer lost access', 'REVIEW_ACCESS_REVOKED', 403),
        );
        const subscription = await reviewSubscription(checkedMsAgo);

        await expect(deliver(deliveryTo(subscription.id, overrides))).resolves.toEqual({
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
      },
    );

    it('gives its slot back once the refusal has removed the subscription, and at no other time', async () => {
      const subscription = await reviewSubscription(1_000);
      const { store } = subscriptions();
      const storedThen: Array<Promise<unknown>> = [];
      const freeSlot = () => void storedThen.push(store.get(subscription.id));

      await deliver(deliveryTo(subscription.id, retry), undefined, freeSlot);
      expect(storedThen).toHaveLength(0);

      reviewAccess.mockRejectedValue(new PublicMcpError('the reviewer lost access', 'REVIEW_ACCESS_REVOKED', 403));
      const failing = jest.spyOn(store, 'delete').mockRejectedValueOnce(new Error('store down'));
      await expect(deliver(deliveryTo(subscription.id, retry), undefined, freeSlot)).rejects.toThrow();
      failing.mockRestore();
      expect(storedThen).toHaveLength(0);

      await deliver(deliveryTo(subscription.id, retry), undefined, freeSlot);
      await expect(Promise.all(storedThen)).resolves.toEqual([undefined]);
    });

    it('is sent once authorize() grants, asked on each retry; a check that was due is noted', async () => {
      const subscription = await reviewSubscription(LONG_AGO_MS);
      const before = Date.now();

      await expect(deliver(deliveryTo(subscription.id, retry))).resolves.toEqual({ result: 'delivered' });
      await expect(deliver(deliveryTo(subscription.id, retry))).resolves.toEqual({ result: 'delivered' });

      expect(reviewAccess).toHaveBeenCalledTimes(2);
      const stored = await subscriptions().store.get(subscription.id);
      expect(stored?.lastAuthorizedAt).toBeGreaterThanOrEqual(before);
    });

    it('waits while authorize() cannot answer once the last check is too old, and is sent until then', async () => {
      reviewAccess.mockRejectedValue(new Error('policy service down'));
      const checkedLongAgo = await reviewSubscription(LONG_AGO_MS);
      const checkedJustNow = await reviewSubscription(1_000);

      await expect(deliver(deliveryTo(checkedLongAgo.id, retry))).resolves.toEqual({
        result: 'waiting',
        reason: 'owner-unchecked',
      });
      expect(received).toHaveLength(0);
      await expect(deliver(deliveryTo(checkedJustNow.id, retry))).resolves.toEqual({ result: 'delivered' });
      expect(reviewAccess).toHaveBeenCalledTimes(2);
    });

    it("waits while the registry of a WAG principal's entry cannot be read, however new the last check is", async () => {
      const auth = scope.auth as unknown as { isWorkloadOwnerLive(owner: unknown): Promise<boolean> };
      const live = jest.spyOn(auth, 'isWorkloadOwnerLive').mockRejectedValue(new Error('registry down'));
      const workload = { entry: 'acme-agents', issuer: 'https://wip.acme.example' };
      const subscriber = {
        sub: 'wag:acme-agents:agent-7',
        roles: [],
        permissions: [],
        scopes: [],
        claims: {},
        workload,
      };
      const subscription = await reviewSubscription(1_000, { subscriber });

      await expect(deliver(deliveryTo(subscription.id, retry))).resolves.toEqual({
        result: 'waiting',
        reason: 'owner-unchecked',
      });
      expect(received).toHaveLength(0);
      live.mockRestore();
    });

    it('is sent without a check on a first attempt soon after the last one, and where the event has none', async () => {
      const recent = await reviewSubscription(1_000);
      const withoutRule = await storedSubscription({
        lastAuthorizedAt: Date.now() - LONG_AGO_MS,
        principalKey: 'a key that names nobody',
      });

      const first = { ...retry, attempt: 0 };
      await expect(deliver(deliveryTo(recent.id, first))).resolves.toEqual({ result: 'delivered' });
      await expect(deliver(deliveryTo(withoutRule.id, { attempt: 1 }))).resolves.toEqual({ result: 'delivered' });

      expect(reviewAccess).not.toHaveBeenCalled();
    });
  });

  it('runs the hooks of a plugin on each attempt', async () => {
    const subscription = await storedSubscription();

    await deliver(deliveryTo(subscription.id));

    expect(attempts).toHaveBeenCalledWith('delivered');
  });
});
