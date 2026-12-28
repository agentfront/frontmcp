/**
 * Subscriptions that end during the attempts of their deliveries, on a runtime without timers: each attempt waits for
 * the `terminated` envelope and for what the event's `onUnsubscribe` publishes, which need slots of the same owner.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, type FrontMcpConfigInput } from '../../common';
import { PublicMcpError } from '../../errors';
import { type Scope } from '../../scope/scope.instance';
import type EventRegistry from '../event.registry';
import { type EventSubscriptionRecord } from '../subscription/event-subscription.store';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return { ...actual, getRuntimeContext: () => ({ ...actual.getRuntimeContext(), deployment: 'serverless' }) };
});

const RETRY_DUE_MS = 60_000;
const CALLBACK_MS = 20;

let mayRead = true;
const accountClosed = event({ name: 'account.closed', payloadSchema: { subscriptionId: z.string() } });
const reviewPosted = event({
  name: 'review.posted',
  payloadSchema: { text: z.string() },
  async authorize() {
    if (!mayRead) throw new PublicMcpError('left the team', 'REVIEW_ACCESS_REVOKED', 403);
  },
  async onUnsubscribe(_args, { id }) {
    await registry().publisher.publish(accountClosed, { subscriptionId: id });
  },
});

@App({ id: 'reviews', name: 'Reviews', events: [reviewPosted, accountClosed] })
class ReviewsApp {}

let scope: Scope;
const registry = () => scope.events as EventRegistry & Required<Pick<EventRegistry, 'publisher' | 'subscriptions'>>;

describe('subscriptions that end during the attempts of their deliveries', () => {
  const received: string[] = [];
  let receiver: http.Server;
  let callback: string;
  let statusOf: (name: string) => number;
  let open = 0;
  let mostOpen = 0;

  beforeAll(async () => {
    receiver = http.createServer((request, response) => {
      mostOpen = Math.max(mostOpen, ++open);
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString()));
      request.on('end', () => {
        const { type, name } = JSON.parse(body) as { type?: string; name?: string };
        const sent = type ?? String(name);
        received.push(sent);
        setTimeout(() => {
          open -= 1;
          response.writeHead(statusOf(sent)).end();
        }, CALLBACK_MS);
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    callback = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await scope.dispose();
  });

  afterAll(async () => {
    receiver.closeAllConnections();
    await new Promise((resolve) => receiver.close(resolve));
  });

  async function startServer(delivery: object): Promise<void> {
    const { instance } = await createTestFetchServer({
      info: { name: 'reviews', version: '1.0.0' },
      apps: [ReviewsApp],
      auth: { mode: 'local' },
      events: { webhook: { unsafeAllowLocalCallbacks: true, delivery } },
    } as unknown as FrontMcpConfigInput);
    scope = instance.getScopes()[0] as Scope;
  }

  async function subscribe(id: string, eventName: string): Promise<void> {
    const now = Date.now();
    await registry().subscriptions.store.upsert({
      id,
      principalKey: 'principal:ada',
      subscriber: { sub: 'ada', roles: [], permissions: [], scopes: [], claims: {} },
      eventName,
      arguments: {},
      argumentsKey: '{}',
      delivery: { mode: 'webhook', url: callback, secret: generateStandardWebhookSecret() },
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

  /** Publish a review to `count` subscriptions of one owner whose callbacks fail, and go on when the retries are due. */
  async function failedDeliveries(count: number): Promise<void> {
    mayRead = true;
    statusOf = () => 503;
    await subscribe('sub_closed', 'account.closed');
    for (let index = 0; index < count; index++) await subscribe(`sub_${index}`, 'review.posted');
    await registry().publisher.publish(reviewPosted, { text: 'hello' });
    statusOf = () => 200;
    received.length = 0;
    mostOpen = 0;
    const later = Date.now() + RETRY_DUE_MS;
    jest.spyOn(Date, 'now').mockImplementation(() => later);
  }

  const refuse = () => void (mayRead = false);
  const loseTenant = () =>
    void jest
      .spyOn(registry().subscriptions, 'isStoredWithoutTenant')
      .mockImplementation(async (record) => (record as EventSubscriptionRecord).eventName === 'review.posted');

  describe.each([
    ['refuses the owner', refuse],
    ['finds subscriptions without a tenant', loseTenant],
  ])('when the check of a retry %s', (_label, endAll) => {
    it.each([
      ['one slot for the owner', { concurrencyPerSubscriber: 1 }, 1, 1],
      ['a concurrency of 4', { concurrency: 4 }, 1, 4],
      ['a concurrency of 1', { concurrency: 1 }, 1, 1],
      ['the default of 16', {}, 4, 16],
      ['the default of 16 and more ends than the owner has slots', {}, 9, 16],
    ])('ends them in one look with %s', async (_slots, delivery, count, concurrency) => {
      await startServer(delivery);
      await failedDeliveries(count);
      endAll();

      for (let look = 0; look < count; look++) await registry().outbox?.sweep();

      const ofEach = Array.from({ length: count });
      expect([...received].sort()).toEqual([...ofEach.map(() => 'account.closed'), ...ofEach.map(() => 'terminated')]);
      expect(mostOpen).toBeLessThanOrEqual(concurrency);
      await expect(registry().subscriptions.store.listByEvent('review.posted')).resolves.toEqual([]);
      await expect(registry().outbox?.depth()).resolves.toBe(0);
    });
  });

  it('makes an envelope that failed again in a later look, beside the deliveries of the owner', async () => {
    await startServer({ concurrencyPerSubscriber: 1 });
    await failedDeliveries(1);
    refuse();
    statusOf = (sent) => (sent === 'terminated' ? 503 : 200);

    await registry().outbox?.sweep();
    expect([...received].sort()).toEqual(['account.closed', 'terminated']);
    await expect(registry().outbox?.depth()).resolves.toBe(1);

    const later = Date.now() + RETRY_DUE_MS;
    jest.spyOn(Date, 'now').mockImplementation(() => later);
    await registry().outbox?.sweep();
    expect(received).toHaveLength(3);
    statusOf = () => 200;
    await registry().publisher.publish(accountClosed, { subscriptionId: 'sub_other' });
    expect(received.slice(3)).toEqual(['account.closed']);
  });
});
