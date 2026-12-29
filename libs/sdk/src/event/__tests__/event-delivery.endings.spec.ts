/**
 * What the code of a delivery's attempt queues on a runtime without timers: the `terminated` envelope of a subscription
 * that ends there, and what `authorize()`, `onUnsubscribe()` or a hook publishes. It needs slots of the same owner.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event, Plugin, type FlowCtxOf, type FrontMcpConfigInput } from '../../common';
import { PublicMcpError } from '../../errors';
import { EventDeliverHook, EventEndedHook } from '../../index';
import { type Scope } from '../../scope/scope.instance';
import type EventRegistry from '../event.registry';
import { type EventSubscriptionRecord } from '../subscription/event-subscription.store';

let mockIsEdge = false;
jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  const runtimeOf = (isEdge: boolean) => ({ runtime: isEdge ? 'edge' : 'node', deployment: 'serverless' });
  const getRuntimeContext = () => ({ ...actual.getRuntimeContext(), ...runtimeOf(mockIsEdge) });
  return { ...actual, getRuntimeContext, isEdgeRuntime: () => mockIsEdge };
});

const RETRY_DUE_MS = 60_000;
const CALLBACK_MS = 20;

type PublishingCode = 'authorize()' | 'onUnsubscribe()' | 'a hook of events:ended' | 'a hook of events:deliver';

let mayRead = true;
let publishing: PublishingCode | undefined;
/** Publishes to the owner of the reviews, and waits for it. */
async function publishFrom(code: PublishingCode): Promise<void> {
  if (publishing === code) await registry().publisher.publish(accountClosed, { from: code });
}

const accountClosed = event({ name: 'account.closed', payloadSchema: { from: z.string() } });
const reviewPosted = event({
  name: 'review.posted',
  payloadSchema: { text: z.string() },
  async authorize() {
    await publishFrom('authorize()');
    if (!mayRead) throw new PublicMcpError('left the team', 'REVIEW_ACCESS_REVOKED', 403);
  },
  onUnsubscribe: () => publishFrom('onUnsubscribe()'),
});

@Plugin({ name: 'review-audit' })
class ReviewAuditPlugin {
  @EventEndedHook.Did('notifyEnded')
  ended() {
    return publishFrom('a hook of events:ended');
  }

  @EventDeliverHook.Did('loadSubscription')
  async loaded({ state }: FlowCtxOf<'events:deliver'>) {
    if (state.subscription?.eventName === 'review.posted') await publishFrom('a hook of events:deliver');
  }
}

@App({ id: 'reviews', name: 'Reviews', events: [reviewPosted, accountClosed] })
class ReviewsApp {}

let scope: Scope;
const registry = () => scope.events as EventRegistry & Required<Pick<EventRegistry, 'publisher' | 'subscriptions'>>;

describe.each([
  ['a serverless Node runtime', false],
  ['an edge runtime', true],
])('what an attempt queues on %s', (_runtime, isEdge) => {
  const received: string[] = [];
  let receiver: http.Server;
  let callback: string;
  let statusOf: (name: string) => number;
  let open = 0;
  let mostOpen = 0;

  beforeEach(() => {
    mockIsEdge = isEdge;
    publishing = undefined;
  });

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
      plugins: [ReviewAuditPlugin],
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
      publishing = 'onUnsubscribe()';

      for (let look = 0; look < count; look++) await registry().outbox?.sweep();

      const ofEach = Array.from({ length: count });
      expect([...received].sort()).toEqual([...ofEach.map(() => 'account.closed'), ...ofEach.map(() => 'terminated')]);
      expect(mostOpen).toBeLessThanOrEqual(concurrency);
      await expect(registry().subscriptions.store.listByEvent('review.posted')).resolves.toEqual([]);
      await expect(registry().outbox?.depth()).resolves.toBe(0);
    });
  });

  it.each<[PublishingCode, string[]]>([
    ['authorize()', ['account.closed', 'review.posted']],
    ['a hook of events:deliver', ['account.closed', 'review.posted']],
    ['onUnsubscribe()', ['account.closed', 'terminated']],
    ['a hook of events:ended', ['account.closed', 'terminated']],
  ])('is delivered after the attempt when %s publishes to the same owner', async (code, sent) => {
    await startServer({ concurrencyPerSubscriber: 1 });
    await failedDeliveries(1);
    mayRead = sent.includes('review.posted');
    publishing = code;

    await registry().outbox?.sweep();

    expect([...received].sort()).toEqual(sent);
    expect(mostOpen).toBe(1);
    await expect(registry().outbox?.depth()).resolves.toBe(0);
  });

  it('makes an envelope that failed again in a later look, beside the deliveries of the owner', async () => {
    await startServer({ concurrencyPerSubscriber: 1 });
    await failedDeliveries(1);
    refuse();
    publishing = 'onUnsubscribe()';
    statusOf = (sent) => (sent === 'terminated' ? 503 : 200);

    await registry().outbox?.sweep();
    expect([...received].sort()).toEqual(['account.closed', 'terminated']);
    await expect(registry().outbox?.depth()).resolves.toBe(1);

    const later = Date.now() + RETRY_DUE_MS;
    jest.spyOn(Date, 'now').mockImplementation(() => later);
    await registry().outbox?.sweep();
    expect(received).toHaveLength(3);
    statusOf = () => 200;
    await registry().publisher.publish(accountClosed, { from: 'elsewhere' });
    expect(received.slice(3)).toEqual(['account.closed']);
  });
});
